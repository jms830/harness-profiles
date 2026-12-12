/** Expected launch failures: stable codes, value-safe messages (flag names only, never values). */
import { Schema } from "effect"

export const LaunchCode = Schema.Literals([
  "LAUNCH_ARGS_INVALID",
  "LAUNCH_FLAG_REFUSED",
  "LAUNCH_SUBCOMMAND_REFUSED",
  "LAUNCH_UNSUPPORTED",
  "LAUNCH_SHELL_SHIM",
  "LAUNCH_SELECTION_CHANGED",
  "LAUNCH_SPAWN_FAILED",
  "LAUNCH_NOT_READY",
  "LAUNCH_ARGUMENT_TOO_LARGE"
])
export type LaunchCode = typeof LaunchCode.Type

/**
 * `code` is a LaunchCode, or the code a native contribution reports for an
 * unready context (validated as an upper-case identifier).
 */
export class LaunchError extends Schema.TaggedError<LaunchError>()("LaunchError", {
  code: Schema.String,
  message: Schema.String
}) {}

export const launchError = (code: LaunchCode, message: string) => new LaunchError({ code, message })
