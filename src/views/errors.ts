/** Expected failures of owned-view transactions; stable codes, value-safe messages (paths only). */
import { Schema } from "effect"

export const ViewCode = Schema.Literals([
  "VIEW_NOT_APPLICABLE",
  "VIEW_STALE_PLAN",
  "VIEW_LOCKED",
  "VIEW_IN_USE",
  "VIEW_TAKEOVER_GATE_HELD",
  "VIEW_LOCK_CHANGED",
  "VIEW_LOCK_OWNER_UNKNOWN",
  "VIEW_LOCK_OWNER_ALIVE",
  "VIEW_UNSAFE_PATH",
  "VIEW_METADATA_INVALID",
  "VIEW_UNOWNED",
  "VIEW_DRIFT",
  "VIEW_INTERRUPTED",
  "VIEW_SETTINGS_CHANGED",
  "VIEW_LINK_UNSUPPORTED",
  "VIEW_NO_PREVIOUS",
  "VIEW_FILE_ACCESS"
])
export type ViewCode = typeof ViewCode.Type

export class ViewError extends Schema.TaggedError<ViewError>()("ViewError", {
  code: ViewCode,
  message: Schema.String
}) {}

export const viewError = (code: ViewCode, message: string) => new ViewError({ code, message })
