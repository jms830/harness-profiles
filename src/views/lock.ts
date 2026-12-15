/**
 * Writer exclusion for one owned view directory (v0.1 protocol, unchanged).
 *
 * - Primary lock `.lock`: exclusive create of {pid, host, token}; a scoped
 *   resource whose release runs exactly once and unlinks the file only while
 *   it still carries our token.
 * - Recovery takeover (B1): a dead same-host owner's lock may be removed only
 *   while holding the `.lock.takeover` gate, and only if the lock text is still
 *   byte-identical to the record read before the gate. The primary lock is then
 *   acquired by ordinary exclusive create (an ordinary writer may win; we fail
 *   closed) before the gate is released. A leftover gate fails closed.
 *
 * Session leases: the primary lock is a short mutation gate, not a session
 * lock, so several native sessions of one profile can run at once. A launch
 * takes the lock only long enough to confirm its selection and register a
 * lease `leases/<token>.json` {pid, host, token}, then runs without the lock
 * and unlinks its lease (only while it still carries our token) on exit.
 * Everything that changes the view (apply, remove, rollback, recover) runs
 * under the lock and refuses while any lease may be live, so a running session
 * never has its view changed underneath it (VIEW_IN_USE). A lease whose same-host owner is
 * dead is pruned (the criterion recovery uses for a dead lock owner); an
 * unreadable, foreign-host or unknown-liveness lease fails closed.
 *
 * Interruption: acquisition and release are uninterruptible (acquireRelease);
 * the takeover check→unlink→acquire group is uninterruptible. Nothing here
 * waits, so there is no long interruptible section.
 */
import { Effect, FileSystem, Option, Ref, Schema, type Scope } from "effect"
import type { PlatformError } from "effect/PlatformError"
import * as path from "node:path"
import { type ViewError, viewError } from "./errors.ts"
import { ViewHost } from "./host.ts"
import { exists, files, isSafeName, LockRecord, lstat, readJson, readMetadataText, safeDirectory, unlink, writeNew } from "./metadata.ts"

type Requirements = FileSystem.FileSystem | ViewHost

const LOCKED = "view locked; use recover only after the owning process exits"
const leased = (leases: string) =>
  `view in use by a running session; stop it before changing the view (a lease left by a dead process on this host is cleared automatically; inspect ${leases} for any other)`
const GATE_HELD = "recovery takeover gate held; an interrupted gate requires operator inspection with all writers stopped"

/** Exclusive create of a {pid, host, token} record; `onExists` maps the AlreadyExists failure. */
const createRecord = (file: string, onExists: ViewError) =>
  Effect.gen(function*() {
    const host = yield* ViewHost
    const token = yield* host.newToken
    yield* writeNew(file, { pid: host.identity.pid, host: host.identity.host, token }).pipe(
      Effect.catchIf((error) => error.reason._tag === "AlreadyExists", () => Effect.fail(onExists))
    )
    return token
  })

/** Unlink `file` only if it still carries `token`; best effort (a leftover lock fails closed later). */
const releaseIfOurs = (file: string, token: string) =>
  Effect.gen(function*() {
    if (!(yield* exists(file))) return
    const record = yield* readJson(file)
    if ((record as { token?: unknown } | null)?.token === token) yield* unlink(file)
  }).pipe(Effect.ignore)

/** Scoped primary lock for `root`. */
export const acquireLock = (root: string): Effect.Effect<string, ViewError | PlatformError, Requirements | Scope.Scope> => {
  const { lock } = files(root)
  return Effect.acquireRelease(createRecord(lock, viewError("VIEW_LOCKED", LOCKED)), (token) => releaseIfOurs(lock, token))
}

/** Scoped takeover gate with an idempotent early release. */
const acquireGate = (root: string) => {
  const { gate } = files(root)
  return Effect.gen(function*() {
    const held = yield* Ref.make(false)
    const token = yield* Effect.acquireRelease(
      Effect.tap(createRecord(gate, viewError("VIEW_TAKEOVER_GATE_HELD", GATE_HELD)), () => Ref.set(held, true)),
      (token) => Effect.flatMap(Ref.getAndSet(held, false), (was) => was ? releaseIfOurs(gate, token) : Effect.void)
    )
    return { release: Effect.flatMap(Ref.getAndSet(held, false), (was) => was ? releaseIfOurs(gate, token) : Effect.void) }
  })
}

/** Run `body` holding the primary lock of `root` (parents checked/created first). */
export const withLock = <A, E, R>(root: string, body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.gen(function*() {
    yield* safeDirectory(root)
    yield* acquireLock(root)
    return yield* body
  }))

const decodeLock = Schema.decodeUnknownOption(LockRecord)

const leaseFile = (root: string, token: string) => path.join(files(root).leases, `${token}.json`)

/** Register this process's lease. Call only while holding the primary lock. */
const registerLease = (root: string) =>
  Effect.gen(function*() {
    const host = yield* ViewHost
    const token = yield* host.newToken
    if (!isSafeName(token)) return yield* viewError("VIEW_UNSAFE_PATH", "unsafe lease token")
    yield* safeDirectory(files(root).leases)
    yield* writeNew(leaseFile(root, token), { pid: host.identity.pid, host: host.identity.host, token })
    return token
  })

/**
 * How many leases may still belong to a running session. Prunes the lease of a
 * dead same-host owner; counts anything unreadable, foreign or of unknown
 * liveness. Call only while holding the primary lock.
 */
export const liveLeases = (root: string): Effect.Effect<number, ViewError | PlatformError, Requirements> =>
  Effect.gen(function*() {
    const { leases } = files(root)
    const info = yield* lstat(leases)
    if (Option.isNone(info)) return 0
    if (info.value.type !== "Directory") return yield* viewError("VIEW_UNSAFE_PATH", `unsafe directory/symlink parent: ${leases}`)
    const fs = yield* FileSystem.FileSystem
    const host = yield* ViewHost
    let live = 0
    for (const name of yield* fs.readDirectory(leases)) {
      // Leases are named `<token>.json` and tokens never start with a dot: skip OS metadata such as .DS_Store.
      if (name.startsWith(".")) continue
      const file = path.join(leases, name)
      // A session releases its lease without the lock: one that vanished since the listing is not live.
      if (Option.isNone(yield* lstat(file))) continue
      const parsed = name.endsWith(".json") ? yield* Effect.option(readJson(file)) : Option.none()
      const record = Option.flatMap(parsed, decodeLock)
      if (Option.isSome(record) && record.value.host === host.identity.host && Number.isSafeInteger(record.value.pid) && record.value.pid > 0) {
        if ((yield* host.processState(record.value.pid)) === "dead") {
          yield* unlink(file)
          continue
        }
      }
      live++
    }
    return live
  })

/** Fail with VIEW_IN_USE while any session may be running. Call only while holding the primary lock. */
export const refuseLiveLeases = (root: string, message?: string) =>
  Effect.flatMap(liveLeases(root), (live) => live > 0 ? Effect.fail(viewError("VIEW_IN_USE", message ?? leased(files(root).leases))) : Effect.void)

/** Bounded wait (about thirty seconds) for a primary lock held by another live process; a dead owner's lock is repaired. */
const GATE_RETRIES = 600
const GATE_POLL = "50 millis"

/**
 * Admit a session: under the primary lock run `admit` (checks that must hold
 * when the session starts) and register a lease, then release the lock and run
 * `body` with the lease held. The lease is released exactly once on success,
 * failure or interruption. Concurrent sessions of one view each hold their own
 * lease; view mutators refuse while any exists.
 */
export const withLease = <C, A, E1, E2, R1, R2, R3 = never>(
  root: string,
  admit: Effect.Effect<C, E1, R1>,
  body: (admitted: C) => Effect.Effect<A, E2, R2>,
  /** Optional repair for what a crashed process left (a dead owner's lock, an interrupted step); errors are ignored. */
  heal?: Effect.Effect<unknown, unknown, R3>
) => {
  type Admitted = { readonly admitted: C; readonly token: string }
  const once = withLock(root, Effect.gen(function*() {
    const admitted = yield* admit
    const token = yield* registerLease(root)
    return { admitted, token }
  }))
  const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code
  // Wait for a lock held by a live process (bounded); repair a dead owner's lock or an interrupted step.
  const attempt = (left: number, heals: number): Effect.Effect<Admitted, E1 | ViewError | PlatformError, R1 | R3 | Requirements> =>
    Effect.catchIf(once, (error) => left > 0 && (codeOf(error) === "VIEW_LOCKED" || (heal !== undefined && heals > 0 && codeOf(error) === "VIEW_INTERRUPTED")), (error) =>
      Effect.gen(function*() {
        const repair = heal !== undefined && heals > 0 && (codeOf(error) === "VIEW_INTERRUPTED" || (yield* lockOwnerDead(root)))
        if (repair) yield* Effect.ignore(heal!)
        else yield* Effect.sleep(GATE_POLL)
        return yield* attempt(left - 1, repair ? heals - 1 : heals)
      }))
  return Effect.acquireUseRelease(
    attempt(GATE_RETRIES, HEAL_ATTEMPTS),
    ({ admitted }) => body(admitted),
    ({ token }) => releaseIfOurs(leaseFile(root, token), token)
  )
}

/** Repairs a launch may attempt before reporting the failure. */
const HEAL_ATTEMPTS = 3

/** True only when the primary lock's record names a dead process on this host. */
export const lockOwnerDead = (root: string): Effect.Effect<boolean, never, Requirements> =>
  Effect.gen(function*() {
    const text = yield* Effect.option(readMetadataText(files(root).lock))
    if (Option.isNone(text)) return false
    const parsed = yield* Effect.option(Effect.try(() => JSON.parse(text.value) as unknown))
    const record = Option.flatMap(parsed, decodeLock)
    const host = yield* ViewHost
    if (Option.isNone(record) || record.value.host !== host.identity.host || !Number.isSafeInteger(record.value.pid) || record.value.pid < 1) return false
    return (yield* host.processState(record.value.pid)) === "dead"
  }).pipe(Effect.orElseSucceed(() => false))

/** As {@link withLock}, but first take over a lock left by a dead same-host process. */
export const withRecoveryLock = <A, E, R>(root: string, body: Effect.Effect<A, E, R>) =>
  Effect.scoped(Effect.gen(function*() {
    const { lock } = files(root)
    yield* safeDirectory(root)
    if (!(yield* exists(lock))) {
      yield* acquireLock(root)
      return yield* body
    }
    const observed = yield* readMetadataText(lock)
    const gate = yield* acquireGate(root)
    yield* Effect.uninterruptible(Effect.gen(function*() {
      // All hprof takeovers serialize on the gate. Never unlink a record read
      // before the gate unless it is still exactly the same dead-owner record.
      if (!(yield* exists(lock)) || (yield* readMetadataText(lock)) !== observed) {
        return yield* viewError("VIEW_LOCK_CHANGED", "lock changed during recovery; retry from current state")
      }
      const host = yield* ViewHost
      const parsed = yield* Effect.option(Effect.try(() => JSON.parse(observed) as unknown))
      const record = parsed._tag === "Some" ? decodeLock(parsed.value) : parsed
      if (record._tag === "None" || record.value.host !== host.identity.host || !Number.isSafeInteger(record.value.pid) || record.value.pid < 1) {
        return yield* viewError("VIEW_LOCK_OWNER_UNKNOWN", "lock owner unknown; do not remove")
      }
      const state = yield* host.processState(record.value.pid)
      if (state === "alive") return yield* viewError("VIEW_LOCK_OWNER_ALIVE", "lock owner still alive")
      if (state === "unknown") return yield* viewError("VIEW_LOCK_OWNER_UNKNOWN", "lock owner liveness unknown; do not remove")
      yield* unlink(lock)
      // Ordinary writers can win this create; then fail closed without deleting their lock.
      yield* acquireLock(root)
      yield* gate.release
    }))
    return yield* body
  }))
