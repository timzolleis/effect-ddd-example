// Spike: the absence aggregate as a Shem actor, derived by AggregateActor. One actor per { organizationId, absenceId };
// one method per command (draft, reschedule, reassign, activate, archive, withdraw) plus get, typed from the aggregate.
import { Match } from "effect"
import { AggregateActor } from "../../lib/aggregate-actor.ts"
import { OrganizationId } from "../../shared/ids.ts"
import { Absence, ExpireAbsenceCommand } from "../domain/absence.ts"
import { AbsenceChangedConcurrentlyError, AbsenceNotFoundError } from "../domain/absence-error.ts"
import { AbsenceId } from "../domain/absence-id.ts"

export const {
  definition: AbsenceEntity,
  implementation: absenceEntity,
  project: ProjectAbsence,
  publish: PublishAbsenceEvent,
} = AggregateActor.make(Absence, {
  key: { organizationId: OrganizationId, absenceId: AbsenceId },
  notFound: AbsenceNotFoundError,
  alreadyExists: AbsenceChangedConcurrentlyError,   // as the insert's taken id
  schedules: {
    // an active absence archives itself when its period ends; a reschedule moves the timer, a withdraw cancels it
    periodEnds: {
      command: ExpireAbsenceCommand,
      at: (absence) => Match.valueTags(absence, {
        ActiveAbsence: ({ period }) => period.to,
        DraftAbsence: () => undefined,
        ArchivedAbsence: () => undefined,
        DiscardedAbsence: () => undefined,
      }),
    },
  },
})
