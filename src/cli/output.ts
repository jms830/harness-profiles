/**
 * CLI output contract: stdout carries only requested results (command output,
 * requested help, version); every diagnostic goes to stderr. Rendering is
 * deterministic (no colors) and value-safe: parse errors name flags and
 * arguments but never echo the values the user typed.
 */
import { Console, Effect, Layer, Runtime, Schema } from "effect"
import { CliError, CliOutput } from "effect/cli"
import type { InvalidBundle } from "../domain/skills.ts"

/**
 * Any expected failure with a stable code and a value-safe message. Domain and
 * native modules define their own `Schema.TaggedError` classes with this shape.
 */
export interface RenderableError {
  readonly _tag: string
  readonly code: string
  readonly message: string
}

export const ExitCode = { ok: 0, failure: 1, usage: 2, internal: 70 } as const

/** Terminal failure whose diagnostics were already written; carries the process exit code. */
export class CliExit extends Schema.TaggedError<CliExit>()("CliExit", {
  exitCode: Schema.Number
}) {
  override get [Runtime.errorExitCode](): number {
    return this.exitCode
  }
}

const formatter = CliOutput.defaultFormatter({ colors: false })

const FLAG_NAME = /^--?[a-z][a-z0-9-]*$/
const SAFE_NAME = /^[a-z][a-z0-9-]*$/

/** Value-safe one-line description of a parse error. */
export const describeCliError = (error: CliError.CliError): string => {
  switch (error._tag) {
    case "UnrecognizedOption":
      return FLAG_NAME.test(error.option) ? `unrecognized flag: ${error.option}` : "unrecognized flag"
    case "MissingOption":
      return `missing required flag: --${error.option}`
    case "MissingArgument":
      return `missing required argument: <${error.argument}>`
    case "UnexpectedArgument":
      return `unexpected positional argument count: ${error.arguments.length}`
    case "InvalidValue":
      return `invalid value for ${error.kind === "flag" ? `--${error.option}` : `<${error.option}>`}`
    case "UnknownSubcommand":
      return SAFE_NAME.test(error.subcommand) ? `unknown subcommand: ${error.subcommand}` : "unknown subcommand"
    default:
      return `invalid invocation (${error._tag})`
  }
}

export const usageLine = (message: string) => `hprof: error[USAGE]: ${message}`

/** Help/version to stdout when requested; invalid invocations (help + errors) to stderr. */
export const presenterLayer: Layer.Layer<never> = CliOutput.layerPresenter({
  present: (event) => {
    switch (event._tag) {
      case "Version":
        return Console.log(formatter.formatVersion(event.name, event.version))
      case "Help":
        return event.reason === "Requested"
          ? Console.log(formatter.formatHelpDoc(event.helpDoc))
          : Console.error(formatter.formatHelpDoc(event.helpDoc))
      case "InvalidInvocation":
        return Console.error(
          [formatter.formatHelpDoc(event.helpDoc), ...event.errors.map((error) => usageLine(describeCliError(error)))].join("\n")
        )
    }
  }
})

export type OutputFormat = "human" | "json"

/** One deterministic stderr record for an expected domain failure. */
export const renderError = (error: RenderableError, format: OutputFormat): string =>
  format === "json"
    ? JSON.stringify({ error: { tag: error._tag, code: error.code, message: error.message } })
    : `hprof: error[${error.code}]: ${error.message}`

/** One deterministic stderr record for a non-fatal diagnostic. */
export const renderWarning = (code: string, message: string): string => `hprof: warning[${code}]: ${message}`

/** Value-safe JSON form of a skipped invalid skill bundle. */
export const skippedBundle = (bundle: InvalidBundle) =>
  ({ source: bundle.source, relative: bundle.relative, path: bundle.path, code: bundle.error.code, message: bundle.error.message })

/** Warn (stderr) about each invalid bundle the shared inventory skipped. */
export const warnSkippedBundles = (invalid: ReadonlyArray<InvalidBundle>) =>
  Effect.forEach(invalid, (bundle) =>
    Console.error(renderWarning(
      "SKILL_BUNDLE_SKIPPED",
      `skipped invalid skill bundle ${bundle.path} (source ${bundle.source}): ${bundle.error.code}: ${bundle.error.message}`
    )), { discard: true })

/** Render expected domain failures of a command handler, then exit 1. */
export const renderFailures = (format: OutputFormat) =>
<A, E extends RenderableError, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, CliExit, R> =>
  Effect.catch(effect, (error) =>
    Effect.andThen(Console.error(renderError(error, format)), Effect.fail(new CliExit({ exitCode: ExitCode.failure }))))

/**
 * Edge policy for anything a handler did not render: parse failures were
 * already presented (exit 2); defects get a generic line (exit 70) because
 * their contents are not known to be value-safe.
 */
export const finalizeExit = <A, R>(effect: Effect.Effect<A, CliExit | CliError.CliError, R>): Effect.Effect<A, CliExit, R> =>
  effect.pipe(
    Effect.catch((error) =>
      error._tag === "CliExit" ? Effect.fail(error) : Effect.fail(new CliExit({ exitCode: ExitCode.usage }))
    ),
    Effect.catchDefect(() =>
      Effect.andThen(
        Console.error("hprof: error[INTERNAL]: unexpected failure (details withheld)"),
        Effect.fail(new CliExit({ exitCode: ExitCode.internal }))
      )
    )
  )
