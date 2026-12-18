import { describe, expect, it } from "@effect/vitest"
import { Option, Result, Schema } from "effect"
import { AbsenceActor } from "../src/absence/domain/absence-actor.ts"
import type {
  AssigneeNotInOrganizationError, InvalidPeriodError, NotAbsenceCreatorError, NotAllowedToAssignAbsenceError, NotAllowedToDeleteAbsenceError,
} from "../src/absence/domain/absence-error.ts"
import { AbsenceId, generateAbsenceId } from "../src/absence/domain/absence-id.ts"
import {
  Absence, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError, AbsenceArchivedEvent, AbsenceStillDraftError, AbsenceWithdrawnEvent,
  ActivateAbsenceCommand, ActiveAbsence, ArchiveAbsenceCommand, ArchivedAbsence, DiscardedAbsence, DraftAbsence, DraftAbsenceCommand,
  ReassignAbsenceCommand, RescheduleAbsenceCommand, WithdrawAbsenceCommand,
  type AbsenceActivatedEvent, type AbsenceDraftedEvent,
} from "../src/absence/domain/absence.ts"
import { Aggregate } from "../src/lib/aggregate.ts"
import { alice, at, bob, child, makeActiveAbsence, makeActor, makeDraftAbsence, organizationId } from "./support.ts"

const draftAbsenceOfAlice = makeDraftAbsence({ creatorId: alice })
const activeAbsenceOfAlice = makeActiveAbsence({ creatorId: alice })
const actorAlice = makeActor({ userId: alice })
const actorBob = makeActor({ userId: bob })
const withinEditWindow = at("2026-02-01T10:30:00Z")
const afterEditWindow = at("2026-02-01T11:30:00Z")
const afterPeriod = at("2026-03-02T00:00:00Z")
const newPeriod = { from: at("2026-04-01T00:00:00Z"), to: at("2026-04-03T00:00:00Z") }

describe("Absence aggregate: decide, then evolve", () => {
  it("drafts an absence from no state", () => {
    const absenceId = generateAbsenceId()
    const event = Result.getOrThrow(Absence.decide({
      command: DraftAbsenceCommand.make({
        absenceId, organizationId, actor: actorAlice, assigneeId: alice, assigneeIsOrganizationMember: true, ...newPeriod,
      }),
      now: withinEditWindow,
    }))
    expect(Absence.evolve({ event })).toEqual({
      _tag: "DraftAbsence", absenceId, organizationId, creatorId: alice, assigneeId: alice, period: newPeriod,
      createdAt: withinEditWindow, updatedAt: withinEditWindow,
    })
  })

  it("refuses to draft for an assignee outside the organization", () => {
    const decision = Absence.decide({
      command: DraftAbsenceCommand.make({
        absenceId: generateAbsenceId(), organizationId, actor: actorAlice, assigneeId: bob, assigneeIsOrganizationMember: false,
        ...newPeriod,
      }),
      now: withinEditWindow,
    })
    expect(Result.getFailure(decision)).toMatchObject({ value: { _tag: "AssigneeNotInOrganizationError", assigneeId: bob } })
  })

  it.each([draftAbsenceOfAlice, activeAbsenceOfAlice])("reschedules a $_tag, which keeps its state", (absence) => {
    const command = RescheduleAbsenceCommand.make({ actor: actorAlice, ...newPeriod })
    const event = Result.getOrThrow(Absence.decide({ absence, command, now: withinEditWindow }))
    expect(event).toMatchObject({ _tag: "AbsenceRescheduledEvent", period: newPeriod, previousPeriod: absence.period })
    expect(Absence.evolve({ absence, event })).toEqual({ ...absence, period: newPeriod, updatedAt: withinEditWindow })
  })

  it("refuses to reschedule after the first hour", () => {
    const command = RescheduleAbsenceCommand.make({ actor: actorAlice, ...newPeriod })
    expect(Result.getFailure(Absence.decide({ absence: activeAbsenceOfAlice, command, now: afterEditWindow })))
      .toMatchObject({ value: { _tag: "AbsenceEditWindowClosedError", absenceId: activeAbsenceOfAlice.absenceId } })
  })

  it.each([draftAbsenceOfAlice, activeAbsenceOfAlice])("reassigns a $_tag, which keeps its state", (absence) => {
    const actorRelatedToChild = makeActor({ userId: alice, relatedUserIds: new Set([child]) })
    const command = ReassignAbsenceCommand.make({ actor: actorRelatedToChild, assigneeId: child, assigneeIsOrganizationMember: true })
    const event = Result.getOrThrow(Absence.decide({ absence, command, now: withinEditWindow }))
    expect(event).toMatchObject({ _tag: "AbsenceReassignedEvent", assigneeId: child, previousAssigneeId: alice })
    expect(Absence.evolve({ absence, event })).toEqual({ ...absence, assigneeId: child, updatedAt: withinEditWindow })
  })

  it("refuses to reassign to someone the actor is not related to", () => {
    const command = ReassignAbsenceCommand.make({ actor: actorAlice, assigneeId: bob, assigneeIsOrganizationMember: true })
    expect(Result.getFailure(Absence.decide({ absence: draftAbsenceOfAlice, command, now: withinEditWindow })))
      .toMatchObject({ value: { _tag: "NotAllowedToAssignAbsenceError", actorId: alice, assigneeId: bob } })
  })

  it("activates a draft absence", () => {
    const event = Result.getOrThrow(Absence.decide({
      absence: draftAbsenceOfAlice, command: ActivateAbsenceCommand.make({ actor: actorAlice }), now: withinEditWindow,
    }))
    expect(Absence.evolve({ absence: draftAbsenceOfAlice, event }))
      .toEqual({ ...draftAbsenceOfAlice, _tag: "ActiveAbsence", activatedAt: withinEditWindow, updatedAt: withinEditWindow })
  })

  it("refuses to activate someone else's draft", () => {
    const decision = Absence.decide({ absence: draftAbsenceOfAlice, command: ActivateAbsenceCommand.make({ actor: actorBob }), now: withinEditWindow })
    expect(Result.getFailure(decision)).toMatchObject({ value: { _tag: "NotAbsenceCreatorError", actorId: bob } })
  })

  it("archives an active absence whose period has ended, and keeps its activatedAt", () => {
    const event = Result.getOrThrow(Absence.decide({
      absence: activeAbsenceOfAlice, command: ArchiveAbsenceCommand.make({ actor: actorAlice }), now: afterPeriod,
    }))
    const absenceAfterArchive = Absence.evolve({ absence: activeAbsenceOfAlice, event })
    expect(absenceAfterArchive).toMatchObject({
      _tag: "ArchivedAbsence", absenceId: activeAbsenceOfAlice.absenceId, period: activeAbsenceOfAlice.period,
      activatedAt: activeAbsenceOfAlice.activatedAt, archivedAt: afterPeriod, updatedAt: afterPeriod,
    })
  })

  it("refuses to archive while the period is ongoing", () => {
    const decision = Absence.decide({
      absence: activeAbsenceOfAlice, command: ArchiveAbsenceCommand.make({ actor: actorAlice }), now: at("2026-03-01T12:00:00Z"),
    })
    expect(Result.getFailure(decision)).toMatchObject({ value: { _tag: "AbsenceOngoingError", absenceId: activeAbsenceOfAlice.absenceId } })
  })

  it("withdraws a draft into a discarded absence, which never had an activatedAt", () => {
    const event = Result.getOrThrow(Absence.decide({
      absence: draftAbsenceOfAlice, command: WithdrawAbsenceCommand.make({ actor: actorAlice }), now: withinEditWindow,
    }))
    expect(event).toEqual({
      _tag: "AbsenceWithdrawnEvent", absenceId: draftAbsenceOfAlice.absenceId, organizationId, actorId: alice, occurredOn: withinEditWindow,
    })
    expect(Absence.evolve({ absence: draftAbsenceOfAlice, event }))
      .toEqual({ ...draftAbsenceOfAlice, _tag: "DiscardedAbsence", archivedAt: withinEditWindow, updatedAt: withinEditWindow })
  })

  it("withdraws an active absence into an archived one, and keeps its activatedAt", () => {
    const event = Result.getOrThrow(Absence.decide({
      absence: activeAbsenceOfAlice, command: WithdrawAbsenceCommand.make({ actor: actorAlice }), now: withinEditWindow,
    }))
    expect(Absence.evolve({ absence: activeAbsenceOfAlice, event }))
      .toEqual({ ...activeAbsenceOfAlice, _tag: "ArchivedAbsence", archivedAt: withinEditWindow, updatedAt: withinEditWindow })
  })

  it("refuses to withdraw someone else's active absence without the permission", () => {
    const decision = Absence.decide({ absence: activeAbsenceOfAlice, command: WithdrawAbsenceCommand.make({ actor: actorBob }), now: withinEditWindow })
    expect(Result.getFailure(decision)).toMatchObject({ value: { _tag: "NotAllowedToDeleteAbsenceError", actorId: bob } })
  })

  it("throws when an event reaches a state that has no evolve for it", () => {
    const event = AbsenceArchivedEvent.make({
      absenceId: draftAbsenceOfAlice.absenceId, organizationId, actorId: alice, occurredOn: afterPeriod,
    })
    expect(() => Absence.evolve({
      // @ts-expect-error a DraftAbsence has no evolve for AbsenceArchivedEvent
      absence: draftAbsenceOfAlice,
      event,
    })).toThrow("Absence: DraftAbsence has no evolve for AbsenceArchivedEvent")
  })
})

describe("Absence.narrow: the state a command accepts, or the refusal of the state found", () => {
  const archivedAbsenceOfAlice = Absence.evolve({
    absence: activeAbsenceOfAlice,
    event: AbsenceArchivedEvent.make({ absenceId: activeAbsenceOfAlice.absenceId, organizationId, actorId: alice, occurredOn: afterPeriod }),
  })
  const discardedAbsenceOfAlice = Absence.evolve({
    absence: draftAbsenceOfAlice,
    event: AbsenceWithdrawnEvent.make({ absenceId: draftAbsenceOfAlice.absenceId, organizationId, actorId: alice, occurredOn: afterPeriod }),
  })
  const absenceInState = {
    DraftAbsence: draftAbsenceOfAlice, ActiveAbsence: activeAbsenceOfAlice,
    ArchivedAbsence: archivedAbsenceOfAlice, DiscardedAbsence: discardedAbsenceOfAlice,
  }
  const table = [
    [ActivateAbsenceCommand, { DraftAbsence: "ok", ActiveAbsence: "AbsenceAlreadyActiveError", ArchivedAbsence: "AbsenceAlreadyArchivedError", DiscardedAbsence: "AbsenceAlreadyArchivedError" }],
    [ArchiveAbsenceCommand, { DraftAbsence: "AbsenceStillDraftError", ActiveAbsence: "ok", ArchivedAbsence: "AbsenceAlreadyArchivedError", DiscardedAbsence: "AbsenceAlreadyArchivedError" }],
    [RescheduleAbsenceCommand, { DraftAbsence: "ok", ActiveAbsence: "ok", ArchivedAbsence: "AbsenceAlreadyArchivedError", DiscardedAbsence: "AbsenceAlreadyArchivedError" }],
    [ReassignAbsenceCommand, { DraftAbsence: "ok", ActiveAbsence: "ok", ArchivedAbsence: "AbsenceAlreadyArchivedError", DiscardedAbsence: "AbsenceAlreadyArchivedError" }],
    [WithdrawAbsenceCommand, { DraftAbsence: "ok", ActiveAbsence: "ok", ArchivedAbsence: "AbsenceAlreadyArchivedError", DiscardedAbsence: "AbsenceAlreadyArchivedError" }],
  ] as const
  for (const [command, expectedByState] of table) {
    for (const [stateTag, expected] of Object.entries(expectedByState)) {
      it(`${command.fields._tag.schema.literal}: ${stateTag} → ${expected}`, () => {
        const absence = absenceInState[stateTag as keyof typeof absenceInState]
        const narrowed = Absence.narrow(command, absence)
        expect(Result.isSuccess(narrowed) ? "ok" : narrowed.failure._tag).toBe(expected)
      })
    }
  }

  it("passes the accepted state through unchanged", () => {
    expect(Result.getOrThrow(Absence.narrow(ArchiveAbsenceCommand, activeAbsenceOfAlice))).toBe(activeAbsenceOfAlice)
  })

  it("builds the refusal from the state found, with only the refusal's fields", () => {
    const refusal = Result.getFailure(Absence.narrow(ArchiveAbsenceCommand, draftAbsenceOfAlice))
    expect(refusal).toMatchObject({ value: { _tag: "AbsenceStillDraftError", absenceId: draftAbsenceOfAlice.absenceId } })
    expect(refusal.pipe(Option.getOrThrow)).toBeInstanceOf(AbsenceStillDraftError)
    expect(Object.keys(refusal.pipe(Option.getOrThrow))).not.toContain("creatorId")
  })

  describe("a refusal in a command's rejects", () => {
    class AbsenceNotYetActiveError extends Aggregate.Refusal<AbsenceNotYetActiveError>()("AbsenceNotYetActiveError", [DraftAbsence], { absenceId: AbsenceId }) {}
    class ArchiveWithOverrideCommand extends Aggregate.Command<ArchiveWithOverrideCommand>()("ArchiveWithOverrideCommand", {
      input: { actor: AbsenceActor }, event: AbsenceArchivedEvent, rejects: [AbsenceNotYetActiveError],
    }) {}
    const neverDecided = (): never => { throw new Error("narrow decides nothing") }
    const WithOverride = Aggregate.make("Absence", {
      id: AbsenceId,
      states: { DraftAbsence, ActiveAbsence, ArchivedAbsence, DiscardedAbsence },
      commands: { DraftAbsenceCommand, ActivateAbsenceCommand, WithdrawAbsenceCommand, ArchiveWithOverrideCommand },
      refused: [AbsenceStillDraftError, AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError],
    })
      .create(DraftAbsenceCommand, {
        decide: (): Result.Result<AbsenceDraftedEvent, AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | InvalidPeriodError> => neverDecided(),
        evolve: (): DraftAbsence => neverDecided(),
      })
      .on([DraftAbsence], ActivateAbsenceCommand, {
        decide: (): Result.Result<AbsenceActivatedEvent, NotAbsenceCreatorError> => neverDecided(),
        evolve: (): ActiveAbsence => neverDecided(),
      })
      .on([DraftAbsence, ActiveAbsence], WithdrawAbsenceCommand, {
        decide: (): Result.Result<AbsenceWithdrawnEvent, NotAllowedToDeleteAbsenceError> => neverDecided(),
        evolve: { DraftAbsence: (): DiscardedAbsence => neverDecided(), ActiveAbsence: (): ArchivedAbsence => neverDecided() },
      })
      .on([ActiveAbsence], ArchiveWithOverrideCommand, {
        decide: (): AbsenceArchivedEvent => neverDecided(),
        evolve: (): ArchivedAbsence => neverDecided(),
      })
      .build()

    it("replaces the state's refusal for that command", () => {
      const refusal = Result.getFailure(WithOverride.narrow(ArchiveWithOverrideCommand, draftAbsenceOfAlice)).pipe(Option.getOrThrow)
      expect(refusal).toBeInstanceOf(AbsenceNotYetActiveError)
      expect(refusal).toMatchObject({ absenceId: draftAbsenceOfAlice.absenceId })
    })

    it("leaves the states it doesn't refuse, and other commands, to the state's refusal", () => {
      expect(Result.getFailure(WithOverride.narrow(ArchiveWithOverrideCommand, archivedAbsenceOfAlice)).pipe(Option.getOrThrow)).toBeInstanceOf(AbsenceAlreadyArchivedError)
      expect(Result.getFailure(WithOverride.narrow(ActivateAbsenceCommand, activeAbsenceOfAlice)).pipe(Option.getOrThrow)).toBeInstanceOf(AbsenceAlreadyActiveError)
    })
  })
})

describe("An aggregate whose every command accepts every state", () => {
  class Membership extends Schema.Opaque<Membership>()(Schema.TaggedStruct("Membership", { renewals: Schema.Number })) {}
  class MembershipJoinedEvent extends Schema.Opaque<MembershipJoinedEvent>()(Schema.TaggedStruct("MembershipJoinedEvent", {})) {}
  class MembershipRenewedEvent extends Schema.Opaque<MembershipRenewedEvent>()(Schema.TaggedStruct("MembershipRenewedEvent", {})) {}
  class JoinCommand extends Aggregate.Command<JoinCommand>()("JoinCommand", { input: {}, event: MembershipJoinedEvent, rejects: [] }) {}
  class RenewCommand extends Aggregate.Command<RenewCommand>()("RenewCommand", { input: {}, event: MembershipRenewedEvent, rejects: [] }) {}
  const SingleState = Aggregate.make("Membership", {
    id: Schema.String, states: { Membership }, commands: { JoinCommand, RenewCommand }, refused: [],
  })
    .create(JoinCommand, { decide: () => MembershipJoinedEvent.make({}), evolve: () => Membership.make({ renewals: 0 }) })
    .on([Membership], RenewCommand, {
      decide: () => MembershipRenewedEvent.make({}),
      evolve: ({ membership }) => ({ renewals: membership.renewals + 1 }),
    })
    .build()

  it("builds without refusals, narrows to the state found and runs the command", () => {
    const joined = SingleState.evolve({ event: SingleState.decide({ command: JoinCommand.make({}), now: withinEditWindow }) })
    const membership = Result.getOrThrow(SingleState.narrow(RenewCommand, joined))
    expect(membership).toBe(joined)
    const event = SingleState.decide({ membership, command: RenewCommand.make({}), now: withinEditWindow })
    expect(SingleState.evolve({ membership, event })).toEqual({ _tag: "Membership", renewals: 1 })
  })
})

describe("Building the next state with .make", () => {
  it("drops a field the next state lacks", () => {
    const { _tag, ...activeAbsenceFields } = activeAbsenceOfAlice
    expect(DiscardedAbsence.make({ ...activeAbsenceFields, archivedAt: afterPeriod })).not.toHaveProperty("activatedAt")
  })
})

describe("Aggregate schemas", () => {
  it("exposes the schemas it was defined with", () => {
    expect(Absence.states.ArchivedAbsence).toBe(ArchivedAbsence)
    expect(Absence.commands.WithdrawAbsenceCommand).toBe(WithdrawAbsenceCommand)
    expect(Absence.events.AbsenceArchivedEvent).toBe(AbsenceArchivedEvent)
  })
})

describe("Tags the runtime reads", () => {
  class Initial extends Schema.Opaque<Initial>()(Schema.TaggedStruct("initial", { visits: Schema.Number })) {}
  const OpenedEvent = Schema.Struct({ _tag: Schema.Literal("OpenedEvent") })
  class VisitedEvent extends Schema.Opaque<VisitedEvent>()(Schema.TaggedStruct("VisitedEvent", {})) {}
  class OpenCommand extends Aggregate.Command<OpenCommand>()("OpenCommand", { input: {}, event: OpenedEvent, rejects: [] }) {}
  class VisitCommand extends Aggregate.Command<VisitCommand>()("VisitCommand", { input: {}, event: VisitedEvent, rejects: [] }) {}
  const Door = Aggregate.make("Door", { id: Schema.String, states: { initial: Initial }, commands: { OpenCommand, VisitCommand }, refused: [] })
    .create(OpenCommand, { decide: () => OpenedEvent.make({ _tag: "OpenedEvent" }), evolve: () => Initial.make({ visits: 0 }) })
    .on([Initial], VisitCommand, {
      decide: () => VisitedEvent.make({}),
      // where exactOptionalPropertyTypes is off, changed fields may carry _tag: undefined
      evolve: ({ door }) => ({ visits: door.visits + 1, _tag: undefined }) as { visits: number },
    })
    .build()

  it("tells a state tagged initial from no state", () => {
    const opened = Door.evolve({ event: Door.decide({ command: OpenCommand.make({}), now: withinEditWindow }) })
    const door = Result.getOrThrow(Door.narrow(VisitCommand, opened))
    expect(Door.decide({ door, command: VisitCommand.make({}), now: withinEditWindow })).toEqual(VisitedEvent.make({}))
    expect(() => Door.decide({ command: VisitCommand.make({}) as never, now: withinEditWindow })).toThrow("Door: initial does not accept VisitCommand")
  })

  it("registers an event whose _tag is a plain Literal", () => {
    expect(Door.events.OpenedEvent).toBe(OpenedEvent)
  })

  it("gives changed fields with an undefined _tag the state's tag", () => {
    expect(Door.evolve({ door: Initial.make({ visits: 0 }), event: VisitedEvent.make({}) })).toEqual({ _tag: "initial", visits: 1 })
  })
})
