// Spike: the absence aggregate as a Shem actor, in place of application/'s six services and the repository's writes.
// One actor per absence, keyed by { organizationId, absenceId }. Each method is one use case: narrow, decide, evolve,
// all pure, in one turn. Shem saves the new state and the turn's triggers (project, publish) together, then sends them.
import { Result, Schema } from "effect"
import { Actor, Call, Fn } from "shem"
import { DomainEvent } from "../../shared/domain-events.ts"
import { OrganizationId, UserId } from "../../shared/ids.ts"
import { AbsenceActor } from "../domain/absence-actor.ts"
import {
  Absence, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError, AbsenceStillDraftError, ActivateAbsenceCommand, ActiveAbsence,
  ArchiveAbsenceCommand, ArchivedAbsence, DiscardedAbsence, DraftAbsence, DraftAbsenceCommand, ReassignAbsenceCommand,
  RescheduleAbsenceCommand, WithdrawAbsenceCommand, type AbsenceEvent,
} from "../domain/absence.ts"
import {
  AbsenceChangedConcurrentlyError, AbsenceEditWindowClosedError, AbsenceNotFoundError, AbsenceOngoingError, AssigneeNotInOrganizationError,
  InvalidPeriodError, NotAbsenceCreatorError, NotAllowedToAssignAbsenceError, NotAllowedToDeleteAbsenceError, NotAllowedToEditAbsenceError,
} from "../domain/absence-error.ts"
import { AbsenceId } from "../domain/absence-id.ts"

export const AbsenceSchema = Schema.Union([DraftAbsence, ActiveAbsence, ArchivedAbsence, DiscardedAbsence])

// ── What the actor calls: side effects live in functions, run outside the turn, at least once ──

// The read model: upserts the row unless the row already holds this revision or a later one (delivery is unordered).
export const ProjectAbsence = Fn.define("absence.project", { argument: { revision: Schema.Number, absence: AbsenceSchema } })
// Delivery of the event; the turn's save is the outbox.
export const PublishAbsenceEvent = Fn.define("absence.publish", { argument: { event: DomainEvent } })

// ── The definition: what callers see ──

// `now` comes from the caller: handlers are pure and have no clock. Facts that need I/O
// (assigneeIsOrganizationMember) are loaded by the caller too, as the services load them today.
const commandInput = { actor: AbsenceActor, now: Schema.DateTimeUtc }

export const AbsenceEntity = Actor.define("absence", {
  make: { organizationId: OrganizationId, absenceId: AbsenceId },
  methods: {
    draft: {
      argument: { ...commandInput, assigneeId: UserId, assigneeIsOrganizationMember: Schema.Boolean, from: Schema.DateTimeUtc, to: Schema.DateTimeUtc },
      error: Schema.Union([AbsenceChangedConcurrentlyError, AssigneeNotInOrganizationError, NotAllowedToAssignAbsenceError, InvalidPeriodError]),
    },
    reschedule: {
      argument: { ...commandInput, from: Schema.DateTimeUtc, to: Schema.DateTimeUtc },
      error: Schema.Union([
        AbsenceNotFoundError, AbsenceAlreadyArchivedError, NotAllowedToEditAbsenceError, AbsenceEditWindowClosedError, InvalidPeriodError,
      ]),
    },
    reassign: {
      argument: { ...commandInput, assigneeId: UserId, assigneeIsOrganizationMember: Schema.Boolean },
      error: Schema.Union([
        AbsenceNotFoundError, AbsenceAlreadyArchivedError, NotAllowedToEditAbsenceError, AssigneeNotInOrganizationError,
        NotAllowedToAssignAbsenceError, AbsenceEditWindowClosedError,
      ]),
    },
    activate: {
      argument: commandInput,
      error: Schema.Union([AbsenceNotFoundError, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError, NotAbsenceCreatorError]),
    },
    archive: {
      argument: commandInput,
      error: Schema.Union([
        AbsenceNotFoundError, AbsenceStillDraftError, AbsenceAlreadyArchivedError, NotAllowedToEditAbsenceError, AbsenceOngoingError,
      ]),
    },
    withdraw: {
      argument: commandInput,
      error: Schema.Union([AbsenceNotFoundError, AbsenceAlreadyArchivedError, NotAllowedToDeleteAbsenceError]),
    },
    // the write side's own read: read-your-writes without waiting for the projection
    get: { result: AbsenceSchema, error: AbsenceNotFoundError },
  },
})

// ── The implementation ──

// absence is null until the draft; revision counts applied commands and guards the projection.
const AbsenceEntityState = Schema.Struct({
  organizationId: OrganizationId, absenceId: AbsenceId, revision: Schema.Number, absence: Schema.NullOr(AbsenceSchema),
})
type AbsenceEntityState = typeof AbsenceEntityState.Type

const findAbsence = (state: AbsenceEntityState): Result.Result<Absence, AbsenceNotFoundError> =>
  state.absence === null ? Result.fail(new AbsenceNotFoundError({ absenceId: state.absenceId })) : Result.succeed(state.absence)

type Applied = { readonly state: AbsenceEntityState; readonly event: AbsenceEvent; readonly absence: Absence }
const applied = (state: AbsenceEntityState, event: AbsenceEvent, absence: Absence): Applied =>
  ({ state: { ...state, revision: state.revision + 1, absence }, event, absence })

// The turn's outputs for a decided command: the error, or the new state with its projection, its event and the answer.
const commit = <E, O>(
  decided: Result.Result<Applied, E>,
  { fail, succeed, trigger }: {
    readonly fail: (error: E) => O
    readonly succeed: () => O
    readonly trigger: {
      readonly project: (argument: { readonly revision: number; readonly absence: Absence }) => O
      readonly publish: (argument: { readonly event: AbsenceEvent }) => O
    }
  },
) =>
  Result.match(decided, {
    onFailure: (error) => [fail(error)],
    onSuccess: ({ state, event, absence }) => ({
      state,
      do: [trigger.project({ revision: state.revision, absence }), trigger.publish({ event }), succeed()],
    }),
  })

export const absenceEntity = Actor.implement(AbsenceEntity)({
  state: AbsenceEntityState,
  calls: { project: Call.one(ProjectAbsence), publish: Call.one(PublishAbsenceEvent) },
  on: {
    start: ({ argument }) => ({ state: { ...argument, revision: 0, absence: null } }),
  },
  methods: {
    draft: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        state.absence !== null
          ? Result.fail(new AbsenceChangedConcurrentlyError({ absenceId: state.absenceId }))   // as the insert's taken id
          : Result.map(
            Absence.decide({
              command: DraftAbsenceCommand.make({ ...input, absenceId: state.absenceId, organizationId: state.organizationId }), now,
            }),
            (event) => applied(state, event, Absence.evolve({ event })),
          ),
        ops,
      ),

    reschedule: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        Result.gen(function* () {
          const absence = yield* Absence.narrow(RescheduleAbsenceCommand, yield* findAbsence(state))
          const event = yield* Absence.decide({ absence, command: RescheduleAbsenceCommand.make(input), now })
          return applied(state, event, Absence.evolve({ absence, event }))
        }),
        ops,
      ),

    reassign: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        Result.gen(function* () {
          const absence = yield* Absence.narrow(ReassignAbsenceCommand, yield* findAbsence(state))
          const event = yield* Absence.decide({ absence, command: ReassignAbsenceCommand.make(input), now })
          return applied(state, event, Absence.evolve({ absence, event }))
        }),
        ops,
      ),

    activate: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        Result.gen(function* () {
          const absence = yield* Absence.narrow(ActivateAbsenceCommand, yield* findAbsence(state))
          const event = yield* Absence.decide({ absence, command: ActivateAbsenceCommand.make(input), now })
          return applied(state, event, Absence.evolve({ absence, event }))
        }),
        ops,
      ),

    archive: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        Result.gen(function* () {
          const absence = yield* Absence.narrow(ArchiveAbsenceCommand, yield* findAbsence(state))
          const event = yield* Absence.decide({ absence, command: ArchiveAbsenceCommand.make(input), now })
          return applied(state, event, Absence.evolve({ absence, event }))
        }),
        ops,
      ),

    withdraw: ({ state, argument: { now, ...input }, ...ops }) =>
      commit(
        Result.gen(function* () {
          const absence = yield* Absence.narrow(WithdrawAbsenceCommand, yield* findAbsence(state))
          const event = yield* Absence.decide({ absence, command: WithdrawAbsenceCommand.make(input), now })
          return applied(state, event, Absence.evolve({ absence, event }))
        }),
        ops,
      ),

    get: ({ state, succeed, fail }) =>
      Result.match(findAbsence(state), { onFailure: (error) => [fail(error)], onSuccess: (absence) => [succeed(absence)] }),
  },
})

