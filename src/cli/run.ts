/**
 * `hprof run <manifest> <profile> <agent> <strict|degraded> -- [native argv...]`
 *
 * Native arguments are exactly what follows the first `--`, verbatim (a later
 * `--` is preserved). Extra positionals before `--`, or a missing `--`, are
 * usage errors. hprof writes nothing to stdout during a run: stdout belongs
 * to the native child (protocol output); diagnostics go to stderr.
 */
import { Console, Effect, Stdio } from "effect"
import { Argument, Command } from "effect/cli"
import * as os from "node:os"
import * as path from "node:path"
import { AgentIds, Identifier, loadManifest, type AgentId } from "../domain/manifest.ts"
import { planProfile, type Mode } from "../domain/plan.ts"
import { LaunchContributor } from "../launch/contributor.ts"
import { launchProfile, type NativeOutcome } from "../launch/lifetime.ts"
import { ViewHost } from "../views/host.ts"
import { CliExit, ExitCode, renderFailures, usageLine } from "./output.ts"
import { warnSkipped } from "../reporting/skipped.ts"

const USAGE = "run requires <manifest> <profile> <agent> <strict|degraded> -- [native argv...]"

const planFor = (file: string, profile: string, agent: AgentId, mode: Mode) =>
  Effect.flatMap(loadManifest(file), (manifest) => planProfile(manifest, profile, agent, mode))

/** Arguments after the first `--` of the raw invocation, if the parsed tail is exactly that. */
export const nativeTail = (raw: ReadonlyArray<string>, parsed: ReadonlyArray<string>): ReadonlyArray<string> | undefined => {
  const dash = raw.indexOf("--")
  if (dash < 0) return undefined
  const tail = raw.slice(dash + 1)
  return tail.length === parsed.length && tail.every((arg, i) => arg === parsed[i]) ? tail : undefined
}

/**
 * CLI edge: report the native status. A signal death is re-raised on hprof
 * itself (default disposition) so callers observe the same termination.
 */
export const exitWith = (outcome: NativeOutcome) =>
  Effect.gen(function*() {
    if (outcome.signal !== null) {
      const signal = outcome.signal as NodeJS.Signals
      yield* Effect.sync(() => {
        process.removeAllListeners(signal)
        process.kill(process.pid, signal)
      })
      // Only reached where the signal cannot terminate this process.
      return yield* new CliExit({ exitCode: 128 + (os.constants.signals[signal] ?? 0) })
    }
    if (outcome.code !== 0) return yield* new CliExit({ exitCode: outcome.code ?? ExitCode.failure })
  })

export const runCommand = Command.make(
  "run",
  {
    manifest: Argument.String("manifest").pipe(Argument.withDescription("Path to the profiles manifest (JSON)")),
    profile: Argument.String("profile").pipe(Argument.withSchema(Identifier), Argument.withDescription("Profile identifier")),
    agent: Argument.Literals("agent", AgentIds).pipe(Argument.withDescription(`Target harness: ${AgentIds.join("|")}`)),
    mode: Argument.Literals("mode", ["strict", "degraded"] as const).pipe(Argument.withDescription("Selection mode: strict|degraded")),
    native: Argument.String("native").pipe(Argument.variadic(), Argument.withDescription("Native arguments after `--`, forwarded verbatim"))
  },
  ({ agent, manifest, mode, native, profile }) =>
    Effect.gen(function*() {
      const raw = yield* (yield* Stdio.Stdio).args
      const forwarded = nativeTail(raw, native)
      if (forwarded === undefined) {
        yield* Console.error(usageLine(USAGE))
        return yield* new CliExit({ exitCode: ExitCode.usage })
      }
      const outcome = yield* Effect.gen(function*() {
        const replan = planFor(manifest, profile, agent, mode)
        const plan = yield* replan
        yield* warnSkipped(plan.skipped)
        const contributor = yield* LaunchContributor
        const contribution = yield* contributor.contribute(plan, path.join(plan.viewRoot, plan.id))
        return yield* launchProfile(plan, replan, forwarded, contribution)
      }).pipe(renderFailures("human"))
      yield* exitWith(outcome)
    })
).pipe(
  Command.withDescription("Apply the profile and run the native harness with curated resources; native stdio and exit status pass through"),
  Command.provide(ViewHost.layer)
)
