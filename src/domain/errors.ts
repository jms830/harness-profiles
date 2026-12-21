/**
 * Expected failures of the hprof domain. Every error carries a stable `code`
 * (part of the CLI contract) and a value-safe `message`: messages may name
 * fields, identifiers, manifest paths and filesystem paths, but never echo
 * arbitrary field values, file contents or native arguments.
 */
import { Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"

export const ManifestCode = Schema.Literals(["MANIFEST_UNREADABLE", "MANIFEST_NOT_JSON", "MANIFEST_INVALID"])
export class ManifestError extends Schema.TaggedError<ManifestError>()("ManifestError", {
  code: ManifestCode,
  message: Schema.String
}) {}

export const SkillCode = Schema.Literals(["SKILL_NOT_DIRECTORY", "SKILL_ESCAPES_BUNDLE", "SKILL_UNREADABLE", "SKILL_FRONTMATTER", "SKILL_NAME", "SKILL_DESCRIPTION"])
export class SkillError extends Schema.TaggedError<SkillError>()("SkillError", {
  code: SkillCode,
  message: Schema.String
}) {}

export const SelectionCode = Schema.Literals([
  "PROFILE_UNKNOWN",
  "SOURCE_LAYOUT",
  "RESOURCE_UNSAFE",
  "SKILL_MISSING",
  "SKILL_AMBIGUOUS",
  "SKILL_COLLISION",
  "DRAFT_NOT_GRANTABLE"
])
export class SelectionError extends Schema.TaggedError<SelectionError>()("SelectionError", {
  code: SelectionCode,
  message: Schema.String
}) {}

export const PlanCode = Schema.Literals([
  "PLAN_STRICT_UNSUPPORTED",
  "PLAN_LAUNCH_UNSUPPORTED",
  "PLAN_TARGET_MISSING",
  "PLAN_STATE_OVERLAP",
  "PLAN_CWD_INVALID",
  "PLAN_PROMPT_UNREADABLE",
  "PLAN_PROMPT_INVALID"
])
export class PlanError extends Schema.TaggedError<PlanError>()("PlanError", {
  code: PlanCode,
  message: Schema.String
}) {}

/** A filesystem operation failed for a reason other than a domain rule. */
export class FileAccessError extends Schema.TaggedError<FileAccessError>()("FileAccessError", {
  code: Schema.Literal("FILE_ACCESS"),
  message: Schema.String
}) {}

export const ExportCode = Schema.Literals(["EXPORT_UNSUPPORTED_ADAPTER", "EXPORT_PROTOCOL_UNSUPPORTED"])
export class ExportError extends Schema.TaggedError<ExportError>()("ExportError", {
  code: ExportCode,
  message: Schema.String
}) {}

export const AdoptionCode = Schema.Literals([
  "INIT_EXISTS",
  "INSPECT_NOT_PROFILE_DIRECTORY",
  "INSPECT_SKILLS_NOT_DIRECTORY",
  "MIGRATE_NOT_V1",
  "MIGRATE_UNKNOWN_PROFILE",
  "MIGRATE_INVALID",
  "MIGRATE_STALE_PREVIEW",
  "MIGRATE_IN_PLACE",
  "MIGRATE_OUTPUT_EXISTS"
])
export class AdoptionError extends Schema.TaggedError<AdoptionError>()("AdoptionError", {
  code: AdoptionCode,
  message: Schema.String
}) {}

export type HprofError = ManifestError | SkillError | SelectionError | PlanError | FileAccessError | ExportError | AdoptionError

/**
 * Value-safe conversion of a platform error: keeps the reason, operation and
 * path (paths come from the manifest or the filesystem, not secret values) and
 * drops native descriptions/causes.
 */
export const fromPlatformError = (error: PlatformError): FileAccessError => {
  const reason = error.reason
  const where = reason._tag === "BadArgument" ? "" : reason.pathOrDescriptor === undefined ? "" : ` (${String(reason.pathOrDescriptor)})`
  return new FileAccessError({ code: "FILE_ACCESS", message: `${reason._tag}: ${reason.method}${where}` })
}
