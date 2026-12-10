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

## Verdict

The aggregate carries over cleanly, and the actor removes the concurrency retry, the transaction plumbing and the
outbox. The price is a projection with a revision guard, unordered events, and read-your-writes for the HTTP answer.
For a plain list-and-edit module like `absence`, that trade isn't worth it. It is worth it for a module that waits:
approvals, timers, multi-step flows across modules.
