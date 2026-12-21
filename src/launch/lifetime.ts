/**
 * Native child lifetime for `hprof run`.
 *
 * writer lock → apply (owned view) → register a session lease → release the
 * lock → spawn → wait → release the lease. The lease, not the lock, spans the
 * native lifetime: any number of sessions of one profile run at once, even
 * across profile or hprof changes (each reads only its own immutable
 * generation); remove/rollback/recover refuse (VIEW_IN_USE) while one runs.
 * Launch waits a few seconds for the lock when another launch holds it.
 *
 * - The child gets literal argv, the profile cwd, an explicit environment
 *   (extendEnv false), inherited stdio, no shell, and stays in our process
 *   group (detached false) so terminal job control reaches it.
 * - While it runs, SIGINT/SIGTERM/SIGHUP received by hprof are forwarded to
 *   the child exactly once each, and the CLI's own signal→interrupt handlers
 *   are suspended (restored exactly once afterwards): the child decides how to
 *   exit and its status is returned verbatim.
 * - Effect interruption of the run (not an OS signal) closes the scope: the
 *   child gets SIGTERM, then SIGKILL after `forceKillAfter`, and the lock is
 *   released once — only if it still carries our token.
 *
 * Adapter-only branch (T3 Code, decision D04): `observeCallerGroupSignals`
 * and `spawnCallerGroupChild`. There the CALLER owns the POSIX process group:
 * T3 signals the whole group (facade-exec'd hprof and its SDK host alike) and
 * KILLs it about one second later. hprof therefore never forwards a signal
 * (the host already received it), never kills anything, and never detaches a
 * child: it observes TERM/HUP/INT, waits for and reaps the host, then runs its
 * cleanup exactly once and reports the host's native status. The outer KILL
 * can cut that cleanup short; nothing here claims graceful completion beyond
 * that, and leftover state must be safe for later dead-owner recovery. A signal
 * sent to the hprof pid alone (not the group) is not a supported route: hprof
 * keeps waiting for its host. Ordinary `hprof run` behaviour above is unchanged.
 */
import { Console, Effect, Scope } from "effect"
import { spawn } from "node:child_process"
import * as path from "node:path"
import * as FileSystem from "effect/FileSystem"
import { isPlatformError, type PlatformError } from "effect/PlatformError"
import { ChildProcess, type ChildProcessSpawner } from "effect/process"
import type { Plan } from "../domain/plan.ts"
import { digest } from "../domain/paths.ts"
import type { ViewHost } from "../views/host.ts"
import { withLease } from "../views/lock.ts"
import { safeDirectory } from "../views/metadata.ts"
import { applyView, recoverView, type ViewPlan, viewLocation } from "../views/transactions.ts"
import { LaunchError, launchError } from "./errors.ts"
import { checkExecutable, childEnvironment, defaultContribution, type LaunchContribution, type LaunchPlan, nativeInvocation, type NativeInvocation } from "./invocation.ts"
import { checkForwarded, type ForwardedCheck } from "./native-args/check.ts"

export const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
type ForwardedSignal = typeof FORWARDED_SIGNALS[number]

export interface NativeOutcome {
  /** Exit code, or null when the child died from a signal. */
  readonly code: number | null
  readonly signal: string | null
}

/** How long an interrupted run waits after SIGTERM before SIGKILL. */
export const FORCE_KILL_AFTER = "5 seconds"

/**
 * Scoped: route hprof's SIGINT/SIGTERM/SIGHUP to `pid` (once per received
 * signal), suspending existing listeners; on release remove ours and restore
 * theirs, exactly once.
 */
export const forwardSignals = (pid: number): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = new Map<ForwardedSignal, Array<(...args: Array<any>) => void>>()
      const ours = new Map<ForwardedSignal, () => void>()
      for (const signal of FORWARDED_SIGNALS) {
        saved.set(signal, process.listeners(signal) as Array<(...args: Array<any>) => void>)
        process.removeAllListeners(signal)
        const forward = () => {
          try {
            process.kill(pid, signal)
          } catch {
            // the child already exited; nothing to forward to
          }
        }
        ours.set(signal, forward)
        process.on(signal, forward)
      }
      return { saved, ours }
    }),
    ({ ours, saved }) =>
      Effect.sync(() => {
        for (const signal of FORWARDED_SIGNALS) {
          process.removeListener(signal, ours.get(signal)!)
          for (const listener of saved.get(signal)!) process.on(signal, listener)
        }
      })
  )

const SIGNAL_IN_CAUSE = /'(SIG[A-Z0-9]+)'/
/** The platform reports a signal death as an exitCode failure whose cause names the signal. */
const signalOf = (error: PlatformError): string | null => {
  if (error.reason._tag === "BadArgument" || error.reason.method !== "exitCode") return null
  const cause = error.reason.cause
  const match = cause instanceof Error ? SIGNAL_IN_CAUSE.exec(cause.message) : null
  return match ? match[1]! : null
}

/** Launch report line for forwarded options that extended the profile (option names and rules only, never values). */
export const extensionNotice = (invocation: NativeInvocation): string | null => {
  if (invocation.extensions.length === 0) return null
  const seen = new Map<string, string>()
  for (const use of invocation.extensions) if (!seen.has(use.option)) seen.set(use.option, use.reason)
  return `hprof: profile extended at launch: ${[...seen].map(([option, reason]) => `${option} (${reason})`).join("; ")}`
}

/** The launch line for forwarded options the harness's inventory doesn't list, or null when none. */
export const unlistedNotice = (agent: string, invocation: NativeInvocation): string | null => {
  if (invocation.unlisted.length === 0) return null
  const names = [...new Set(invocation.unlisted)]
  return `hprof: not in hprof's ${agent} option list, forwarded unchecked: ${names.join(", ")} (run \`bun run check:native-args\` to classify them)`
}

/** Spawn and await one native child within the current scope. Never renders the command line. */
export const runChild = (invocation: NativeInvocation, env: Record<string, string>) =>
  Effect.scoped(Effect.gen(function*() {
    const handle = yield* ChildProcess.make(invocation.executable, [...invocation.args], {
      cwd: invocation.cwd,
      env,
      extendEnv: false,
      shell: false,
      detached: false,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      killSignal: "SIGTERM",
      forceKillAfter: FORCE_KILL_AFTER
    }).pipe(
      // Platform spawn errors embed the full command line; report only the reason.
      Effect.mapError((error) => launchError("LAUNCH_SPAWN_FAILED", `native launch failed: ${error.reason._tag}`))
    )
    yield* forwardSignals(handle.pid)
    return yield* handle.exitCode.pipe(
      Effect.map((code): NativeOutcome => ({ code, signal: null })),
      Effect.catch((error) => {
        const signal = signalOf(error)
        return signal
          ? Effect.succeed<NativeOutcome>({ code: null, signal })
          : Effect.fail(launchError("LAUNCH_SPAWN_FAILED", `native launch failed: ${error.reason._tag}`))
      })
    )
  }))

export type RunPlan = ViewPlan & LaunchPlan & { readonly nativeContext?: Plan["nativeContext"] }

const OMP_SESSION_MINIMUM = "19.4.2"

/** Canonical paths preserve the identity of case-sensitive Windows directories. */
export const ompSessionDirectory = (privateRoot: string, canonicalCwd: string): string =>
  path.join(privateRoot, "omp-sessions", digest(canonicalCwd))

/** Keep OMP's native lookup local to the exact working directory qualified by hprof. */
const ompSessionScope = Effect.fnUntraced(function*(plan: RunPlan, checked: ForwardedCheck) {
  if (plan.agent !== "omp") return null
  const sessions = checked.merges.filter((option) => option.option === "--session-id")
  if (sessions.length === 0) return null
  if (sessions.length > 1) return yield* launchError("LAUNCH_ARGS_INVALID", "omp option --session-id may be supplied only once")
  const context = plan.nativeContext
  const version = context && "harness" in context && context.harness === "omp" ? context.version.value : null
  if (version === null || !Bun.semver.satisfies(version, `>=${OMP_SESSION_MINIMUM}`)) {
    return yield* launchError("LAUNCH_FLAG_REFUSED", `omp --session-id requires OMP ${OMP_SESSION_MINIMUM} or later; selected version: ${version ?? "unknown"}`)
  }
  const fs = yield* FileSystem.FileSystem
  const cwd = yield* fs.realPath(plan.cwd).pipe(Effect.mapError(() => launchError("LAUNCH_NOT_READY", "cannot resolve the OMP session working directory")))
  return { cwd, directory: ompSessionDirectory(plan.privateRoot, cwd) }
})

const contributionReadiness = (contribution: LaunchContribution): LaunchError | undefined => {
  if (contribution.readiness.ok) return undefined
  const code = contribution.readiness.code
  return new LaunchError({
    code: code !== undefined && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "LAUNCH_NOT_READY",
    message: contribution.readiness.message ?? "native context not ready"
  })
}

/**
 * Apply the plan's owned view and run the native child under a session lease.
 * Readiness, forwarded arguments and the executable are checked before any
 * mutation.
 */
export const launchProfile = <E, R>(
  plan: RunPlan,
  replan: Effect.Effect<{ readonly id: string }, E, R>,
  forwarded: ReadonlyArray<string>,
  contribution: LaunchContribution = defaultContribution,
  source: Readonly<Record<string, string | undefined>> = process.env
) =>
  Effect.gen(function*() {
    const notReady = contributionReadiness(contribution)
    if (notReady) return yield* notReady
    const checked = yield* Effect.fromResult(checkForwarded(plan.agent, forwarded))
    yield* Effect.fromResult(checkExecutable(contribution.replaceBaseArgs?.executable ?? plan.executable, process.platform))
    const session = yield* ompSessionScope(plan, checked)
    const invocationPlan = session === null ? plan : { ...plan, cwd: session.cwd }
    const base = contribution.replaceBaseArgs
    const routeIndex = plan.prefixArgs.length
    // The composed OMP args start with the target's JS entrypoint, if any.
    // Use the native launch route so a later prompt cannot hoist a subcommand
    // that would discard the scoped arguments.
    const namedRoute = session !== null && base && base.args[routeIndex] !== "launch"
      ? { replaceBaseArgs: { ...base, args: [...base.args.slice(0, routeIndex), "launch", ...base.args.slice(routeIndex)] } }
      : {}
    const native = session === null ? contribution : {
      ...contribution, ...namedRoute,
      args: [...contribution.args, "--cwd", session.cwd, "--session-dir", session.directory]
    }
    const root = viewLocation(plan)
    // Preflight the merged argv (e.g. a combined prompt over the argument limit) before any mutation.
    yield* Effect.fromResult(nativeInvocation(invocationPlan, path.join(root, "generations", plan.id), forwarded, process.platform, native))
    // One lock hold: apply (adding a generation and repointing if this plan is new, even beside running
    // sessions), then register this session's lease. The child only ever reads its own generation.
    const admit = Effect.gen(function*() {
      const applied = yield* applyView({ ...plan, generated: [...(plan.generated ?? []), ...contribution.generated] }, replan, {
        join: true,
        held: true,
        ...(session === null ? {} : { prepareNativeState: safeDirectory(session.directory) })
      })
      return yield* Effect.fromResult(nativeInvocation(invocationPlan, applied.generation, forwarded, process.platform, native))
    })
    return yield* withLease(root, admit, (invocation) => Effect.gen(function*() {
      for (const line of contribution.notices ?? []) yield* Console.error(line)
      const unlisted = unlistedNotice(plan.agent, invocation)
      if (unlisted !== null) yield* Console.error(unlisted)
      const notice = extensionNotice(invocation)
      if (notice !== null) yield* Console.error(notice)
      return yield* runChild(invocation, childEnvironment(plan, source, contribution))
      // A crashed hprof's stale lock or interrupted step is repaired by the supported recovery
      // (dead same-host owners only), not reported as "run recover".
    }), recoverView(plan)).pipe(
      Effect.mapError((error) => isPlatformError(error) ? launchError("LAUNCH_SPAWN_FAILED", `native launch failed: ${error.reason._tag}`) : error)
    )
  })

export type LaunchRequirements = FileSystem.FileSystem | ViewHost | ChildProcessSpawner.ChildProcessSpawner

/** What the caller-group observer saw while it was active (in arrival order, deduplicated). */
export interface CallerGroupSignals {
  readonly observed: () => ReadonlyArray<ForwardedSignal>
}

/**
 * Adapter-only, scoped: suspend existing SIGINT/SIGTERM/SIGHUP listeners
 * (including the CLI runtime's signal→interrupt handlers) and replace them by
 * observers that record and do nothing else — no forwarding, no kill. On
 * release, remove ours and restore theirs, exactly once.
 */
export const observeCallerGroupSignals: Effect.Effect<CallerGroupSignals, never, Scope.Scope> = Effect.map(
  Effect.acquireRelease(
    Effect.sync(() => {
      const observed: Array<ForwardedSignal> = []
      const saved = new Map<ForwardedSignal, Array<(...args: Array<any>) => void>>()
      const ours = new Map<ForwardedSignal, () => void>()
      for (const signal of FORWARDED_SIGNALS) {
        saved.set(signal, process.listeners(signal) as Array<(...args: Array<any>) => void>)
        process.removeAllListeners(signal)
        const observe = () => {
          if (!observed.includes(signal)) observed.push(signal)
        }
        ours.set(signal, observe)
        process.on(signal, observe)
      }
      return { observed, saved, ours }
    }),
    ({ ours, saved }) =>
      Effect.sync(() => {
        for (const signal of FORWARDED_SIGNALS) {
          process.removeListener(signal, ours.get(signal)!)
          for (const listener of saved.get(signal)!) process.on(signal, listener)
        }
      })
  ),
  ({ observed }): CallerGroupSignals => ({ observed: () => [...observed] })
)

/**
 * Adapter-only: spawn `executable args` in the caller's process group with
 * inherited stdio and an explicit environment, and wait — uninterruptibly —
 * until it has exited and been reaped. Resolves with its native status. The
 * child is never signalled from here. `onSpawn` runs synchronously with the
 * child's pid right after spawn (its errors are ignored).
 */
export const spawnCallerGroupChild = (
  executable: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd: string; readonly env: Record<string, string>; readonly onSpawn?: (pid: number) => void }
): Effect.Effect<NativeOutcome, LaunchError> =>
  Effect.uninterruptible(Effect.callback<NativeOutcome, LaunchError>((resume) => {
    let settled = false
    const settle = (effect: Effect.Effect<NativeOutcome, LaunchError>) => {
      if (settled) return
      settled = true
      resume(effect)
    }
    const child = spawn(executable, [...args], { cwd: options.cwd, env: options.env, stdio: "inherit", shell: false, detached: false })
    // `exit` is emitted once Node has reaped the child (waitpid).
    child.once("exit", (code, signal) => settle(Effect.succeed({ code, signal })))
    child.once("error", () => {
      if (child.pid === undefined) settle(Effect.fail(launchError("LAUNCH_SPAWN_FAILED", "native launch failed: the executable could not be started")))
    })
    if (child.pid !== undefined && options.onSpawn) {
      try {
        options.onSpawn(child.pid)
      } catch {
        // Recording is best effort; unrecorded state is retained, never reclaimed.
      }
    }
  }))
