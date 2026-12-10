import { Result, Schema } from "effect"
import { Aggregate } from "../../lib/aggregate.ts"
import { checkRules } from "../../lib/check-rules.ts"
import { OrganizationId, UserId } from "../../shared/ids.ts"
import { AbsenceActor } from "./absence-actor.ts"
import {
  AbsenceEditWindowClosedError, AbsenceOngoingError, AssigneeNotInOrganizationError, InvalidPeriodError, NotAbsenceCreatorError,
  NotAllowedToAssignAbsenceError, NotAllowedToDeleteAbsenceError, NotAllowedToEditAbsenceError,
} from "./absence-error.ts"
import { AbsenceId } from "./absence-id.ts"
import {
  assigneeMustBeInOrganizationRule, assigneeMustBeSelfOrRelatedRule, cannotArchiveWhileOngoingRule, editOnlyInFirstHourRule,
  onlyCreatorCanActivateRule, onlyCreatorOrPermittedCanDeleteRule, onlyCreatorOrPermittedCanEditRule,
} from "./absence-rule.ts"
import { createPeriod, Period } from "./period.ts"

const absenceFields = {
  absenceId: AbsenceId, organizationId: OrganizationId, creatorId: UserId, assigneeId: UserId, period: Period,
  createdAt: Schema.DateTimeUtc, updatedAt: Schema.DateTimeUtc,
}
const absenceEventFields = { absenceId: AbsenceId, organizationId: OrganizationId, actorId: UserId, occurredOn: Schema.DateTimeUtc }

export class DraftAbsence     extends Schema.Opaque<DraftAbsence>()(Schema.TaggedStruct("DraftAbsence",     { ...absenceFields })) {}
export class ActiveAbsence    extends Schema.Opaque<ActiveAbsence>()(Schema.TaggedStruct("ActiveAbsence",    { ...absenceFields, activatedAt: Schema.DateTimeUtc })) {}
export class ArchivedAbsence  extends Schema.Opaque<ArchivedAbsence>()(Schema.TaggedStruct("ArchivedAbsence",  { ...absenceFields, activatedAt: Schema.DateTimeUtc, archivedAt: Schema.DateTimeUtc })) {}
export class DiscardedAbsence extends Schema.Opaque<DiscardedAbsence>()(Schema.TaggedStruct("DiscardedAbsence", { ...absenceFields, archivedAt: Schema.DateTimeUtc })) {}

export class AbsenceStillDraftError      extends Aggregate.Refusal<AbsenceStillDraftError>()("AbsenceStillDraftError", [DraftAbsence], { absenceId: AbsenceId }) {}
export class AbsenceAlreadyActiveError   extends Aggregate.Refusal<AbsenceAlreadyActiveError>()("AbsenceAlreadyActiveError", [ActiveAbsence], { absenceId: AbsenceId }) {}
export class AbsenceAlreadyArchivedError extends Aggregate.Refusal<AbsenceAlreadyArchivedError>()("AbsenceAlreadyArchivedError", [ArchivedAbsence, DiscardedAbsence], { absenceId: AbsenceId }) {}

export class AbsenceDraftedEvent     extends Schema.Opaque<AbsenceDraftedEvent>()(Schema.TaggedStruct("AbsenceDraftedEvent",     { ...absenceEventFields, creatorId: UserId, assigneeId: UserId, period: Period })) {}
export class AbsenceRescheduledEvent extends Schema.Opaque<AbsenceRescheduledEvent>()(Schema.TaggedStruct("AbsenceRescheduledEvent", { ...absenceEventFields, period: Period, previousPeriod: Period })) {}
export class AbsenceReassignedEvent  extends Schema.Opaque<AbsenceReassignedEvent>()(Schema.TaggedStruct("AbsenceReassignedEvent",  { ...absenceEventFields, assigneeId: UserId, previousAssigneeId: UserId })) {}
export class AbsenceActivatedEvent   extends Schema.Opaque<AbsenceActivatedEvent>()(Schema.TaggedStruct("AbsenceActivatedEvent",   { ...absenceEventFields })) {}
export class AbsenceArchivedEvent    extends Schema.Opaque<AbsenceArchivedEvent>()(Schema.TaggedStruct("AbsenceArchivedEvent",    { ...absenceEventFields })) {}
// A system event: no actor. absenceEventFields carries actorId, so the fields are written out.
export class AbsenceExpiredEvent     extends Schema.Opaque<AbsenceExpiredEvent>()(Schema.TaggedStruct("AbsenceExpiredEvent",     { absenceId: AbsenceId, organizationId: OrganizationId, occurredOn: Schema.DateTimeUtc })) {}
export class AbsenceWithdrawnEvent   extends Schema.Opaque<AbsenceWithdrawnEvent>()(Schema.TaggedStruct("AbsenceWithdrawnEvent",   { ...absenceEventFields })) {}

export class DraftAbsenceCommand extends Aggregate.Command<DraftAbsenceCommand>()("DraftAbsenceCommand", {
  input: {
    absenceId: AbsenceId, organizationId: OrganizationId, actor: AbsenceActor, assigneeId: UserId, assigneeIsOrganizationMember: Schema.Boolean,
    from: Schema.DateTimeUtc, to: Schema.DateTimeUtc,
  },
  event: AbsenceDraftedEvent,
  rejects: [AssigneeNotInOrganizationError, NotAllowedToAssignAbsenceError, InvalidPeriodError],
}) {}
export class RescheduleAbsenceCommand extends Aggregate.Command<RescheduleAbsenceCommand>()("RescheduleAbsenceCommand", {
  input: { actor: AbsenceActor, from: Schema.DateTimeUtc, to: Schema.DateTimeUtc },
  event: AbsenceRescheduledEvent,
  rejects: [NotAllowedToEditAbsenceError, AbsenceEditWindowClosedError, InvalidPeriodError],
}) {}
export class ReassignAbsenceCommand extends Aggregate.Command<ReassignAbsenceCommand>()("ReassignAbsenceCommand", {
  input: { actor: AbsenceActor, assigneeId: UserId, assigneeIsOrganizationMember: Schema.Boolean },
  event: AbsenceReassignedEvent,
  rejects: [NotAllowedToEditAbsenceError, AssigneeNotInOrganizationError, NotAllowedToAssignAbsenceError, AbsenceEditWindowClosedError],
}) {}
export class ActivateAbsenceCommand extends Aggregate.Command<ActivateAbsenceCommand>()("ActivateAbsenceCommand", {
  input: { actor: AbsenceActor },
  event: AbsenceActivatedEvent,
  rejects: [NotAbsenceCreatorError],
}) {}
export class ArchiveAbsenceCommand extends Aggregate.Command<ArchiveAbsenceCommand>()("ArchiveAbsenceCommand", {
  input: { actor: AbsenceActor },
  event: AbsenceArchivedEvent,
  rejects: [NotAllowedToEditAbsenceError, AbsenceOngoingError],
}) {}
// A system intent: an active absence whose period has ended is archived. No actor; time decides it.
export class ExpireAbsenceCommand extends Aggregate.Command<ExpireAbsenceCommand>()("ExpireAbsenceCommand", {
  input: {},
  event: AbsenceExpiredEvent,
  rejects: [AbsenceOngoingError],
}) {}
export class WithdrawAbsenceCommand extends Aggregate.Command<WithdrawAbsenceCommand>()("WithdrawAbsenceCommand", {
  input: { actor: AbsenceActor },
  event: AbsenceWithdrawnEvent,
  rejects: [NotAllowedToDeleteAbsenceError],
}) {}

export type EditableAbsence = DraftAbsence | ActiveAbsence

export const Absence = Aggregate.make("Absence", {
  id: AbsenceId,
  states: { DraftAbsence, ActiveAbsence, ArchivedAbsence, DiscardedAbsence },
  commands: {
    DraftAbsenceCommand, RescheduleAbsenceCommand, ReassignAbsenceCommand, ActivateAbsenceCommand, ArchiveAbsenceCommand, ExpireAbsenceCommand,
    WithdrawAbsenceCommand,
  },
  refused: [AbsenceStillDraftError, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError],
})
  .create(DraftAbsenceCommand, {
    decide: ({ command, now }) => Result.gen(function* () {
      yield* checkRules([assigneeMustBeInOrganizationRule, assigneeMustBeSelfOrRelatedRule], {
        actor: command.actor, assigneeId: command.assigneeId, assigneeIsOrganizationMember: command.assigneeIsOrganizationMember,
      })
      const period = yield* createPeriod({ from: command.from, to: command.to })
      return AbsenceDraftedEvent.make({
        absenceId: command.absenceId, organizationId: command.organizationId, actorId: command.actor.userId, occurredOn: now,
        creatorId: command.actor.userId, assigneeId: command.assigneeId, period,
      })
    }),
    evolve: ({ event }) => DraftAbsence.make({
      absenceId: event.absenceId, organizationId: event.organizationId, creatorId: event.creatorId,
      assigneeId: event.assigneeId, period: event.period, createdAt: event.occurredOn, updatedAt: event.occurredOn,
    }),
  })
  .on([DraftAbsence, ActiveAbsence], RescheduleAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      yield* checkRules([onlyCreatorOrPermittedCanEditRule, editOnlyInFirstHourRule], { absence, actor: command.actor, now })
      const period = yield* createPeriod({ from: command.from, to: command.to })
      return AbsenceRescheduledEvent.make({
        absenceId: absence.absenceId, organizationId: absence.organizationId, actorId: command.actor.userId, occurredOn: now,
        period, previousPeriod: absence.period,
      })
    }),
    evolve: ({ absence, event }) => ({ ...absence, period: event.period, updatedAt: event.occurredOn }),
  })
  .on([DraftAbsence, ActiveAbsence], ReassignAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      yield* checkRules(
        [onlyCreatorOrPermittedCanEditRule, assigneeMustBeInOrganizationRule, assigneeMustBeSelfOrRelatedRule, editOnlyInFirstHourRule],
        { absence, actor: command.actor, assigneeId: command.assigneeId, assigneeIsOrganizationMember: command.assigneeIsOrganizationMember, now },
      )
      return AbsenceReassignedEvent.make({
        absenceId: absence.absenceId, organizationId: absence.organizationId, actorId: command.actor.userId, occurredOn: now,
        assigneeId: command.assigneeId, previousAssigneeId: absence.assigneeId,
      })
    }),
    evolve: ({ absence, event }) => ({ ...absence, assigneeId: event.assigneeId, updatedAt: event.occurredOn }),
  })
  .on([DraftAbsence], ActivateAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      yield* onlyCreatorCanActivateRule({ absence, actor: command.actor })
      return AbsenceActivatedEvent.make({
        absenceId: absence.absenceId, organizationId: absence.organizationId, actorId: command.actor.userId, occurredOn: now,
      })
    }),
    evolve: ({ absence, event }) => ActiveAbsence.make({ ...absence, activatedAt: event.occurredOn, updatedAt: event.occurredOn }),
  })
  .on([ActiveAbsence], ArchiveAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      yield* checkRules([onlyCreatorOrPermittedCanEditRule, cannotArchiveWhileOngoingRule], { absence, actor: command.actor, now })
      return AbsenceArchivedEvent.make({
        absenceId: absence.absenceId, organizationId: absence.organizationId, actorId: command.actor.userId, occurredOn: now,
      })
    }),
    evolve: ({ absence, event }) => ArchivedAbsence.make({ ...absence, archivedAt: event.occurredOn, updatedAt: event.occurredOn }),
  })
  .on([ActiveAbsence], ExpireAbsenceCommand, {
    decide: ({ absence, now }) => Result.gen(function* () {
      yield* cannotArchiveWhileOngoingRule({ absence, now })
      return AbsenceExpiredEvent.make({ absenceId: absence.absenceId, organizationId: absence.organizationId, occurredOn: now })
    }),
    evolve: ({ absence, event }) => ArchivedAbsence.make({ ...absence, archivedAt: event.occurredOn, updatedAt: event.occurredOn }),
  })
  .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      yield* onlyCreatorOrPermittedCanDeleteRule({ absence, actor: command.actor })
      return AbsenceWithdrawnEvent.make({
        absenceId: absence.absenceId, organizationId: absence.organizationId, actorId: command.actor.userId, occurredOn: now,
      })
    }),
    evolve: {
      DraftAbsence:  ({ absence, event }) => DiscardedAbsence.make({ ...absence, archivedAt: event.occurredOn, updatedAt: event.occurredOn }),
      ActiveAbsence: ({ absence, event }) => ArchivedAbsence.make({ ...absence, archivedAt: event.occurredOn, updatedAt: event.occurredOn }),
    },
  })
  .build()

export type Absence = Aggregate.State<typeof Absence>
export type AbsenceEvent = Aggregate.Event<typeof Absence>
