import { type DateTime, Result, Schema } from "effect"
import {
  AbsenceEditWindowClosedError, AbsenceOngoingError, AssigneeNotInOrganizationError, InvalidPeriodError, NotAbsenceCreatorError,
  NotAllowedToAssignAbsenceError, NotAllowedToDeleteAbsenceError, NotAllowedToEditAbsenceError,
} from "../src/absence/domain/absence-error.ts"
import { AbsenceId } from "../src/absence/domain/absence-id.ts"
import { cannotArchiveWhileOngoingRule, onlyCreatorOrPermittedCanEditRule } from "../src/absence/domain/absence-rule.ts"
import {
  Absence, AbsenceActivatedEvent, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError, AbsenceArchivedEvent, AbsenceDraftedEvent,
  type AbsenceEvent, AbsenceReassignedEvent, AbsenceRescheduledEvent, AbsenceStillDraftError, AbsenceWithdrawnEvent, ActivateAbsenceCommand,
  ActiveAbsence, ArchiveAbsenceCommand, ArchivedAbsence, DiscardedAbsence, DraftAbsence, DraftAbsenceCommand, type EditableAbsence,
  ReassignAbsenceCommand, RescheduleAbsenceCommand, WithdrawAbsenceCommand,
} from "../src/absence/domain/absence.ts"
import { Aggregate, type AggregateBuilder } from "../src/lib/aggregate.ts"
import { checkRules } from "../src/lib/check-rules.ts"
import { UserId } from "../src/shared/ids.ts"

type Equal<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends (<T>() => T extends Right ? 1 : 2) ? true : false
const expectTrue = <_Check extends true>() => undefined

type AbsenceState = Aggregate.State<typeof Absence>

declare const now: DateTime.Utc
declare const draftAbsence: DraftAbsence
declare const activeAbsence: ActiveAbsence
declare const archivedAbsence: ArchivedAbsence
declare const editableAbsence: EditableAbsence
declare const anyAbsence: AbsenceState
declare const draftAbsenceCommand: DraftAbsenceCommand
declare const activateAbsenceCommand: ActivateAbsenceCommand
declare const archiveAbsenceCommand: ArchiveAbsenceCommand
declare const withdrawAbsenceCommand: WithdrawAbsenceCommand
declare const rescheduleAbsenceCommand: RescheduleAbsenceCommand
declare const reassignAbsenceCommand: ReassignAbsenceCommand
declare const absenceDraftedEvent: AbsenceDraftedEvent
declare const absenceActivatedEvent: AbsenceActivatedEvent
declare const absenceArchivedEvent: AbsenceArchivedEvent
declare const absenceWithdrawnEvent: AbsenceWithdrawnEvent

const states = { DraftAbsence, ActiveAbsence, ArchivedAbsence, DiscardedAbsence }
const refused = [AbsenceStillDraftError, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError] as const
// for aggregates whose every .on accepts a DraftAbsence: a refusal for it would be dead
const refusedAfterDraft = [AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError] as const

expectTrue<Equal<typeof ArchiveAbsenceCommand.event, typeof AbsenceArchivedEvent>>()
expectTrue<Equal<typeof ArchiveAbsenceCommand.rejects, readonly [typeof NotAllowedToEditAbsenceError, typeof AbsenceOngoingError]>>()
expectTrue<Equal<ArchiveAbsenceCommand["_tag"], "ArchiveAbsenceCommand">>()

// Inference from from: decide sees the union of the states in from, evolve sees each state's fields; no annotations.
const FromInference = Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand, WithdrawAbsenceCommand, ActivateAbsenceCommand }, refused: refusedAfterDraft })
  .create(DraftAbsenceCommand, {
    decide: ({ command, now }) => {
      expectTrue<Equal<typeof command, DraftAbsenceCommand>>()
      expectTrue<Equal<typeof now, DateTime.Utc>>()
      return Result.fail(new InvalidPeriodError({ from: now, to: now })) as Result.Result<
        AbsenceDraftedEvent, AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | InvalidPeriodError
      >
    },
    evolve: ({ event }) => {
      expectTrue<Equal<typeof event, AbsenceDraftedEvent>>()
      return draftAbsence
    },
  })
  .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, {
    decide: ({ absence, command }) => {
      expectTrue<Equal<typeof absence, DraftAbsence | ActiveAbsence>>()
      expectTrue<Equal<typeof command, WithdrawAbsenceCommand>>()
      return Result.fail(new NotAllowedToDeleteAbsenceError({ absenceId: absence.absenceId, actorId: command.actor.userId, absenceState: absence._tag })) as
        Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError>
    },
    evolve: {
      DraftAbsence: ({ absence, event }) => {
        expectTrue<Equal<typeof absence, Omit<DraftAbsence, "_tag">>>()
        expectTrue<Equal<typeof event, AbsenceWithdrawnEvent>>()
        return DiscardedAbsence.make({ ...absence, archivedAt: event.occurredOn })
      },
      ActiveAbsence: ({ absence, event }) => ArchivedAbsence.make({ ...absence, archivedAt: event.occurredOn }),
    },
  })
  .on([DraftAbsence], ActivateAbsenceCommand, {
    decide: ({ absence }) => {
      expectTrue<Equal<typeof absence, DraftAbsence>>()
      return Result.succeed(absenceActivatedEvent) as Result.Result<AbsenceActivatedEvent, NotAbsenceCreatorError>
    },
    evolve: ({ absence, event }) => ActiveAbsence.make({ ...absence, activatedAt: event.occurredOn }),
  })
  .build()
const fromDecision = FromInference.decide({ absence: editableAbsence, command: withdrawAbsenceCommand, now })
expectTrue<Equal<typeof fromDecision, Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError>>>()

// Rules run inline: a rule that does not accept the input written at the call is a compile error on that rule.
Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand, ArchiveAbsenceCommand }, refused })
  .create(DraftAbsenceCommand, { decide: () => Result.succeed(absenceDraftedEvent) as never, evolve: () => draftAbsence })
  .on([DraftAbsence, ActiveAbsence], ArchiveAbsenceCommand, {
    decide: ({ absence, command, now }) => Result.gen(function* () {
      // @ts-expect-error cannotArchiveWhileOngoingRule takes an ActiveAbsence
      yield* checkRules([onlyCreatorOrPermittedCanEditRule, cannotArchiveWhileOngoingRule], { absence, actor: command.actor, now })
      return absenceArchivedEvent
    }),
    evolve: ({ absence, event }) => ArchivedAbsence.make({ ...absence, activatedAt: event.occurredOn, archivedAt: event.occurredOn }),
  })

Absence.decide({ absence: activeAbsence, command: archiveAbsenceCommand, now })
Absence.decide({ absence: editableAbsence, command: withdrawAbsenceCommand, now })
Absence.decide({
  // @ts-expect-error an ActiveAbsence cannot be activated
  absence: activeAbsence,
  command: activateAbsenceCommand, now,
})
Absence.decide({
  // @ts-expect-error the union holds a state that cannot be archived
  absence: editableAbsence,
  command: archiveAbsenceCommand, now,
})
Absence.decide({
  // @ts-expect-error the union holds states that cannot be withdrawn
  absence: anyAbsence,
  command: withdrawAbsenceCommand, now,
})
// @ts-expect-error archive needs an absence
Absence.decide({ command: archiveAbsenceCommand, now })

const draftDecision = Absence.decide({ command: draftAbsenceCommand, now })
expectTrue<Equal<typeof draftDecision, Result.Result<
  AbsenceDraftedEvent, AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | InvalidPeriodError
>>>()
const rescheduleDecision = Absence.decide({ absence: draftAbsence, command: rescheduleAbsenceCommand, now })
expectTrue<Equal<typeof rescheduleDecision, Result.Result<
  AbsenceRescheduledEvent, NotAllowedToEditAbsenceError | AbsenceEditWindowClosedError | InvalidPeriodError
>>>()
const activateDecision = Absence.decide({ absence: draftAbsence, command: activateAbsenceCommand, now })
expectTrue<Equal<typeof activateDecision, Result.Result<AbsenceActivatedEvent, NotAbsenceCreatorError>>>()
const archiveDecision = Absence.decide({ absence: activeAbsence, command: archiveAbsenceCommand, now })
expectTrue<Equal<typeof archiveDecision, Result.Result<AbsenceArchivedEvent, NotAllowedToEditAbsenceError | AbsenceOngoingError>>>()
const reassignDecision = Absence.decide({ absence: editableAbsence, command: reassignAbsenceCommand, now })
expectTrue<Equal<typeof reassignDecision, Result.Result<
  AbsenceReassignedEvent,
  NotAllowedToEditAbsenceError | AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | AbsenceEditWindowClosedError
>>>()

const absenceAfterDraft = Absence.evolve({ event: absenceDraftedEvent })
expectTrue<Equal<typeof absenceAfterDraft, DraftAbsence>>()
const editableAbsenceAfterReschedule = Absence.evolve({ absence: editableAbsence, event: null! as AbsenceRescheduledEvent })
expectTrue<Equal<typeof editableAbsenceAfterReschedule, DraftAbsence | ActiveAbsence>>()
Absence.evolve({
  // @ts-expect-error a DraftAbsence has no evolve for AbsenceArchivedEvent
  absence: draftAbsence,
  event: absenceArchivedEvent,
})

expectTrue<Equal<AbsenceState, DraftAbsence | ActiveAbsence | ArchivedAbsence | DiscardedAbsence>>()
expectTrue<Equal<keyof typeof Absence.events, AbsenceEvent["_tag"]>>()
expectTrue<Equal<AbsenceEvent, AbsenceDraftedEvent | AbsenceRescheduledEvent | AbsenceReassignedEvent | AbsenceActivatedEvent | AbsenceArchivedEvent | AbsenceWithdrawnEvent>>()

const narrowedForArchive = Absence.narrow(ArchiveAbsenceCommand, anyAbsence)
expectTrue<Equal<typeof narrowedForArchive, Result.Result<ActiveAbsence, AbsenceStillDraftError | AbsenceAlreadyArchivedError>>>()
const narrowedForWithdraw = Absence.narrow(WithdrawAbsenceCommand, anyAbsence)
expectTrue<Equal<typeof narrowedForWithdraw, Result.Result<DraftAbsence | ActiveAbsence, AbsenceAlreadyArchivedError>>>()
const narrowedForActivate = Absence.narrow(ActivateAbsenceCommand, anyAbsence)
expectTrue<Equal<typeof narrowedForActivate, Result.Result<DraftAbsence, AbsenceAlreadyActiveError | AbsenceAlreadyArchivedError>>>()
// @ts-expect-error draft starts the lifecycle, so it has no state to narrow
Absence.narrow(DraftAbsenceCommand, anyAbsence)
// @ts-expect-error narrow takes a state of the aggregate
Absence.narrow(ArchiveAbsenceCommand, absenceArchivedEvent)

class AbsenceNotYetActiveError extends Aggregate.Refusal<AbsenceNotYetActiveError>()("AbsenceNotYetActiveError", [DraftAbsence], { absenceId: AbsenceId }) {}
class ArchiveWithOverrideCommand extends Aggregate.Command<ArchiveWithOverrideCommand>()("ArchiveWithOverrideCommand", {
  input: { actor: Schema.String }, event: AbsenceArchivedEvent, rejects: [AbsenceNotYetActiveError],
}) {}
const WithOverride = Aggregate.make("Absence", {
  id: AbsenceId, states, commands: { DraftAbsenceCommand, ActivateAbsenceCommand, WithdrawAbsenceCommand, ArchiveWithOverrideCommand }, refused,
})
  .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
  .on([DraftAbsence], ActivateAbsenceCommand, { decide: () => activateDecision, evolve: () => activeAbsence })
  .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, {
    decide: () => Result.succeed(absenceWithdrawnEvent) as Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError>,
    evolve: { DraftAbsence: () => DiscardedAbsence.make(null!), ActiveAbsence: () => archivedAbsence },
  })
  .on([ActiveAbsence], ArchiveWithOverrideCommand, {
    decide: () => absenceArchivedEvent,
    evolve: ({ absence, event }) => ArchivedAbsence.make({ ...absence, archivedAt: event.occurredOn }),
  })
  .build()
const narrowedWithOverride = WithOverride.narrow(ArchiveWithOverrideCommand, anyAbsence)
expectTrue<Equal<typeof narrowedWithOverride, Result.Result<ActiveAbsence, AbsenceNotYetActiveError | AbsenceAlreadyArchivedError>>>()
expectTrue<Equal<ReturnType<typeof WithOverride.decide<ArchiveWithOverrideCommand>>, AbsenceArchivedEvent>>()

// @ts-expect-error a DraftAbsence has no activatedAt
class RefusalWithStrayField extends Aggregate.Refusal<RefusalWithStrayField>()("RefusalWithStrayField", [DraftAbsence, ActiveAbsence], { activatedAt: Schema.DateTimeUtc }) {}
void RefusalWithStrayField

type BuildProblemsOf<Builder> = Builder extends { readonly build: (this: infer Problems) => unknown } ? keyof Problems : never
const withdrawRegistration = {
  decide: () => Result.succeed(absenceWithdrawnEvent) as Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError>,
  evolve: { DraftAbsence: () => DiscardedAbsence.make(null!), ActiveAbsence: () => archivedAbsence },
}
const lifecycleCommands = { DraftAbsenceCommand, ActivateAbsenceCommand, WithdrawAbsenceCommand }
class AbsenceActiveAgainError extends Aggregate.Refusal<AbsenceActiveAgainError>()("AbsenceActiveAgainError", [ActiveAbsence], { absenceId: AbsenceId }) {}
class AbsenceNotActiveError extends Aggregate.Refusal<AbsenceNotActiveError>()("AbsenceNotActiveError", [DraftAbsence, ArchivedAbsence, DiscardedAbsence], { absenceId: AbsenceId }) {}
type LifecycleRefusal = typeof refused[number] | typeof AbsenceActiveAgainError | typeof AbsenceNotActiveError
// takes the builder, not the list: make accepts refused only written out, so no generic helper can pass it on
const withRefused = <Refused extends ReadonlyArray<LifecycleRefusal>>(builder: AggregateBuilder<"Absence", typeof states, typeof lifecycleCommands, Refused, {}>) =>
  builder
    .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
    .on([DraftAbsence], ActivateAbsenceCommand, { decide: () => activateDecision, evolve: () => activeAbsence })
    .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, withdrawRegistration)

type ProblemsWithRefused<Refused extends ReadonlyArray<LifecycleRefusal>> =
  ReturnType<typeof withRefused<Refused>>["build"] extends (this: infer Problems) => unknown ? Problems : never
expectTrue<Equal<keyof ProblemsWithRefused<typeof refusedAfterDraft>, never>>()
// only ActivateAbsenceCommand leaves out ActiveAbsence
expectTrue<Equal<
  ProblemsWithRefused<readonly [typeof AbsenceAlreadyArchivedError]>,
  { readonly "states without a refusal in refused": "ActiveAbsence" }
>>()
expectTrue<Equal<
  ProblemsWithRefused<readonly [...typeof refusedAfterDraft, typeof AbsenceActiveAgainError]>,
  { readonly "states with two refusals in refused": "ActiveAbsence" }
>>()
// every .on accepts a DraftAbsence, so nothing can raise its refusal
expectTrue<Equal<
  ProblemsWithRefused<typeof refused>,
  { readonly "refusals for states every command accepts": "DraftAbsence" }
>>()
// a refusal for several states is rejected for the one every .on accepts
expectTrue<Equal<
  ProblemsWithRefused<readonly [typeof AbsenceAlreadyActiveError, typeof AbsenceNotActiveError]>,
  { readonly "refusals for states every command accepts": "DraftAbsence" }
>>()

const withRejectsDiffering = Aggregate.make("Absence", { id: AbsenceId, states, commands: lifecycleCommands, refused: refusedAfterDraft })
  .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
  .on([DraftAbsence], ActivateAbsenceCommand, { decide: () => absenceActivatedEvent, evolve: () => activeAbsence })
  .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, {
    decide: () => Result.succeed(absenceWithdrawnEvent) as Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError | AbsenceOngoingError>,
    evolve: withdrawRegistration.evolve,
  })
type RejectsDifferences = (typeof withRejectsDiffering)["build"] extends (this: infer Problems) => unknown
  ? Problems extends { readonly "commands whose decide errors differ from their rejects": infer Differences } ? Differences : never
  : never
expectTrue<Equal<keyof RejectsDifferences, "ActivateAbsenceCommand" | "WithdrawAbsenceCommand">>()
expectTrue<Equal<RejectsDifferences["ActivateAbsenceCommand"]["rejects lists, decide never returns"], "NotAbsenceCreatorError">>()
expectTrue<Equal<RejectsDifferences["WithdrawAbsenceCommand"]["decide returns, rejects lacks"], "AbsenceOngoingError">>()

const withOverrideOfAcceptedState = Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand, ArchiveWithOverrideCommand }, refused: [AbsenceAlreadyArchivedError] })
  .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
  .on([DraftAbsence, ActiveAbsence], ArchiveWithOverrideCommand, {
    decide: () => absenceArchivedEvent,
    evolve: ({ absence, event }) => ArchivedAbsence.make({ ...absence, activatedAt: event.occurredOn, archivedAt: event.occurredOn }),
  })
expectTrue<Equal<
  BuildProblemsOf<typeof withOverrideOfAcceptedState>,
  "commands whose rejects refuse a state they accept" | "states that no evolve returns"
>>()

const withUnregisteredCommand = Aggregate.make("Absence", { id: AbsenceId, states, commands: { ...lifecycleCommands, ArchiveAbsenceCommand }, refused })
  .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
  .on([DraftAbsence], ActivateAbsenceCommand, { decide: () => activateDecision, evolve: () => activeAbsence })
  .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, withdrawRegistration)
expectTrue<Equal<BuildProblemsOf<typeof withUnregisteredCommand>, "commands without .create or .on">>()
Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand }, refused })
  // @ts-expect-error ArchiveAbsenceCommand is not in commands
  .on([ActiveAbsence], ArchiveAbsenceCommand, { decide: () => archiveDecision, evolve: () => archivedAbsence })

class Membership extends Schema.Opaque<Membership>()(Schema.TaggedStruct("Membership", { userId: UserId })) {}
class MembershipJoinedEvent extends Schema.Opaque<MembershipJoinedEvent>()(Schema.TaggedStruct("MembershipJoinedEvent", { userId: UserId })) {}
class MembershipRenewedEvent extends Schema.Opaque<MembershipRenewedEvent>()(Schema.TaggedStruct("MembershipRenewedEvent", { userId: UserId })) {}
class JoinCommand extends Aggregate.Command<JoinCommand>()("JoinCommand", {
  input: { userId: UserId }, event: MembershipJoinedEvent, rejects: [],
}) {}
class RenewCommand extends Aggregate.Command<RenewCommand>()("RenewCommand", {
  input: {}, event: MembershipRenewedEvent, rejects: [],
}) {}
const SingleState = Aggregate.make("Membership", {
  id: UserId, states: { Membership }, commands: { JoinCommand, RenewCommand }, refused: [],
})
  .create(JoinCommand, {
    decide: ({ command }) => MembershipJoinedEvent.make({ userId: command.userId }),
    evolve: ({ event }) => Membership.make({ userId: event.userId }),
  })
  .on([Membership], RenewCommand, {
    decide: ({ membership }) => MembershipRenewedEvent.make({ userId: membership.userId }),
    evolve: ({ membership }) => membership,
  })
  .build()
declare const membership: Membership
const narrowedForRenew = SingleState.narrow(RenewCommand, membership)
expectTrue<Equal<typeof narrowedForRenew, Result.Result<Membership, never>>>()

void UserId

// from, refuses and refused are read from their types to decide which states have a refusal, so each takes only a list
// whose type names exactly what it holds. Otherwise the build typechecks and narrow throws "no refusal for".
declare const flag: boolean
class AbsenceTouchedEvent extends Schema.Opaque<AbsenceTouchedEvent>()(Schema.TaggedStruct("AbsenceTouchedEvent", {})) {}
class TouchAbsenceCommand extends Aggregate.Command<TouchAbsenceCommand>()("TouchAbsenceCommand", {
  input: {}, event: AbsenceTouchedEvent, rejects: [],
}) {}
const touch = { decide: () => AbsenceTouchedEvent.make({}), evolve: () => draftAbsence }
const touchable = Aggregate.make("Absence", { id: AbsenceId, states, commands: { TouchAbsenceCommand }, refused: [] })

touchable.on([DraftAbsence], TouchAbsenceCommand, touch)
touchable.on([DraftAbsence, ActiveAbsence], TouchAbsenceCommand, touch)
const draftStates = [DraftAbsence] as const
touchable.on(draftStates, TouchAbsenceCommand, touch)
const editableStates = [DraftAbsence, ActiveAbsence] as const
touchable.on(editableStates, TouchAbsenceCommand, touch)

// @ts-expect-error from: conditional element
touchable.on([flag ? DraftAbsence : ActiveAbsence], TouchAbsenceCommand, touch)
// @ts-expect-error from: conditional element beside a literal one
touchable.on([ArchivedAbsence, flag ? DraftAbsence : ActiveAbsence], TouchAbsenceCommand, touch)
// @ts-expect-error from: conditional list
touchable.on(flag ? [DraftAbsence] : [ActiveAbsence], TouchAbsenceCommand, touch)
// @ts-expect-error from: conditional list of as const variables
touchable.on(flag ? draftStates : editableStates, TouchAbsenceCommand, touch)
// @ts-expect-error from: false positive, both lists hold the same states but their types differ; write the list once
touchable.on(flag ? [DraftAbsence, ActiveAbsence] : [ActiveAbsence, DraftAbsence], TouchAbsenceCommand, touch)
declare const moreStates: ReadonlyArray<typeof ActiveAbsence>
// @ts-expect-error from: spread
touchable.on([DraftAbsence, ...moreStates], TouchAbsenceCommand, touch)
declare const openStates: readonly [typeof DraftAbsence, ...(typeof DraftAbsence)[]]
// @ts-expect-error from: [S, ...S[]] annotation
touchable.on(openStates, TouchAbsenceCommand, touch)
declare const unionStates: readonly [typeof DraftAbsence | typeof ActiveAbsence]
// @ts-expect-error from: readonly [A | B] annotation
touchable.on(unionStates, TouchAbsenceCommand, touch)
declare const optionalStates: readonly [typeof DraftAbsence, typeof ActiveAbsence?]
// @ts-expect-error from: optional element, which From itself does not take
touchable.on(optionalStates, TouchAbsenceCommand, touch)

class OneStateError extends Aggregate.Refusal<OneStateError>()("OneStateError", [DraftAbsence], {}) {}
class TwoStatesError extends Aggregate.Refusal<TwoStatesError>()("TwoStatesError", [ArchivedAbsence, DiscardedAbsence], { absenceId: AbsenceId }) {}
class OneStateVariableError extends Aggregate.Refusal<OneStateVariableError>()("OneStateVariableError", draftStates, {}) {}
class TwoStatesVariableError extends Aggregate.Refusal<TwoStatesVariableError>()("TwoStatesVariableError", editableStates, {}) {}
void [OneStateError, TwoStatesError, OneStateVariableError, TwoStatesVariableError]

// @ts-expect-error refuses: conditional element
Aggregate.Refusal<never>()("RefusalError", [flag ? DraftAbsence : ActiveAbsence], {})
// @ts-expect-error refuses: conditional element beside a literal one
Aggregate.Refusal<never>()("RefusalError", [ArchivedAbsence, flag ? DraftAbsence : ActiveAbsence], {})
// @ts-expect-error refuses: conditional list
Aggregate.Refusal<never>()("RefusalError", flag ? [DraftAbsence] : [ActiveAbsence], {})
// @ts-expect-error refuses: conditional list of as const variables
Aggregate.Refusal<never>()("RefusalError", flag ? draftStates : editableStates, {})
// @ts-expect-error refuses: spread
Aggregate.Refusal<never>()("RefusalError", [DraftAbsence, ...moreStates], {})
// @ts-expect-error refuses: [S, ...S[]] annotation
Aggregate.Refusal<never>()("RefusalError", openStates, {})
// @ts-expect-error refuses: readonly [A | B] annotation
Aggregate.Refusal<never>()("RefusalError", unionStates, {})
// @ts-expect-error refuses: optional element
Aggregate.Refusal<never>()("RefusalError", optionalStates, {})
declare const someState: { readonly Type: { readonly _tag: string } }
// @ts-expect-error refuses: an entry whose tag is widened to string would count as refusing every state
Aggregate.Refusal<never>()("RefusalError", [someState], {})

Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [] })
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [AbsenceStillDraftError] })
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [AbsenceStillDraftError, AbsenceAlreadyArchivedError] })
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused })

// @ts-expect-error refused: conditional list
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: flag ? [AbsenceStillDraftError] as const : [AbsenceAlreadyArchivedError] as const })
// @ts-expect-error refused: conditional list without as const
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: flag ? [AbsenceStillDraftError] : [AbsenceAlreadyArchivedError] })
// @ts-expect-error refused: conditional element
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [flag ? AbsenceStillDraftError : AbsenceAlreadyArchivedError] })
declare const moreRefusals: ReadonlyArray<typeof AbsenceAlreadyArchivedError>
// @ts-expect-error refused: spread
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [AbsenceStillDraftError, ...moreRefusals] })
declare const openRefusals: readonly [typeof AbsenceStillDraftError, ...(typeof AbsenceStillDraftError)[]]
// @ts-expect-error refused: [S, ...S[]] annotation
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: openRefusals })
declare const unionRefusals: readonly [typeof AbsenceStillDraftError | typeof AbsenceAlreadyArchivedError]
// @ts-expect-error refused: readonly [A | B] annotation
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: unionRefusals })
declare const optionalRefusals: readonly [typeof AbsenceStillDraftError, typeof AbsenceAlreadyArchivedError?]
// @ts-expect-error refused: optional element
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: optionalRefusals })
// @ts-expect-error refused: an array that can be empty
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: moreRefusals })
// two refusals with one tag, one for a subset of the other's states, stay two types
class ArchivedOrDiscardedError extends Aggregate.Refusal<ArchivedOrDiscardedError>()("AbsenceOverError", [ArchivedAbsence, DiscardedAbsence], {}) {}
class ArchivedOnlyError extends Aggregate.Refusal<ArchivedOnlyError>()("AbsenceOverError", [ArchivedAbsence], {}) {}
// @ts-expect-error refused: conditional element of two same-tagged refusals
Aggregate.make("Absence", { id: AbsenceId, states, commands: {}, refused: [flag ? ArchivedOrDiscardedError : ArchivedOnlyError] })
// @ts-expect-error refused: a same-tagged refusal of fewer states does not pass for the wider one
const widenedRefusal: typeof ArchivedOrDiscardedError = ArchivedOnlyError
void widenedRefusal

// rejects is read from its type to pick a command's refusal over the state's, so it takes only a list whose type names
// exactly what it holds. Otherwise narrow fails with a refusal its type does not name.
class AbsenceNotYetArchivableError extends Aggregate.Refusal<AbsenceNotYetArchivableError>()("AbsenceNotYetArchivableError", [DraftAbsence], {}) {}
const touchContract = { input: {}, event: AbsenceTouchedEvent }
const archivableRejects = [AbsenceNotYetArchivableError, AbsenceOngoingError] as const
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [] })
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [AbsenceNotYetArchivableError, AbsenceOngoingError] })
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: archivableRejects })

// @ts-expect-error rejects: conditional list
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: flag ? [AbsenceNotYetArchivableError] : [] })
// @ts-expect-error rejects: conditional list of as const variables
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: flag ? archivableRejects : [AbsenceOngoingError] as const })
// @ts-expect-error rejects: conditional element
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [flag ? AbsenceNotYetArchivableError : AbsenceStillDraftError] })
// @ts-expect-error rejects: conditional element of rule errors
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [flag ? AbsenceOngoingError : InvalidPeriodError] })
declare const moreRejects: ReadonlyArray<typeof AbsenceNotYetArchivableError>
// @ts-expect-error rejects: spread
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [AbsenceOngoingError, ...moreRejects] })
// @ts-expect-error rejects: an array that can be empty
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: moreRejects })
declare const unionRejects: readonly [typeof AbsenceNotYetArchivableError | typeof AbsenceStillDraftError]
// @ts-expect-error rejects: readonly [A | B] annotation
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: unionRejects })
declare const optionalRejects: readonly [typeof AbsenceOngoingError, typeof AbsenceNotYetArchivableError?]
// @ts-expect-error rejects: optional element
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: optionalRejects })
declare const someError: abstract new() => { readonly _tag: string }
// @ts-expect-error rejects: an error whose tag is widened to string
Aggregate.Command<never>()("TouchCommand", { ...touchContract, rejects: [someError] })

// The event is registered by its tag, so a command decides exactly one event schema.
class AbsenceNudgedEvent extends Schema.Opaque<AbsenceNudgedEvent>()(Schema.TaggedStruct("AbsenceNudgedEvent", {})) {}
const PlainStructEvent = Schema.Struct({ _tag: Schema.Literal("PlainStructEvent") })
Aggregate.Command<never>()("TouchCommand", { input: {}, event: PlainStructEvent, rejects: [] })
// @ts-expect-error event: one of two schemas, while only one is registered
Aggregate.Command<never>()("TouchCommand", { input: {}, event: flag ? AbsenceTouchedEvent : AbsenceNudgedEvent, rejects: [] })
declare const eventWithoutFields: Schema.Top & { readonly Type: { readonly _tag: "EventWithoutFields" } }
// @ts-expect-error event: a schema without a _tag field, whose tag the runtime cannot read
Aggregate.Command<never>()("TouchCommand", { input: {}, event: eventWithoutFields, rejects: [] })

// The handlers receive the state under the aggregate's name, so the name is one literal.
const absenceName = "Absence" as const
Aggregate.make(absenceName, { id: AbsenceId, states, commands: {}, refused: [] })
// @ts-expect-error name: one of two names, while the handlers get the state under one
Aggregate.make(flag ? "Absence" : "Leave", { id: AbsenceId, states, commands: {}, refused: [] })
// @ts-expect-error name: a string, so every property of the handlers' input reads as the state
Aggregate.make("Absence" as string, { id: AbsenceId, states, commands: {}, refused: [] })
// @ts-expect-error name: a template, so every name it matches reads as the state
Aggregate.make("Absence" as `Abs${string}`, { id: AbsenceId, states, commands: {}, refused: [] })

// narrow builds the refusal from the state's fields, and its constructor checks each against the refusal's schema.
class CountedState extends Schema.Opaque<CountedState>()(Schema.TaggedStruct("CountedState", { count: Schema.String })) {}
class CountedRefusal extends Aggregate.Refusal<CountedRefusal>()("CountedRefusal", [CountedState], { count: Schema.String }) {}
void CountedRefusal
// @ts-expect-error a CountedState holds count as a string
Aggregate.Refusal<never>()("CountedRefusal", [CountedState], { count: Schema.Number })
// @ts-expect-error an ActiveAbsence holds activatedAt as a DateTime.Utc
Aggregate.Refusal<never>()("RefusalError", [ActiveAbsence], { activatedAt: Schema.String })

// decide and evolve run the registration of the one command or event they are given.
declare const archiveOrWithdraw: ArchiveAbsenceCommand | WithdrawAbsenceCommand
Absence.decide({
  absence: draftAbsence,
  // @ts-expect-error command: one of two commands, while a DraftAbsence cannot be archived
  command: archiveOrWithdraw,
  now,
})
declare const archivedOrWithdrawn: AbsenceArchivedEvent | AbsenceWithdrawnEvent
Absence.evolve({
  absence: draftAbsence,
  // @ts-expect-error event: one of two events, while a DraftAbsence has no evolve for AbsenceArchivedEvent
  event: archivedOrWithdrawn,
})

// A command or event of .create takes no state, and one of .on takes its state.
const draftInputWithState = { command: draftAbsenceCommand, now, absence: draftAbsence }
// @ts-expect-error decide: a .create command with a state
Absence.decide(draftInputWithState)
const draftedInputWithState = { event: absenceDraftedEvent, absence: draftAbsence }
// @ts-expect-error evolve: a .create event with a state
Absence.evolve(draftedInputWithState)
// @ts-expect-error evolve: an .on event without its state
Absence.evolve({ event: absenceArchivedEvent })

// decide's errors are matched to rejects by _tag, so an error without one is a difference, not dropped.
const withUntaggedError = Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand }, refused: [] })
  .create(DraftAbsenceCommand, {
    decide: () => Result.fail("invalid") as Result.Result<AbsenceDraftedEvent, AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | InvalidPeriodError | string>,
    evolve: () => draftAbsence,
  })
type UntaggedDifferences = (typeof withUntaggedError)["build"] extends (this: infer Problems) => unknown
  ? Problems extends { readonly "commands whose decide errors differ from their rejects": infer Differences } ? Differences : never
  : never
expectTrue<Equal<UntaggedDifferences["DraftAbsenceCommand"]["decide returns, rejects lacks"], "an error without a _tag">>()
