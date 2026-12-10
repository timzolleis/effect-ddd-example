# Spike: the absence aggregate on Shem

Question: can an effect-ddd aggregate run as a [Shem](https://github.com/jdegoes/shem) actor, with `domain/` unchanged,
replacing `application/`'s services and the repository's writes?

Answer: yes. The domain fits as is. The read side needs a projection, and a few effect-ddd rules bend (below).

## What was built

| File | What |
|---|---|
| `src/absence/actor/absence-entity.ts` | `AbsenceEntity`: one actor per `{ organizationId, absenceId }`, one method per use case (`draft`, `reschedule`, `reassign`, `activate`, `archive`, `withdraw`) plus `get`. Each handler is `narrow → decide → evolve` from `domain/absence.ts`, in one pure turn. Defines the two functions it triggers: `ProjectAbsence` and `PublishAbsenceEvent`. |
| `src/absence/infrastructure/shem-absence-functions.ts` | `PrismaProjectAbsence`: an upsert into the existing `Absence` table, guarded by `revision`. `PublishAbsenceEventToDomainEvents`: the existing `DomainEvents` port. |
| `test/absence-entity.test.ts` | Seven tests: the lifecycle through the actor and the unchanged `AbsenceViews`, typed refusals, concurrent commands, the projection guard, and a restart over a SQLite store |
| `scripts/shem-vendor.sh` | Shem is unpublished: it builds Shem at a pinned commit into `.shem/shem` (gitignored). Run it before `npm install`. |

Changes outside the spike:
- `effect` 4.0.5 → 4.1.2: the version Shem is built on, so one copy of Effect is installed.
- `absence-error.ts`: `Data.TaggedError` → `Schema.TaggedError` (see finding 1).
- `revision` column on `Absence`.
- `absenceRowFromState` exported.

All 117 existing tests and the 7 new ones pass. `check:doc` already failed on main; it now also differs on the 7 error-class excerpts in `SPEC.md`.

## What worked

- **`domain/` unchanged** (except the error base class). The aggregate's pure `narrow`, `decide` and `evolve` are exactly what a Shem handler wants.
- **Six services and the repository's writes became one ~190-line file.** No `findAbsenceById`, `insertAbsence` or `updateAbsence`, and no `Transactions`.
- **Typed end to end.** `client.archive(...)`'s error type is exactly
  `AbsenceAlreadyArchivedError | AbsenceNotFoundError | AbsenceOngoingError | AbsenceStillDraftError | NotAllowedToEditAbsenceError`,
  and errors arrive as instances of the domain classes. Shem's types also caught a missing `PrismaService` for the projection.
- **No `AbsenceChangedConcurrentlyError` on updates.** An actor runs one turn at a time: 10 concurrent reschedules all
  applied, with no retry.
- **The outbox comes free.** The new state and the turn's `project` and `publish` triggers are saved together, then sent at least once.
- **Durable.** State written by one provider over a SQLite file is restored by the next, which then archives it.
- **Views unchanged.** `PrismaAbsenceViews` reads the projected table with the same SQL, visibility and filters.

## Findings: where effect-ddd bends

1. **Errors must be Schemas.** A method's `error` crosses Shem's wire and store, so `Data.TaggedError` won't do. It is
   `Schema.TaggedError` now, the same base `Aggregate.Refusal` already uses. Their fields are written inline so that
   `absence-error.ts` doesn't import `period.ts` and create a cycle.
2. **No clock and no I/O in a handler.** `now` and the loaded facts (`assigneeIsOrganizationMember`) are method
   arguments: the caller loads and stamps them, as the services do today. A fact that had to be loaded after the state
   is read would need a two-turn method, and another command can run between its turns.
3. **Method handlers don't see the constructor argument.** The `organizationId` and `absenceId` from the actor's key
   are copied into state in `on.start`.
4. **Creating needs a placeholder.** State is `absence: null` until `draft`, and a second `draft` answers
   `AbsenceChangedConcurrentlyError`, as the insert's taken id does today. It's a state the domain doesn't have, which
   the skill warns against.
5. **The projection really is reordered.** Removing the `revision` guard broke the lifecycle test on the in-memory
   provider: an older row landed after a newer one. The guard, and the `revision` in the actor's state, are required.
   The same goes for event subscribers: events arrive in any order.
6. **Read-your-writes is the open design question.** The controller answers each command with the view. The actor's
   `get` returns the domain state, not an `AbsenceView`, and doesn't apply visibility, which is SQL in the views.
   Options:
   - map the state to the view and port the visibility rule to code;
   - make `project` a request that completes before `succeed`, so the row is written when the call returns.
7. **Shem is a preview.** Unpublished and pinned to `effect` 4.1.2; on Node 22, its SQLite store prints an
   experimental warning.

## Not done

- HTTP controller wiring and `app.ts`
- The Effect Cluster provider (only memory and SQLite here)
- Rebuilding the projection: Shem can't list actors, so a rebuild needs its own key list
- `purgeArchivedAbsences`: deleting a row would leave the actor's state in Shem's store; I didn't look for an actor-removal API
- Load or latency measurements

## Round 2: the aggregate as a typed layer over the actor

`src/lib/aggregate-actor.ts` (`AggregateActor.make`) derives the actor from the aggregate, so the hand-written actor
(183 lines) is now 31 lines of configuration (`src/absence/actor/absence-entity.ts`):

```ts
AggregateActor.make(Absence, {
  key: { organizationId: OrganizationId, absenceId: AbsenceId },
  notFound: AbsenceNotFoundError,
  alreadyExists: AbsenceChangedConcurrentlyError,
  schedules: { periodEnds: { command: ExpireAbsenceCommand, at: (absence) => /* period.to while active */ } },
})
```

- **One method per command, named from its tag** (`ArchiveAbsenceCommand` → `archive`).
  - The argument is the command's input, minus the key's fields, plus `now`.
  - The error is the command's rule errors, plus the refusals of the states it doesn't accept, plus not-found (or already-exists for a create).
  - Probed: the derived types equal the hand-written ones, e.g. `archive` fails with exactly
    `AbsenceAlreadyArchivedError | AbsenceNotFoundError | AbsenceOngoingError | AbsenceStillDraftError | NotAllowedToEditAbsenceError`.
- **Generated around each command:** `get`, the `project` and `publish` functions, the state Schema with a `revision`, and the turn itself (narrow → decide → evolve → save, project, publish).
- **`aggregate.ts` gains two things**, a change that would go to the effect-ddd registry:
  - a runtime `accepts` map (which states each command takes);
  - `Aggregate.CommandErrors`, read through a declared-only `~registrations` property.

### Schedules: time as system commands

A schedule names a system command and reads its due time from the state:
- **When the time changes**, the turn sets a durable timer.
- **When the timer fires**, the command is decided with `now` = that time, so the decide stays deterministic.
- **A reschedule** replaces the timer: Shem's one-slot replaces an open request.
- **A state with no time** cancels it.
- **A refusal** at fire time changes nothing.

The domain gained `ExpireAbsenceCommand` → `AbsenceExpiredEvent` → `ArchivedAbsence`: a system intent with no actor,
guarded by the existing `cannotArchiveWhileOngoingRule`.

Tests:
- it fires at `period.to`, with `archivedAt` equal to `period.to`;
- a reschedule moves it;
- a withdraw cancels it;
- a timer set before a restart fires after it (SQLite store).

Mutation-checked: dropping the reschedule, or not ignoring the interrupted timer, fails the reschedule test. Cancelling
on withdraw can't be observed: the expiry would be refused on the archived state anyway.

128 tests pass, the 117 original among them.

### Syncing values from events and timers (not built)

- **Periodic sync** (pull an outside value every N minutes):
  1. A schedule whose `at` is `lastSyncedAt + interval`.
  2. Its turn requests a function that does the I/O.
  3. The response becomes a system command carrying the fetched value.
  4. The new state's `at` moves forward, so it repeats.

  This needs one more option in the wrapper: a schedule that requests a function before deciding. Each actor keeps its own durable timer.
- **Event-driven sync** (another module's event changes this one):
  - The subscriber is a function that triggers a system command on the affected actors.
  - Finding which actors are affected is a query against the projection: Shem can't list actors.
  - Events and triggers arrive in any order and at least once, so the command carries a version or timestamp, and the decide refuses or ignores older ones.

## Verdict

The aggregate carries over cleanly, and the actor removes the concurrency retry, the transaction plumbing and the
outbox. The price is a projection with a revision guard, unordered events, and read-your-writes for the HTTP answer.
For a plain list-and-edit module like `absence`, that trade isn't worth it. It is worth it for a module that waits:
approvals, timers, multi-step flows across modules.
