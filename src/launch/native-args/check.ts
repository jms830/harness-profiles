/**
 * The one forwarded-argument validator. It walks argv the way the native
 * parser does (arity, `--`, attached values, short bundles, subcommand
 * position) so it finds the same option boundaries, then applies each
 * option's class. Messages carry option names only, never values.
 */
import { Result } from "effect"
import type { AgentId } from "../../domain/manifest.ts"
import { LaunchError, launchError } from "../errors.ts"
import { inventoryFor } from "./inventories.ts"
import type { NativeArgInventory, OptionSpec, ValueVerdict } from "./types.ts"

/** One forwarded option occurrence the profile accepts as a launch-time extension. */
export interface MergeUse {
  readonly option: string
  readonly reason: string
  readonly rule?: string
  /** Index of the option token in the forwarded argv, and how many tokens it spans. */
  readonly index: number
  readonly span: number
  readonly values: ReadonlyArray<string>
}

export interface ForwardedCheck {
  readonly merges: ReadonlyArray<MergeUse>
  /** Unknown long options left for the harness to validate (Pi extension flags). */
  readonly deferred: ReadonlyArray<string>
  /** Options the inventory doesn't list, forwarded unchecked (`unknownLong: "pass"`). */
  readonly unlisted: ReadonlyArray<string>
  readonly subcommand: string | null
}

/** A token the native parser would read as an option rather than a value. */
const OMP_MODES = new Set(["text", "json", "rpc", "rpc-ui", "acp"])

const OPTION_LIKE = /^--?[A-Za-z?][\w.-]*(=|$)/

const refuse = (agent: AgentId, name: string, reason: string) =>
  Result.fail(launchError("LAUNCH_FLAG_REFUSED", `${agent} option ${name} is refused: ${reason}`))

const index = (inventory: NativeArgInventory): Map<string, OptionSpec> => {
  const map = new Map<string, OptionSpec>()
  for (const option of inventory.options) for (const name of option.names) map.set(name, option)
  return map
}

const subcommandSpec = (inventory: NativeArgInventory, word: string) =>
  inventory.subcommands.find((s) => s.names.includes(word))

/** Validate `args` (everything after hprof's own `--`) for `agent`. */
export const checkForwarded = (agent: AgentId, args: ReadonlyArray<string>): Result.Result<ForwardedCheck, LaunchError> => {
  if (args.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
    return Result.fail(launchError("LAUNCH_ARGS_INVALID", "native arguments must be literal strings"))
  }
  const inventory = inventoryFor(agent)
  if (inventory === undefined) return Result.fail(launchError("LAUNCH_UNSUPPORTED", `${agent}: launch unsupported`))
  const options = index(inventory)
  const { syntax } = inventory
  const merges: Array<MergeUse> = []
  const deferred: Array<string> = []
  const unlisted: Array<string> = []
  let subcommand: string | null = null
  let ompMode: string | undefined
  let invalidOmpMode = false
  let opaqueFrom = -1
  let positionalSeen = false
  let afterDashDash = false
  /** Set by a `commandAfter` subcommand: its next positional starts an opaque command line. */
  let commandPending = false

  const positional = (i: number, word: string): Result.Result<void, LaunchError> => {
    if (commandPending) {
      opaqueFrom = i
      return Result.void
    }
    const first = !positionalSeen
    positionalSeen = true
    if (!first) return Result.void
    if (syntax.subcommandAt === "first-arg" && i !== 0) return Result.void
    const spec = subcommandSpec(inventory, word)
    if (spec === undefined) return Result.void
    if (spec.class === "refuse") {
      return Result.fail(launchError("LAUNCH_SUBCOMMAND_REFUSED", `${agent} subcommand ${word} is refused: ${spec.reason}`))
    }
    subcommand = word
    if (spec.commandAfter) commandPending = true
    return Result.void
  }

  /** Apply class (and value class) for one occurrence spanning args[i .. i+span). */
  const apply = (spec: OptionSpec, name: string, i: number, span: number, values: ReadonlyArray<string>): Result.Result<void, LaunchError> => {
    let verdict: ValueVerdict = spec.class === "merge"
      ? { class: "merge", reason: spec.reason, ...(spec.rule !== undefined ? { rule: spec.rule } : {}) }
      : spec.class === "refuse"
      ? { class: "refuse", reason: spec.reason }
      : { class: "pass" }
    if (spec.class !== "refuse" && spec.value !== undefined) {
      for (const value of values) {
        const v = spec.value(value)
        if (v.class === "refuse") { verdict = v; break }
        if (v.class === "merge") verdict = v
      }
    }
    if (verdict.class === "refuse") return refuse(agent, name, verdict.reason)
    if (agent === "omp" && name === "--mode") {
      ompMode = values[0]
      invalidOmpMode ||= ompMode === undefined || !OMP_MODES.has(ompMode)
    }
    if (verdict.class === "merge") {
      merges.push({ option: spec.names[0]!, reason: verdict.reason, ...(verdict.rule !== undefined ? { rule: verdict.rule } : {}), index: i, span, values })
    }
    return Result.void
  }

  /** Consume values for `spec` starting after token i; returns the values and tokens consumed. */
  const take = (spec: OptionSpec, name: string, i: number): Result.Result<ReadonlyArray<string>, LaunchError> => {
    const next = (k: number) => args[k]
    switch (spec.arity) {
      case "none":
        return Result.succeed([])
      case "one": {
        const value = next(i + 1)
        // A value that the harness might read as an option is refused: it could otherwise smuggle a refused flag.
        if (value === undefined || OPTION_LIKE.test(value)) return Result.fail(launchError("LAUNCH_ARGS_INVALID", `missing ${agent} option value: ${name}`))
        return Result.succeed([value])
      }
      case "optional": {
        const value = next(i + 1)
        return Result.succeed(value !== undefined && !value.startsWith("-") && !(agent === "pi" && value.startsWith("@")) ? [value] : [])
      }
      case "variadic": {
        const values: Array<string> = []
        for (let k = i + 1; k < args.length && !args[k]!.startsWith("-"); k++) values.push(args[k]!)
        if (values.length === 0) return Result.fail(launchError("LAUNCH_ARGS_INVALID", `missing ${agent} option value: ${name}`))
        return Result.succeed(values)
      }
    }
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (afterDashDash || arg === "-" || !arg.startsWith("-")) {
      const r = positional(i, arg)
      if (Result.isFailure(r)) return Result.fail(r.failure)
      if (opaqueFrom !== -1) break
      continue
    }
    if (arg === "--") {
      afterDashDash = true
      continue
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=")
      const name = eq === -1 ? arg : arg.slice(0, eq)
      const spec = options.get(name)
      if (spec === undefined) {
        if (syntax.unknownLong === "defer") {
          // Pi's own rule for extension flags (args.js): take the next token unless it starts with - or @.
          deferred.push(name)
          if (eq === -1) {
            const value = args[i + 1]
            if (value !== undefined && !value.startsWith("-") && !value.startsWith("@")) i++
          }
          continue
        }
        if (syntax.unknownLong === "pass") {
          // No known arity: an attached value travels with it; the next token is checked on its own.
          unlisted.push(name)
          continue
        }
        return Result.fail(launchError("LAUNCH_FLAG_REFUSED", `${agent} option ${name} is not in the ${agent} argument inventory`))
      }
      if (eq !== -1) {
        if (spec.class === "refuse") return refuse(agent, name, spec.reason)
        if (syntax.inlineValue !== "all") {
          return Result.fail(launchError("LAUNCH_ARGS_INVALID", `${agent} does not accept ${name}=<value> for built-in options; write ${name} <value>`))
        }
        if (spec.arity === "none") return Result.fail(launchError("LAUNCH_ARGS_INVALID", `${agent} option ${name} takes no value`))
        const r = apply(spec, name, i, 1, [arg.slice(eq + 1)])
        if (Result.isFailure(r)) return Result.fail(r.failure)
        continue
      }
      const values = take(spec, name, i)
      if (Result.isFailure(values)) return Result.fail(values.failure)
      const r = apply(spec, name, i, 1 + values.success.length, values.success)
      if (Result.isFailure(r)) return Result.fail(r.failure)
      i += values.success.length
      continue
    }

    // Single dash: an exact name first (Pi has multi-letter short names like -ns), then bundles.
    const exact = options.get(arg)
    if (exact !== undefined) {
      const values = take(exact, arg, i)
      if (Result.isFailure(values)) return Result.fail(values.failure)
      const r = apply(exact, arg, i, 1 + values.success.length, values.success)
      if (Result.isFailure(r)) return Result.fail(r.failure)
      i += values.success.length
      continue
    }
    if (!syntax.shortBundling) {
      if (syntax.unknownLong === "defer") {
        // Pi has no short bundles, so an unknown short can't hide a known one; Pi decides.
        deferred.push(arg.split("=")[0]!)
        continue
      }
      return Result.fail(launchError("LAUNCH_FLAG_REFUSED", `${agent} option ${arg.split("=")[0]} is not in the ${agent} argument inventory`))
    }
    // -abc: boolean shorts in turn; the first short that takes a value consumes the rest (`-mgpt`, `-cK=V`, `-s=x`).
    let consumedNext = 0
    for (let k = 1; k < arg.length; k++) {
      const name = `-${arg[k]}`
      const spec = options.get(name)
      if (spec === undefined) {
        if (syntax.unknownLong !== "pass") {
          return Result.fail(launchError("LAUNCH_FLAG_REFUSED", `${agent} option ${name} is not in the ${agent} argument inventory`))
        }
        // Treated as a boolean, so the letters after it are still checked (`-Zp` still refuses `-p`).
        unlisted.push(name)
        continue
      }
      if (spec.arity === "none") {
        const r = apply(spec, name, i, 1, [])
        if (Result.isFailure(r)) return Result.fail(r.failure)
        continue
      }
      let rest = arg.slice(k + 1)
      if (rest.startsWith("=")) rest = rest.slice(1)
      if (rest.length > 0) {
        const r = apply(spec, name, i, 1, [rest])
        if (Result.isFailure(r)) return Result.fail(r.failure)
      } else {
        const values = take(spec, name, i)
        if (Result.isFailure(values)) return Result.fail(values.failure)
        const r = apply(spec, name, i, 1 + values.success.length, values.success)
        if (Result.isFailure(r)) return Result.fail(r.failure)
        consumedNext = values.success.length
      }
      break
    }
    i += consumedNext
  }
  if (merges.some(({ option }) => option === "--session-id") && agent === "omp") {
    if (invalidOmpMode) return refuse(agent, "--mode", "named sessions require a recognized mode")
    if (ompMode === "acp") return refuse(agent, "--session-id", "ACP mode does not open named sessions")
  }
  return Result.succeed({ merges, deferred, unlisted, subcommand })
}
