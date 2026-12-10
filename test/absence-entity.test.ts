// Spike: the absence aggregate as a Shem actor. The domain (absence.ts, rules, errors) is the same one the services use.
import { describe, expect, layer } from "@effect/vitest"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DateTime, Effect, Layer } from "effect"
import { Actor, Fn, ShemProvider } from "shem"
import { absenceEntity, AbsenceEntity, ProjectAbsence } from "../src/absence/actor/absence-entity.ts"
import { AbsenceVisibility } from "../src/absence/domain/absence-actor.ts"
import {
  AbsenceAlreadyArchivedError, AbsenceStillDraftError, type ActiveAbsence, type ArchivedAbsence,
} from "../src/absence/domain/absence.ts"
import {
  AbsenceChangedConcurrentlyError, AbsenceNotFoundError, AbsenceOngoingError, NotAllowedToEditAbsenceError,
} from "../src/absence/domain/absence-error.ts"
import { generateAbsenceId, type AbsenceId } from "../src/absence/domain/absence-id.ts"
import { PrismaAbsenceViews } from "../src/absence/infrastructure/prisma-absence-views.ts"
import { PrismaProjectAbsence, PublishAbsenceEventToDomainEvents } from "../src/absence/infrastructure/shem-absence-functions.ts"
import { AbsenceViews } from "../src/absence/view/absence-views.ts"
import { alice, at, bob, host, HostLayer, makeActor, makeActiveAbsence, organizationId, PrismaLayer, prismaClient, resetDatabase, resetHost } from "./support.ts"

const functions = Layer.mergeAll(PrismaProjectAbsence, PublishAbsenceEventToDomainEvents)
// One "process": the actor hosted on a provider over the given store, its functions, the views.
const boot = (store: Layer.Layer<ShemProvider.Store>) =>
  Layer.mergeAll(
    ShemProvider.host(absenceEntity).pipe(Layer.provide(functions), Layer.provideMerge(ShemProvider.persistent), Layer.provide(store)),
    PrismaAbsenceViews,
  ).pipe(Layer.provide(Layer.mergeAll(PrismaLayer, HostLayer)))

const reset = Effect.promise(async () => { resetHost(); await resetDatabase() })
const client = (absenceId: AbsenceId) => Actor.client(AbsenceEntity)({ organizationId, absenceId })

// The projection runs after the turn: poll the row until it reaches the revision.
const projectedRow = (absenceId: AbsenceId, revision: number) => Effect.gen(function* () {
  for (let attempt = 0; attempt < 200; attempt++) {
    const row = yield* Effect.promise(() => prismaClient.absence.findUnique({ where: { id: absenceId } }))
    if (row !== null && row.revision >= revision) return row
    yield* Effect.sleep("10 millis")
  }
  return yield* Effect.die(`absence ${absenceId} never reached revision ${revision}`)
})

const aliceActor = makeActor({ userId: alice })
const drafting = { actor: aliceActor, assigneeId: alice, assigneeIsOrganizationMember: true, from: at("2026-03-01T00:00:00Z"), to: at("2026-03-02T00:00:00Z") }

// ── Time-driven: the periodEnds schedule ──

const nowPlus = (millis: number) => DateTime.add(DateTime.nowUnsafe(), { milliseconds: millis })
// an active absence whose period ends `millis` from now (drafted and activated now, so the edit window is open)
const activeEndingIn = (absenceId: AbsenceId, millis: number) => Effect.gen(function* () {
  const now = DateTime.nowUnsafe()
  yield* client(absenceId).draft({ ...drafting, from: DateTime.subtract(now, { hours: 1 }), to: nowPlus(millis), now })
  yield* client(absenceId).activate({ actor: aliceActor, now })
})
const stateAfter = (absenceId: AbsenceId, millis: number) => Effect.andThen(Effect.sleep(`${millis} millis`), client(absenceId).get())
const expiredEvents = (absenceId: AbsenceId) =>
  host.publishedEvents.filter((event) => event._tag === "AbsenceExpiredEvent" && event.absenceId === absenceId).length

layer(boot(ShemProvider.memoryStore), { excludeTestServices: true })("absence actor", (it) => {
  it.effect("draft → activate → archive: the state, the events, and the projected row the views read", () => Effect.gen(function* () {
    yield* reset
    const absenceId = generateAbsenceId()
    const absence = client(absenceId)

    yield* absence.draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
    yield* absence.activate({ actor: aliceActor, now: at("2026-02-01T10:05:00Z") })
    yield* absence.archive({ actor: aliceActor, now: at("2026-03-03T00:00:00Z") })

    // read-your-writes, from the actor
    const archived = yield* absence.get()
    expect(archived._tag).toBe("ArchivedAbsence")

    // the read model, eventually, through the unchanged views
    const row = yield* projectedRow(absenceId, 3)
    expect(row.status).toBe("archived")
    const views = yield* AbsenceViews
    const listed = yield* views.listAbsences({ organizationId, visibility: AbsenceVisibility.AllAbsences(), filters: { assigneeId: alice } })
    expect(listed.map((view) => [view.absenceId, view.status])).toEqual([[absenceId, "archived"]])

    // events: each once; Shem keeps no order between messages
    yield* Effect.sleep("50 millis")
    expect(host.publishedEvents.map((event) => event._tag).sort())
      .toEqual(["AbsenceActivatedEvent", "AbsenceArchivedEvent", "AbsenceDraftedEvent"])
  }))

  describe("refusals arrive as the domain's typed errors", () => {
    it.effect("a state that doesn't accept the command: its refusal", () => Effect.gen(function* () {
      yield* reset
      const absence = client(generateAbsenceId())
      yield* absence.draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
      const error = yield* Effect.flip(absence.archive({ actor: aliceActor, now: at("2026-03-03T00:00:00Z") }))
      expect(error).toBeInstanceOf(AbsenceStillDraftError)
    }))

    it.effect("a rule: AbsenceOngoingError, NotAllowedToEditAbsenceError", () => Effect.gen(function* () {
      yield* reset
      const absence = client(generateAbsenceId())
      yield* absence.draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
      yield* absence.activate({ actor: aliceActor, now: at("2026-02-01T10:05:00Z") })
      const ongoing = yield* Effect.flip(absence.archive({ actor: aliceActor, now: at("2026-03-01T12:00:00Z") }))
      expect(ongoing).toBeInstanceOf(AbsenceOngoingError)
      const forbidden = yield* Effect.flip(absence.archive({ actor: makeActor({ userId: bob }), now: at("2026-03-03T00:00:00Z") }))
      expect(forbidden).toBeInstanceOf(NotAllowedToEditAbsenceError)
      // nothing changed: the refused turns wrote no state
      expect((yield* absence.get())._tag).toBe("ActiveAbsence")
    }))

    it.effect("no absence: AbsenceNotFoundError; a second draft: AbsenceChangedConcurrentlyError; a terminal state: its refusal", () => Effect.gen(function* () {
      yield* reset
      const absence = client(generateAbsenceId())
      expect(yield* Effect.flip(absence.activate({ actor: aliceActor, now: at("2026-02-01T10:05:00Z") }))).toBeInstanceOf(AbsenceNotFoundError)
      yield* absence.draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
      expect(yield* Effect.flip(absence.draft({ ...drafting, now: at("2026-02-01T10:01:00Z") }))).toBeInstanceOf(AbsenceChangedConcurrentlyError)
      yield* absence.withdraw({ actor: aliceActor, now: at("2026-02-01T10:02:00Z") })
      expect(yield* Effect.flip(absence.withdraw({ actor: aliceActor, now: at("2026-02-01T10:03:00Z") }))).toBeInstanceOf(AbsenceAlreadyArchivedError)
    }))
  })

  it.effect("commands to one absence run one turn at a time: no lost update, no concurrency error", () => Effect.gen(function* () {
    yield* reset
    const absenceId = generateAbsenceId()
    const absence = client(absenceId)
    yield* absence.draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
    // ten concurrent reschedules: each applied, in some order; the revision counts all of them
    yield* Effect.forEach(Array.from({ length: 10 }, (_, day) => day), (day) =>
      absence.reschedule({ actor: aliceActor, now: at("2026-02-01T10:10:00Z"), from: at(`2026-04-${String(day + 10)}T00:00:00Z`), to: at(`2026-04-${String(day + 11)}T00:00:00Z`) }),
    { concurrency: "unbounded" })
    const row = yield* projectedRow(absenceId, 11)
    expect(row.revision).toBe(11)
    // the row holds the actor's final state, whichever reschedule came last
    const final = (yield* absence.get()) as ActiveAbsence
    expect(row.from.toISOString()).toBe(new Date(Number(final.period.from.epochMilliseconds)).toISOString())
  }))


  describe("periodEnds: an active absence archives itself when its period ends", () => {
    it.effect("the timer fires at period.to: archived, decided with now = period.to, projected, published once", () => Effect.gen(function* () {
      yield* reset
      const absenceId = generateAbsenceId()
      yield* activeEndingIn(absenceId, 300)
      expect((yield* client(absenceId).get())._tag).toBe("ActiveAbsence")
      const archived = (yield* stateAfter(absenceId, 600)) as ArchivedAbsence
      expect(archived._tag).toBe("ArchivedAbsence")
      expect(DateTime.toEpochMillis(archived.archivedAt)).toBe(DateTime.toEpochMillis(archived.period.to))
      expect((yield* projectedRow(absenceId, 3)).status).toBe("archived")
      expect(expiredEvents(absenceId)).toBe(1)
    }))

    it.effect("a reschedule moves the timer", () => Effect.gen(function* () {
      yield* reset
      const absenceId = generateAbsenceId()
      yield* activeEndingIn(absenceId, 300)
      const now = DateTime.nowUnsafe()
      yield* client(absenceId).reschedule({ actor: aliceActor, from: DateTime.subtract(now, { hours: 1 }), to: nowPlus(900), now })
      expect((yield* stateAfter(absenceId, 500))._tag).toBe("ActiveAbsence")   // the old time passed: nothing
      expect((yield* stateAfter(absenceId, 800))._tag).toBe("ArchivedAbsence")
      expect(expiredEvents(absenceId)).toBe(1)
    }))

    it.effect("a withdraw cancels it", () => Effect.gen(function* () {
      yield* reset
      const absenceId = generateAbsenceId()
      yield* activeEndingIn(absenceId, 300)
      yield* client(absenceId).withdraw({ actor: aliceActor, now: DateTime.nowUnsafe() })
      yield* Effect.sleep("600 millis")
      expect(expiredEvents(absenceId)).toBe(0)
    }))
  })

  it.effect("the projection guard: a repeat or a late, older revision leaves the row as it is", () => Effect.gen(function* () {
    yield* reset
    const active = makeActiveAbsence()
    const later = { ...active, assigneeId: bob }
    // through the function's own client, as the actor's trigger calls it
    const projectAbsence = Fn.client(ProjectAbsence)
    const projection = PrismaProjectAbsence.pipe(Layer.provide(PrismaLayer))
    yield* projectAbsence({ revision: 2, state: later }).pipe(Effect.provide(projection))
    yield* projectAbsence({ revision: 2, state: later }).pipe(Effect.provide(projection))    // a repeat
    yield* projectAbsence({ revision: 1, state: active }).pipe(Effect.provide(projection))   // late, older
    const row = yield* Effect.promise(() => prismaClient.absence.findUniqueOrThrow({ where: { id: active.absenceId } }))
    expect([row.revision, row.assigneeId]).toEqual([2, bob])
  }))
})

// Two "processes" over one SQLite file: the second finds the actor's state where the first left it.
layer(Layer.empty, { excludeTestServices: true })("absence actor across a restart", (it) => {
  it.effect("state written by one provider is restored by the next", () => Effect.gen(function* () {
    yield* reset
    const store = ShemProvider.sqliteStore(join(mkdtempSync(join(tmpdir(), "absence-shem-")), "shem.db"))
    const absenceId = generateAbsenceId()

    yield* Effect.gen(function* () {
      yield* client(absenceId).draft({ ...drafting, now: at("2026-02-01T10:00:00Z") })
      yield* client(absenceId).activate({ actor: aliceActor, now: at("2026-02-01T10:05:00Z") })
    }).pipe(Effect.provide(boot(store)))

    const archived = yield* Effect.gen(function* () {
      yield* client(absenceId).archive({ actor: aliceActor, now: at("2026-03-03T00:00:00Z") })
      yield* projectedRow(absenceId, 3)
      return yield* client(absenceId).get()
    }).pipe(Effect.provide(boot(store)))

    expect(archived._tag).toBe("ArchivedAbsence")
  }))
  it.effect("a timer set before a restart fires after it", () => Effect.gen(function* () {
    yield* reset
    const store = ShemProvider.sqliteStore(join(mkdtempSync(join(tmpdir(), "absence-shem-")), "shem.db"))
    const absenceId = generateAbsenceId()
    yield* activeEndingIn(absenceId, 800).pipe(Effect.provide(boot(store)))   // the first process ends here
    const archived = yield* stateAfter(absenceId, 1500).pipe(Effect.provide(boot(store)))
    expect(archived._tag).toBe("ArchivedAbsence")
  }))
})
