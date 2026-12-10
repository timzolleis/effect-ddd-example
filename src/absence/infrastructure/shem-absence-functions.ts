// Spike: the side effects the absence actor triggers, as Shem function implementations (each a Layer).
import { Effect } from "effect"
import { Fn } from "shem"
import { Prisma } from "~prisma/client"
import { PrismaService } from "~prisma/effect"
import { DomainEvents } from "../../shared/domain-events.ts"
import { ProjectAbsence, PublishAbsenceEvent } from "../actor/absence-entity.ts"
import { absenceRowFromState } from "./prisma-absence-repository.ts"

// Delivery is at least once and unordered: the guard keeps the row at the highest revision seen, so a repeat or a late
// arrival is a no-op. AbsenceViews reads the same table, unchanged.
export const PrismaProjectAbsence = Fn.implement(ProjectAbsence)(({ revision, state: absence }) => Effect.gen(function* () {
  const prisma = yield* PrismaService
  const row = absenceRowFromState(absence)
  yield* prisma.$executeRaw(Prisma.sql`
    insert into "Absence" ("id", "organizationId", "creatorId", "assigneeId", "from", "to", "status", "createdAt", "updatedAt", "activatedAt", "archivedAt", "revision")
    values (${row.id}, ${row.organizationId}, ${row.creatorId}, ${row.assigneeId}, ${row.from}, ${row.to}, ${row.status}::"AbsenceStatus",
            ${row.createdAt}, ${row.updatedAt}, ${row.activatedAt ?? null}, ${row.archivedAt ?? null}, ${revision})
    on conflict ("id") do update set
      "assigneeId" = excluded."assigneeId", "from" = excluded."from", "to" = excluded."to", "status" = excluded."status",
      "updatedAt" = excluded."updatedAt", "activatedAt" = excluded."activatedAt", "archivedAt" = excluded."archivedAt",
      "revision" = excluded."revision"
    where "Absence"."revision" < excluded."revision"`).pipe(Effect.orDie)
}))

export const PublishAbsenceEventToDomainEvents = Fn.implement(PublishAbsenceEvent)(({ event }) => Effect.gen(function* () {
  const domainEvents = yield* DomainEvents
  yield* domainEvents.publishDomainEvent(event)
}))
