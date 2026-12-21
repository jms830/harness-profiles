/**
 * Pure launch rules (v0.1 src/launch.js semantics): curated forwarded-argument
 * allowlists, the minimal child environment and the literal native invocation.
 * Native modules extend a launch through a `LaunchContribution` instead of
 * editing these rules.
 */
import { Result } from "effect"
import * as path from "node:path"
import type { AgentId } from "../domain/manifest.ts"
import type { GeneratedFile } from "../views/transactions.ts"
import { LaunchError, launchError } from "./errors.ts"
import { checkForwarded, type MergeUse } from "./native-args/check.ts"
import { applyMerges } from "./native-args/merge.ts"

/** Data native modules (native context, MCP) add to a launch. */
export interface LaunchContribution {
  /** Literal environment values set for the child (cannot override the root variable or Pi offline/telemetry). */
  readonly env: Readonly<Record<string, string>>
  /** Extra names inherited from the invoking environment when present. */
  readonly envNames: ReadonlyArray<string>
  /** Arguments inserted after the curated base arguments, before forwarded ones. */
  readonly args: ReadonlyArray<string>
  /** Arguments placed after `args` unless the forwarded arguments use `omitWhen` (Pi `--no-mcp` drops MCP modules). */
  readonly conditionalArgs?: ReadonlyArray<{ readonly omitWhen: string; readonly args: ReadonlyArray<string> }>
  /** Replace executable, prefix and curated base args (e.g. a Pi SDK host module run by node). */
  readonly replaceBaseArgs?: {
    readonly executable: string
    readonly prefixArgs: ReadonlyArray<string>
    readonly args: ReadonlyArray<string>
  }
  /** Files for the replaceable generation (see views `GeneratedFile`). */
  readonly generated: ReadonlyArray<GeneratedFile>
  /** Launch refuses before any mutation unless ok. */
  readonly readiness: { readonly ok: boolean; readonly code?: string; readonly message?: string }
  /**
   * Value of the adapter's root variable when the composed plan's route says
   * otherwise (Pi base-agent-dir runs on the base dir). `null` means the child
   * must NOT have the root variable at all (Claude shared identity: setting
   * CLAUDE_CONFIG_DIR, even to its default, selects another Keychain item).
   * Only the plan-derived contributor sets it; default is the plan's private root.
   */
  readonly rootValue?: string | null
  /** Lines written to stderr before the child starts (e.g. an untested harness version); never a refusal. */
  readonly notices?: ReadonlyArray<string>
}

/** v0.1 behaviour: CLI route, private root as the root variable, nothing extra. */
export const defaultContribution: LaunchContribution = { env: {}, envNames: [], args: [], generated: [], readiness: { ok: true } }

/** What launch needs from a plan; `planProfile` results satisfy it. */
export interface LaunchPlan {
  readonly agent: AgentId
  readonly executable: string
  readonly prefixArgs: ReadonlyArray<string>
  readonly cwd: string
  readonly privateRoot: string
  readonly selected: ReadonlyArray<{ readonly id: string; readonly path: string }>
  readonly environment: Readonly<Record<string, unknown>>
}

// Claude's macOS Keychain account is selected by USER, independently of its config root.
const PLATFORM_NAMES = ["PATH", "Path", "HOME", "USER", "USERPROFILE", "SystemRoot", "SYSTEMROOT", "ComSpec", "COMSPEC", "PATHEXT", "TEMP", "TMP", "TMPDIR", "TERM", "COLORTERM", "LANG", "LC_ALL", "NO_COLOR"]

const inheritedNames = (plan: LaunchPlan): ReadonlyArray<string> => {
  const names = plan.environment.inheritedNames
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : []
}
const rootVariable = (plan: LaunchPlan): string | null =>
  typeof plan.environment.rootVariable === "string" ? plan.environment.rootVariable : null

/** Minimal platform names + explicitly declared names, then fixed controls. Values never leave this map. */
export const childEnvironment = (
  plan: LaunchPlan,
  source: Readonly<Record<string, string | undefined>>,
  contribution: LaunchContribution = defaultContribution
): Record<string, string> => {
  const env: Record<string, string> = {}
  for (const name of [...PLATFORM_NAMES, ...inheritedNames(plan), ...contribution.envNames]) {
    const value = source[name]
    if (value !== undefined) env[name] = value
  }
  Object.assign(env, contribution.env)
  const root = rootVariable(plan)
  if (root !== null) {
    if (contribution.rootValue === null) delete env[root]
    else env[root] = contribution.rootValue ?? plan.privateRoot
  }
  if (plan.agent === "pi") {
    env.PI_OFFLINE = "1"
    env.PI_TELEMETRY = "0"
  }
  return env
}

/** Forwarded arguments against the harness's native argument inventory (native-args/). */
export const validateForwarded = (agent: AgentId, args: ReadonlyArray<string>): Result.Result<void, LaunchError> => {
  const checked = checkForwarded(agent, args)
  return Result.isFailure(checked) ? Result.fail(checked.failure) : Result.void
}

export interface NativeInvocation {
  readonly executable: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  /** Forwarded options that extended the profile for this launch (reported, never values). */
  readonly extensions: ReadonlyArray<MergeUse>
  /** Forwarded options hprof's inventory doesn't list, passed through unchecked (reported, never values). */
  readonly unlisted: ReadonlyArray<string>
}

/**
 * Pure: refuse Windows cmd/bat shims. Since CVE-2024-27980 they can only be spawned through a
 * shell, and hprof never launches natives through one. Shims (npm, pnpm, Volta, Scoop) are
 * batch files whose target is only known by interpreting them, so hprof does not resolve them
 * either: the operator binds the real executable. The message names the shim file only.
 */
export const checkExecutable = (executable: string, platform: NodeJS.Platform): Result.Result<void, LaunchError> =>
  platform === "win32" && /\.(cmd|bat)$/i.test(executable)
    ? Result.fail(launchError(
      "LAUNCH_SHELL_SHIM",
      `Windows shell shim ${JSON.stringify(path.win32.basename(executable))} cannot be launched without a shell; bind the real executable instead: the native .exe (for Codex, the codex.exe its npm package installs), or node.exe with the CLI's .js entry in prefixArgs`
    ))
    : Result.void

/** Longest single argument Linux accepts (MAX_ARG_STRLEN 131072 bytes, terminating NUL included); other platforms have no per-argument limit. */
export const NATIVE_ARGUMENT_MAX_BYTES = 131_071

// CreateProcessW counts the executable, spaces, argv quoting, and the NUL in
// UTF-16 units. Backslashes are doubled before a literal or closing quote.
const WINDOWS_COMMAND_LINE_MAX_UNITS = 32_767
const windowsArgumentUnits = (arg: string): number => {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg.length
  let units = arg.length + 2
  for (const [escaped] of arg.matchAll(/\\*(?:"|$)/g)) units += escaped.length
  return units
}
const windowsCommandLineUnits = (executable: string, args: ReadonlyArray<string>): number =>
  windowsArgumentUnits(executable) + 1 + args.reduce((total, arg) => total + 1 + windowsArgumentUnits(arg), 0)

/** Literal executable/argv/cwd for the native child; argv is never shell-joined. */
export const nativeInvocation = (
  plan: LaunchPlan,
  generation: string,
  forwarded: ReadonlyArray<string> = [],
  platform: NodeJS.Platform = process.platform,
  contribution: LaunchContribution = defaultContribution
): Result.Result<NativeInvocation, LaunchError> => {
  const checked = checkForwarded(plan.agent, forwarded)
  if (Result.isFailure(checked)) return Result.fail(checked.failure)
  const { merges, unlisted } = checked.success
  const base = contribution.replaceBaseArgs
  const executable = base?.executable ?? plan.executable
  const shim = checkExecutable(executable, platform)
  if (Result.isFailure(shim)) return Result.fail(shim.failure)
  const conditional = (contribution.conditionalArgs ?? []).flatMap((c) => (merges.some((m) => m.option === c.omitWhen) ? [] : c.args))
  const assemble = (leading: ReadonlyArray<string>): Result.Result<NativeInvocation, LaunchError> => {
    const curated = [...leading, ...contribution.args, ...conditional]
    const merged = applyMerges(curated, forwarded, merges)
    // A merge joins hprof's text (e.g. a profile prompt) with the caller's: refuse a combined value the OS would reject at spawn.
    const oversized = platform !== "linux" ? -1 : merged.curated.findIndex((arg, i) => arg !== curated[i] && Buffer.byteLength(arg, "utf8") > NATIVE_ARGUMENT_MAX_BYTES)
    if (oversized !== -1) {
      const option = merged.curated[oversized - 1] ?? "argument"
      return Result.fail(launchError(
        "LAUNCH_ARGUMENT_TOO_LARGE",
        `the combined ${option} value exceeds ${NATIVE_ARGUMENT_MAX_BYTES} bytes, the limit for one native argument; shorten the forwarded text or the profile prompt`
      ))
    }
    const args = [...merged.curated, ...merged.forwarded]
    if (platform === "win32" && plan.agent === "omp" && windowsCommandLineUnits(executable, args) > WINDOWS_COMMAND_LINE_MAX_UNITS) {
      return Result.fail(launchError(
        "LAUNCH_ARGUMENT_TOO_LARGE",
        `the OMP command line exceeds ${WINDOWS_COMMAND_LINE_MAX_UNITS} UTF-16 units on Windows; shorten the profile prompt or forwarded arguments`
      ))
    }
    return Result.succeed({ executable, args, cwd: plan.cwd, extensions: merges, unlisted })
  }
  const paths = platform === "win32" ? path.win32 : path.posix
  const reference = `Operator-selected skill references (not a security boundary or native discovery allowlist): ${
    plan.selected.map((skill) => JSON.stringify(paths.join(generation, "skills", skill.id, "SKILL.md"))).join(", ")
  }. Read these when relevant. Ambient native skills may remain available.`
  if (base) return assemble([...base.prefixArgs, ...base.args])
  let curated: Array<string>
  if (plan.agent === "pi") {
    curated = ["--no-skills", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"]
    for (const skill of plan.selected) curated.push("--skill", paths.join(generation, "skills", skill.id))
  } else if (plan.agent === "claude") {
    curated = ["--settings", paths.join(generation, "settings.json"), "--setting-sources", "user", "--append-system-prompt", reference]
  } else if (plan.agent === "codex") {
    curated = ["-c", `developer_instructions=${JSON.stringify(reference)}`]
  } else {
    return Result.fail(launchError("LAUNCH_UNSUPPORTED", `${plan.agent}: native invocation unsupported`))
  }
  return assemble([...plan.prefixArgs, ...curated])
}
