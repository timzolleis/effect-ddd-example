import { Schema } from "effect"
import { UserId } from "../../shared/ids.ts"
import { AbsenceId } from "./absence-id.ts"
import type { AbsenceAlreadyActiveError, AbsenceAlreadyArchivedError, AbsenceStillDraftError } from "./absence.ts"

// Schema-backed, as Aggregate.Refusal is: an error that crosses a wire or a store (a Shem actor's method) needs a Schema.
// Literal fields, not imports of absence.ts or period.ts: those import this file, and a value import back would be a cycle.
const EditableAbsenceTag = Schema.Literals(["DraftAbsence", "ActiveAbsence"])

// raised by the find (and AbsenceViews.getAbsenceById)
export class AbsenceNotFoundError extends Schema.TaggedError<AbsenceNotFoundError>()("AbsenceNotFoundError", { absenceId: AbsenceId }) {}

// raised by the rules and createPeriod
export class NotAbsenceCreatorError extends Schema.TaggedError<NotAbsenceCreatorError>()("NotAbsenceCreatorError", {
  absenceId: AbsenceId, actorId: UserId,
}) {}
export class NotAllowedToEditAbsenceError extends Schema.TaggedError<NotAllowedToEditAbsenceError>()("NotAllowedToEditAbsenceError", {
  absenceId: AbsenceId, actorId: UserId, absenceState: EditableAbsenceTag,
}) {}
export class NotAllowedToDeleteAbsenceError extends Schema.TaggedError<NotAllowedToDeleteAbsenceError>()("NotAllowedToDeleteAbsenceError", {
  absenceId: AbsenceId, actorId: UserId, absenceState: EditableAbsenceTag,
}) {}

export class AssigneeNotInOrganizationError extends Schema.TaggedError<AssigneeNotInOrganizationError>()("AssigneeNotInOrganizationError", {
  assigneeId: UserId,
}) {}
export class NotAllowedToAssignAbsenceError extends Schema.TaggedError<NotAllowedToAssignAbsenceError>()("NotAllowedToAssignAbsenceError", {
  actorId: UserId, assigneeId: UserId,
}) {}
export class AbsenceEditWindowClosedError extends Schema.TaggedError<AbsenceEditWindowClosedError>()("AbsenceEditWindowClosedError", {
  absenceId: AbsenceId, createdAt: Schema.DateTimeUtc, editableUntil: Schema.DateTimeUtc,
}) {}
export class AbsenceOngoingError extends Schema.TaggedError<AbsenceOngoingError>()("AbsenceOngoingError", {
  absenceId: AbsenceId, period: Schema.Struct({ from: Schema.DateTimeUtc, to: Schema.DateTimeUtc }),
}) {}
export class InvalidPeriodError extends Schema.TaggedError<InvalidPeriodError>()("InvalidPeriodError", {
  from: Schema.DateTimeUtc, to: Schema.DateTimeUtc,
}) {}

// raised by the writes: another write came first (a taken id on insert, a changed row on update)
export class AbsenceChangedConcurrentlyError extends Schema.TaggedError<AbsenceChangedConcurrentlyError>()("AbsenceChangedConcurrentlyError", {
  absenceId: AbsenceId,
}) {}

// Only for the exhaustive HTTP mapper; never in a signature.
export type AbsenceError =
  | AbsenceNotFoundError | AbsenceStillDraftError | AbsenceAlreadyActiveError | AbsenceAlreadyArchivedError
  | NotAbsenceCreatorError | NotAllowedToEditAbsenceError | NotAllowedToDeleteAbsenceError
  | AssigneeNotInOrganizationError | NotAllowedToAssignAbsenceError | AbsenceEditWindowClosedError
  | AbsenceOngoingError | InvalidPeriodError | AbsenceChangedConcurrentlyError
