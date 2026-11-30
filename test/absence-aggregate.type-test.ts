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
import { Aggregate } from "../src/lib/aggregate.ts"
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

expectTrue<Equal<typeof ArchiveAbsenceCommand.event, typeof AbsenceArchivedEvent>>()
expectTrue<Equal<typeof ArchiveAbsenceCommand.rejects, readonly [typeof NotAllowedToEditAbsenceError, typeof AbsenceOngoingError]>>()
expectTrue<Equal<ArchiveAbsenceCommand["_tag"], "ArchiveAbsenceCommand">>()

// Inference from from: decide sees the union of the states in from, evolve sees each state's fields; no annotations.
const FromInference = Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand, WithdrawAbsenceCommand, ActivateAbsenceCommand }, refused })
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
expectTrue<Equal<Aggregate.Accepts<typeof Absence, "ArchivedAbsence">, never>>()
expectTrue<Equal<Aggregate.AcceptedIn<typeof Absence, "ArchiveAbsenceCommand">, "ActiveAbsence">>()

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
const withRefused = <const Refused extends ReadonlyArray<typeof refused[number] | typeof AbsenceNotYetActiveError>>(refusals: Refused) =>
  Aggregate.make("Absence", { id: AbsenceId, states, commands: lifecycleCommands, refused: refusals })
    .create(DraftAbsenceCommand, { decide: () => draftDecision, evolve: () => draftAbsence })
    .on([DraftAbsence], ActivateAbsenceCommand, { decide: () => activateDecision, evolve: () => activeAbsence })
    .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, withdrawRegistration)

expectTrue<Equal<BuildProblemsOf<ReturnType<typeof withRefused<typeof refused>>>, never>>()
expectTrue<Equal<
  BuildProblemsOf<ReturnType<typeof withRefused<readonly [typeof AbsenceStillDraftError, typeof AbsenceAlreadyActiveError]>>>,
  "states without a refusal in refused"
>>()
expectTrue<Equal<
  BuildProblemsOf<ReturnType<typeof withRefused<readonly [...typeof refused, typeof AbsenceNotYetActiveError]>>>,
  "states with two refusals in refused"
>>()

const withRejectsDiffering = Aggregate.make("Absence", { id: AbsenceId, states, commands: lifecycleCommands, refused })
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

const withOverrideOfAcceptedState = Aggregate.make("Absence", { id: AbsenceId, states, commands: { DraftAbsenceCommand, ArchiveWithOverrideCommand }, refused })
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

void UserId
