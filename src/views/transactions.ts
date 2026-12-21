/**
 * Owned-view transactions: apply / remove / recover / rollback. Port of v0.1
 * src/views.js over the FileSystem service with the identical on-disk
 * protocol (see metadata.ts). Effect is not a filesystem transaction: the
 * journal + `receipt.json.next` staging is what makes interrupted work
 * recoverable.
 *
 * Interruption policy: each journaled step group (journal write → mutations →
 * receipt rename → journal unlink) runs uninterruptibly, so an interrupt is
 * honoured only between groups; a crash or failure inside a group leaves the
 * journal for `recover`. Pre-checks before a group stay interruptible.
 */
import { Effect, FileSystem, Option } from "effect"
import { isPlatformError, type PlatformError } from "effect/PlatformError"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { digest, inside, isIdentifier } from "../domain/paths.ts"
import { PI_HOST_FILE, PI_RUNTIME_SETTINGS_DIRECTORY } from "../native/pi/context-host.ts"
import { type ViewError, viewError } from "./errors.ts"
import { ViewHost } from "./host.ts"
import { liveLeases, refuseLiveLeases, withLock, withRecoveryLock } from "./lock.ts"
import {
  atomicJson,
  emptyReceipt,
  type Entry,
  exists,
  fileAccess,
  files,
  type Generation,
  isOwnedNative,
  isSafeName,
  Journal,
  jsonText,
  lstat,
  NESTED_GENERATED,
  readJson,
  readMetadata,
  readMetadataText,
  Receipt,
  safeDirectory,
  unlink,
  writeNew
} from "./metadata.ts"

/** Identifies one owned view (owner.json) and its private native root. */
export interface ViewTarget {
  readonly manifest: string
  readonly profile: string
  readonly agent: string
  readonly privateRoot: string
}

/** An additional generated file in the generation directory (e.g. an MCP module). */
export interface GeneratedFile {
  /** Single file name (not `settings.json`/`skills`, no leading dot), or one of NESTED_GENERATED. */
  readonly relative: string
  readonly content: string
}

/**
 * An owned per-file reference in the private native root (e.g. Codex `auth.json` → base
 * auth.json). Owned by reference (readlink), never by content; removal unlinks only the link;
 * anything else at that path is drift and is refused, never repaired.
 */
export interface NativeLink {
  readonly relative: string
  readonly target: string
}

/** What apply needs from a plan; `planProfile` results satisfy it. */
export interface ViewPlan extends ViewTarget {
  readonly id: string
  readonly mode: string
  readonly capability: { readonly launch: boolean }
  readonly selected: ReadonlyArray<{ readonly id: string; readonly path: string }>
  readonly settings: unknown
  readonly generated?: ReadonlyArray<GeneratedFile>
  readonly nativeLinks?: ReadonlyArray<NativeLink>
}

export interface ApplyResult {
  readonly planId: string
  readonly generation: string
  readonly unchanged: boolean
}
export interface RemoveResult {
  readonly removed: true
  readonly nativeState: "preserved"
}
export interface RecoverResult {
  readonly recovered: boolean
  readonly committed?: boolean
}
export interface RollbackResult {
  readonly current: string
  readonly restored: string
}

type Requirements = FileSystem.FileSystem | ViewHost

export const viewLocation = (target: Pick<ViewTarget, "privateRoot">): string => path.dirname(target.privateRoot)
const generationDir = (root: string, id: string) => path.join(root, "generations", id)
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sameEntries = (a: Readonly<Record<string, Entry>>, b: Readonly<Record<string, Entry>>) => {
  const keys = Object.keys(a).sort()
  return same(keys, Object.keys(b).sort()) && keys.every((key) => same(a[key], b[key]))
}
const encode = (text: string) => new TextEncoder().encode(text)

const writeFileNew = (file: string, text: string) =>
  FileSystem.FileSystem.use((fs) => fs.writeFile(file, encode(text), { flag: "wx", mode: 0o600 }))
const makeDirectory = (dir: string) => FileSystem.FileSystem.use((fs) => fs.makeDirectory(dir))
const readDirectory = (dir: string) => FileSystem.FileSystem.use((fs) => fs.readDirectory(dir))
/** A file symlink (never a copy); the target may be outside the state root (an owned reference). */
const symlink = (target: string, link: string) => FileSystem.FileSystem.use((fs) => fs.symlink(target, link))
const removeEmptyDirectory = (dir: string) => ViewHost.use((host) => host.removeEmptyDirectory(dir))

export { NESTED_GENERATED }
/** Directories that only exist to hold NESTED_GENERATED files. */
const nestedDirectories = (relatives: ReadonlyArray<string>): ReadonlyArray<string> =>
  [...new Set(relatives.filter((r) => NESTED_GENERATED.includes(r)).map((r) => r.split("/")[0]!))]
/** Pure: generated files are single safe names (or allowlisted nested paths) that cannot shadow owned entries. */
export const validGeneratedFiles = (generated: ReadonlyArray<GeneratedFile>): boolean => {
  const names = generated.map((file) => file.relative)
  return names.every((name) => (isSafeName(name) || NESTED_GENERATED.includes(name)) && name !== "settings.json" && name !== "skills") &&
    new Set(names).size === names.length
}
/** Pure: native links are owned link names (OWNED_NATIVE) with absolute targets. */
export const validNativeLinks = (links: ReadonlyArray<NativeLink>): boolean => {
  const names = links.map((link) => link.relative)
  return links.every((link) => isOwnedNative(link.relative, "link") && path.isAbsolute(link.target)) &&
    new Set(names).size === names.length
}

const entryMatches = Effect.fnUntraced(function*(file: string, entry: Entry) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* lstat(file)
  if (Option.isNone(info)) return false
  if (entry.kind === "link") {
    if (info.value.type !== "SymbolicLink") return false
    const actual = path.resolve(path.dirname(file), yield* fs.readLink(file))
    const normalize = (value: string) => process.platform === "win32" ? path.toNamespacedPath(value) : value
    return normalize(actual) === normalize(entry.target)
  }
  return info.value.type === "File" && digest(new TextDecoder("utf-8", { ignoreBOM: true }).decode(yield* fs.readFile(file))) === entry.hash
})

const verifyEntries = Effect.fnUntraced(function*(root: string, entries: Readonly<Record<string, Entry>>, missing = false) {
  for (const [relative, entry] of Object.entries(entries)) {
    if (!inside(root, path.resolve(root, relative)) || relative.split(/[\\/]/).includes("..")) {
      return yield* viewError("VIEW_UNSAFE_PATH", "unsafe ownership receipt")
    }
    const file = path.join(root, relative)
    if (missing && !(yield* exists(file))) continue
    if (!(yield* entryMatches(file, entry))) return yield* viewError("VIEW_DRIFT", `owned entry drift: ${relative}`)
  }
})

const verifyGeneration = Effect.fnUntraced(function*(root: string, generation: Generation, missing = false) {
  const dir = generationDir(root, generation.id)
  const info = yield* lstat(dir)
  if (Option.isNone(info) && missing) return
  if (Option.isNone(info) || info.value.type !== "Directory") return yield* viewError("VIEW_DRIFT", "generation is not owned directory")
  const skillsDir = path.join(dir, "skills")
  const skills = yield* lstat(skillsDir)
  if (Option.isSome(skills) && skills.value.type !== "Directory") return yield* viewError("VIEW_DRIFT", "skills directory drift")
  yield* verifyEntries(dir, generation.entries, missing)
  const nested = nestedDirectories(Object.keys(generation.entries))
  const allowed = new Set([...Object.keys(generation.entries), "skills", ...nested])
  for (const entry of yield* readDirectory(dir)) {
    if (!allowed.has(entry)) return yield* viewError("VIEW_DRIFT", `unowned generation entry: ${entry}`)
  }
  for (const sub of nested) {
    const info = yield* lstat(path.join(dir, sub))
    if (Option.isNone(info)) continue
    if (info.value.type !== "Directory") return yield* viewError("VIEW_DRIFT", `generation directory drift: ${sub}`)
    for (const name of yield* readDirectory(path.join(dir, sub))) {
      if (!allowed.has(`${sub}/${name}`)) return yield* viewError("VIEW_DRIFT", `unowned generation entry: ${sub}/${name}`)
    }
  }
  const recheck = yield* lstat(skillsDir)
  if (Option.isSome(recheck)) {
    if (recheck.value.type !== "Directory") return yield* viewError("VIEW_DRIFT", "skills directory drift")
    for (const name of yield* readDirectory(skillsDir)) {
      if (!allowed.has(`skills/${name}`)) return yield* viewError("VIEW_DRIFT", `unowned skill entry: ${name}`)
    }
  }
})

/**
 * Delete one owned entry only if, right now, it is still exactly what the
 * receipt records. An entry that was missing at verification and reappears
 * before deletion (e.g. written by a native process) is not hprof's: refuse.
 */
const unlinkOwned = Effect.fnUntraced(function*(root: string, relative: string, entry: Entry) {
  const file = path.join(root, relative)
  if (!(yield* exists(file))) return
  if (!(yield* entryMatches(file, entry))) return yield* viewError("VIEW_DRIFT", `owned entry drift: ${relative}`)
  yield* unlink(file)
})

const removeGeneration = Effect.fnUntraced(function*(root: string, generation: Generation, partial = false) {
  yield* verifyGeneration(root, generation, partial)
  const dir = generationDir(root, generation.id)
  if (!(yield* exists(dir))) return
  for (const [relative, entry] of Object.entries(generation.entries)) yield* unlinkOwned(dir, relative, entry)
  for (const sub of nestedDirectories(Object.keys(generation.entries))) {
    if (yield* exists(path.join(dir, sub))) yield* removeEmptyDirectory(path.join(dir, sub))
  }
  if (yield* exists(path.join(dir, "skills"))) yield* removeEmptyDirectory(path.join(dir, "skills"))
  yield* removeEmptyDirectory(dir)
})

const ownerRecord = (target: ViewTarget) => ({ version: 1, manifest: target.manifest, profile: target.profile, agent: target.agent })

/** Claim (if empty) or verify ownership of the view root; return the current receipt. */
const state = Effect.fnUntraced(function*(target: ViewTarget) {
  const root = viewLocation(target)
  const f = files(root)
  if (!(yield* exists(f.owner))) {
    // hprof's own coordination files (lock, takeover gate, session leases) are not foreign content.
    const entries = (yield* readDirectory(root)).filter((entry) => ![".lock", ".lock.takeover", "leases"].includes(entry))
    if (entries.length) return yield* viewError("VIEW_UNOWNED", "unowned target directory; choose an empty state root")
    yield* writeNew(f.owner, ownerRecord(target))
  }
  if (!same(yield* readJson(f.owner), ownerRecord(target))) {
    return yield* viewError("VIEW_UNOWNED", "target owned by another manifest/profile/agent")
  }
  return (yield* exists(f.receipt)) ? yield* readMetadata(Receipt, f.receipt) : emptyReceipt
})

/**
 * Older SDK hosts let Pi append its changelog marker to the owned file. Preserve those exact
 * bytes in native runtime state BEFORE restoring the verified immutable baseline. No receipt
 * is rewritten. Retrying after either write is safe; unknown edits and conflicting state refuse.
 */
const migratePiChangelog = Effect.fnUntraced(function*(plan: ViewPlan, receipt: Receipt) {
  if (plan.agent !== "pi" || !plan.generated?.some((file) => file.relative === PI_HOST_FILE)) return
  const fs = yield* FileSystem.FileSystem
  const owned = receipt.nativeEntries["settings.json"]
  if (!owned || owned.kind !== "file") return
  yield* safeDirectory(plan.privateRoot)
  yield* safeDirectory(files(viewLocation(plan)).generations)
  const nativeFile = path.join(plan.privateRoot, "settings.json")
  if (yield* entryMatches(nativeFile, owned)) return
  const info = yield* lstat(nativeFile)
  if (Option.isNone(info) || info.value.type !== "File") return
  const generation = receipt.generations.find((g) => g.entries["settings.json"]?.kind === "file" && g.entries["settings.json"].hash === owned.hash)
  if (!generation) return
  for (const g of receipt.generations) yield* verifyGeneration(viewLocation(plan), g)
  const baselineFile = path.join(generationDir(viewLocation(plan), generation.id), "settings.json")
  const baseline = yield* readMetadataText(baselineFile)
  const current = yield* readMetadataText(nativeFile)
  let parsed: unknown
  try { parsed = JSON.parse(current) } catch { return }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return
  const { lastChangelogVersion, ...settings } = parsed as Record<string, unknown>
  if (typeof lastChangelogVersion !== "string" || !/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(lastChangelogVersion)) return
  if (!isDeepStrictEqual(settings, JSON.parse(baseline))) return
  const runtimeDir = path.join(plan.privateRoot, PI_RUNTIME_SETTINGS_DIRECTORY)
  yield* safeDirectory(runtimeDir)
  const runtimeFile = path.join(runtimeDir, "settings.json")
  if (yield* exists(runtimeFile)) {
    if ((yield* readMetadataText(runtimeFile)) !== current) return yield* viewError("VIEW_DRIFT", "conflicting Pi runtime settings; preserving both settings files")
  } else yield* writeFileNew(runtimeFile, current)
  // A crash can leave this recognizably stale private file; it is never reused or blindly deleted.
  const staged = path.join(plan.privateRoot, ".hprof-pi-settings-" + randomUUID() + ".next")
  yield* writeFileNew(staged, baseline)
  if ((yield* readMetadataText(nativeFile)) !== current || !(yield* entryMatches(baselineFile, owned))) {
    return yield* viewError("VIEW_DRIFT", "settings changed during Pi startup migration; preserving saved state")
  }
  yield* fs.rename(staged, nativeFile)
})

/** Re-check parents under the writer lock; verify every owned entry. */
const preflight = Effect.fnUntraced(function*(target: ViewTarget, receipt: Receipt, missing = false) {
  const root = viewLocation(target)
  // Hostile external filesystem races are outside this boundary.
  yield* safeDirectory(target.privateRoot)
  yield* safeDirectory(files(root).generations)
  yield* verifyEntries(target.privateRoot, receipt.nativeEntries, missing)
  for (const generation of receipt.generations) yield* verifyGeneration(root, generation, missing)
})

const refuseInterrupted = Effect.fnUntraced(function*(root: string, message: string) {
  const f = files(root)
  if ((yield* exists(f.journal)) || (yield* exists(f.staged))) return yield* viewError("VIEW_INTERRUPTED", message)
})

/** Pointer-only change (re-select an existing generation or roll back). */
const commitPointer = (root: string, next: Receipt) => {
  const f = files(root)
  return Effect.uninterruptible(Effect.gen(function*() {
    yield* writeNew(f.journal, { kind: "pointer", next })
    yield* atomicJson(f.receipt, next)
    yield* unlink(f.journal)
  }))
}

/** Staging name for a native settings.json replacement (private root; recognizable, never reused blindly). */
const NATIVE_STAGED = ".hprof-settings.json.next"

/**
 * Bring the owned native settings.json to `text` and commit `next`. Idempotent, so the normal
 * path and recovery share it. The live file must be exactly the replaced owned entry or already
 * the new one; a leftover staging file must be the new text. Anything else is drift and is preserved.
 */
const finishNative = Effect.fnUntraced(function*(root: string, privateRoot: string, previous: Entry, next: Receipt, text: string) {
  const fs = yield* FileSystem.FileSystem
  const wanted = next.nativeEntries["settings.json"]!
  const nativeFile = path.join(privateRoot, "settings.json")
  const staged = path.join(privateRoot, NATIVE_STAGED)
  if (yield* exists(staged)) {
    if (!(yield* entryMatches(staged, wanted))) return yield* viewError("VIEW_DRIFT", `unrecognized ${NATIVE_STAGED}; preserved for inspection`)
  }
  if (!(yield* entryMatches(nativeFile, wanted))) {
    if (!(yield* entryMatches(nativeFile, previous))) return yield* viewError("VIEW_DRIFT", "owned entry drift: settings.json")
    if (!(yield* exists(staged))) yield* writeFileNew(staged, text)
    yield* fs.rename(staged, nativeFile)
  } else if (yield* exists(staged)) yield* unlink(staged)
  yield* dropStaged(root, next)
  yield* atomicJson(files(root).receipt, next)
})

/**
 * Replace the owned native settings.json with `settings` (journaled, roll-forward). Callers hold
 * the lock, have verified the view (preflight) and refused live sessions.
 */
const replaceNativeSettings = (root: string, privateRoot: string, receipt: Receipt, settings: string) => {
  const previous = receipt.nativeEntries["settings.json"]!
  const next: Receipt = { ...receipt, nativeEntries: { ...receipt.nativeEntries, "settings.json": { kind: "file", hash: digest(settings) } } }
  return Effect.uninterruptible(Effect.gen(function*() {
    yield* writeNew(files(root).journal, { kind: "native", previous, next, settings })
    yield* finishNative(root, privateRoot, previous, next, settings)
    yield* unlink(files(root).journal)
    return next
  }))
}

/** Platform failures surface as VIEW_FILE_ACCESS; other typed errors pass through. */
const toViewError = <A, E, R>(effect: Effect.Effect<A, E | PlatformError, R>): Effect.Effect<A, Exclude<E, PlatformError> | ViewError, R> =>
  Effect.mapError(effect, (error) => isPlatformError(error) ? fileAccess(error) : error as Exclude<E, PlatformError>)

const STALE = "stale plan; regenerate after manifest/source/path changes"

/**
 * Materialize `plan` as the current generation. `replan` recomputes the plan
 * from current inputs; apply refuses unless its id still matches (checked
 * before and under the lock).
 *
 * `join` (launches): coexist with running sessions. Generations are immutable and
 * never removed while a lease is live, and each session reads only its own
 * generation (its settings, skills and host files), so a launch may add a new
 * generation and repoint the view even while other sessions run. Without
 * `join` (explicit `hprof apply`) a live session refuses with VIEW_IN_USE.
 * `held`: the caller already holds the writer lock (launch admission applies and
 * registers its lease in one hold, so no other launch can repoint in between).
 * `prepareNativeState`: allocate native launch state after validation and before changing the view.
 */
export const applyView = <E, R>(
  plan: ViewPlan,
  replan: Effect.Effect<{ readonly id: string }, E, R>,
  options: {
    readonly join?: boolean
    readonly held?: boolean
    readonly prepareNativeState?: Effect.Effect<void, ViewError | PlatformError, FileSystem.FileSystem>
  } = {}
) =>
  toViewError(Effect.gen(function*() {
    if (!plan.capability.launch || plan.mode === "describe") {
      return yield* viewError("VIEW_NOT_APPLICABLE", "descriptor cannot be applied/launched")
    }
    const generated = plan.generated ?? []
    if (!validGeneratedFiles(generated)) return yield* viewError("VIEW_UNSAFE_PATH", "unsafe generated file name")
    const links = plan.nativeLinks ?? []
    if (!validNativeLinks(links)) return yield* viewError("VIEW_UNSAFE_PATH", "unsafe native link")
    // The plan id names the generation directory and skill ids name its links: route nothing outside the view.
    if (!isSafeName(plan.id) || !plan.selected.every((skill) => isIdentifier(skill.id))) {
      return yield* viewError("VIEW_UNSAFE_PATH", "unsafe plan or skill id")
    }
    const fresh = Effect.flatMap(replan, (now) => now.id === plan.id ? Effect.void : Effect.fail(viewError("VIEW_STALE_PLAN", STALE)))
    if (options.held !== true) yield* fresh
    const root = viewLocation(plan)
    const body = Effect.gen(function*(): Effect.fn.Return<ApplyResult, ViewError | PlatformError | E, R | Requirements> {
      yield* fresh
      const f = files(root)
      let receipt = yield* state(plan)
      const live = options.join === true ? yield* liveLeases(root) : yield* Effect.as(refuseLiveLeases(root), 0)
      yield* refuseInterrupted(root, "interrupted transaction; run recover")
      // The legacy Pi changelog repair rewrites the owned file from the current view: only with no session running.
      if (live === 0) yield* migratePiChangelog(plan, receipt)
      yield* preflight(plan, receipt)
      const dir = generationDir(root, plan.id)
      const nativeFile = path.join(plan.privateRoot, "settings.json")
      const settings = jsonText(plan.settings)
      const entries: Record<string, Entry> = { "settings.json": { kind: "file", hash: digest(settings) } }
      for (const file of generated) entries[file.relative] = { kind: "file", hash: digest(file.content) }
      for (const skill of plan.selected) entries[`skills/${skill.id}`] = { kind: "link", target: skill.path }
      const generation: Generation = { id: plan.id, selected: plan.selected, entries }
      // Generated contributions are not part of the plan id: an existing generation must match exactly.
      const existing = receipt.generations.find((g) => g.id === plan.id)
      if (existing && !sameEntries(existing.entries, entries)) {
        return yield* viewError("VIEW_SETTINGS_CHANGED", "generated files changed for this plan; remove view explicitly first")
      }
      const prepareNativeState = options.prepareNativeState ?? Effect.void
      if (receipt.current === plan.id) {
        yield* prepareNativeState
        return { planId: plan.id, generation: dir, unchanged: true }
      }
      const owned = receipt.nativeEntries["settings.json"]
      if (!owned && (yield* exists(nativeFile))) return yield* viewError("VIEW_UNOWNED", "unowned native settings.json")
      if (owned && owned.kind !== "file") return yield* viewError("VIEW_SETTINGS_CHANGED", "native settings.json is not an owned file; remove view explicitly first")
      // A changed settings contract (profile edit, hprof upgrade) replaces the owned file in place. Safe here:
      // preflight verified it is exactly ours, and no session is running (joining never reaches this point).
      const replaceSettings = owned !== undefined && owned.hash !== digest(settings)
      // Native links: owned ones were verified by preflight (missing/replaced = drift); new ones need a free path.
      const ownedLinks = Object.entries(receipt.nativeEntries).filter(([relative]) => relative !== "settings.json")
      const wanted: Record<string, Entry> = Object.fromEntries(links.map((link) => [link.relative, { kind: "link" as const, target: link.target }]))
      if (ownedLinks.length !== links.length || ownedLinks.some(([relative, entry]) => !same(entry, wanted[relative]))) {
        if (ownedLinks.length > 0) return yield* viewError("VIEW_SETTINGS_CHANGED", "native link contract changed; remove view explicitly first")
      }
      const newLinks: Record<string, Entry & { readonly kind: "link" }> = {}
      for (const link of links) {
        if (receipt.nativeEntries[link.relative]) continue
        if (yield* exists(path.join(plan.privateRoot, link.relative))) {
          return yield* viewError("VIEW_UNOWNED", `unowned native ${link.relative}; hprof will not replace it`)
        }
        newLinks[link.relative] = { kind: "link", target: link.target }
      }
      const nativeEntries: Record<string, Entry> = { "settings.json": { kind: "file", hash: digest(settings) }, ...wanted }
      const collision = !receipt.generations.some((g) => g.id === plan.id) && (yield* exists(dir))
      if (collision) return yield* viewError("VIEW_UNOWNED", "unowned generation collision; not claiming it in a recovery journal")
      yield* prepareNativeState
      // Every refusal is above: from here the native settings replacement and the selection commit both proceed.
      if (replaceSettings) receipt = yield* replaceNativeSettings(root, plan.privateRoot, receipt, settings)
      if (receipt.generations.some((g) => g.id === plan.id)) {
        yield* commitPointer(root, { ...receipt, previous: receipt.current, current: plan.id })
        return { planId: plan.id, generation: dir, unchanged: false }
      }
      const nativeCreated = !owned
      const host = yield* ViewHost
      yield* Effect.uninterruptible(Effect.gen(function*() {
        yield* writeNew(f.journal, { generation, nativeCreated, nativeHash: digest(settings), receipt, ...(Object.keys(newLinks).length ? { nativeLinks: newLinks } : {}) })
        yield* makeDirectory(dir)
        yield* makeDirectory(path.join(dir, "skills"))
        for (const sub of nestedDirectories(generated.map((file) => file.relative))) yield* makeDirectory(path.join(dir, sub))
        yield* writeFileNew(path.join(dir, "settings.json"), settings)
        for (const file of generated) yield* writeFileNew(path.join(dir, file.relative), file.content)
        for (const skill of plan.selected) {
          yield* host.linkDirectory(skill.path, path.join(dir, "skills", skill.id)).pipe(
            Effect.mapError((error) =>
              viewError("VIEW_LINK_UNSUPPORTED", `native link capability required; no copy fallback (${error.reason._tag}) — run recover`)
            )
          )
        }
        if (nativeCreated) yield* writeFileNew(nativeFile, settings)
        for (const [relative, entry] of Object.entries(newLinks)) yield* symlink(entry.target, path.join(plan.privateRoot, relative))
        yield* atomicJson(f.receipt, {
          current: plan.id,
          previous: receipt.current,
          generations: [...receipt.generations, generation],
          nativeEntries
        })
        yield* unlink(f.journal)
      }))
      return { planId: plan.id, generation: dir, unchanged: false }
    })
    return yield* (options.held === true ? body : withLock(root, body))
  }))

/** Remove every owned entry recorded in `receipt` (tolerating already-missing ones). */
const finishRemove = Effect.fnUntraced(function*(target: ViewTarget, receipt: Receipt) {
  const root = viewLocation(target)
  yield* safeDirectory(target.privateRoot)
  yield* safeDirectory(files(root).generations)
  for (const generation of receipt.generations) yield* verifyGeneration(root, generation, true)
  yield* verifyEntries(target.privateRoot, receipt.nativeEntries, true)
  for (const generation of receipt.generations) yield* removeGeneration(root, generation, true)
  for (const [relative, entry] of Object.entries(receipt.nativeEntries)) yield* unlinkOwned(target.privateRoot, relative, entry)
  return emptyReceipt
})

/** Remove owned generations and owned native entries; unowned native/user state is preserved. */
export const removeView = (target: ViewTarget) =>
  toViewError(withLock(viewLocation(target), Effect.gen(function*(): Effect.fn.Return<RemoveResult, ViewError | PlatformError, Requirements> {
    const root = viewLocation(target)
    const f = files(root)
    const receipt = yield* state(target)
    yield* refuseLiveLeases(root)
    yield* refuseInterrupted(root, "run recover before remove")
    yield* preflight(target, receipt, true)
    // Journal before deletion so a killed removal can resume; never recursively remove unknown entries.
    yield* Effect.uninterruptible(Effect.gen(function*() {
      yield* writeNew(f.journal, { kind: "remove", receipt })
      yield* atomicJson(f.receipt, yield* finishRemove(target, receipt))
      yield* unlink(f.journal)
    }))
    return { removed: true, nativeState: "preserved" }
  })))

/** Point `current` back at `previous`; source bytes, native auth and sessions are untouched. */
export const rollbackView = (target: ViewTarget) =>
  toViewError(withLock(viewLocation(target), Effect.gen(function*(): Effect.fn.Return<RollbackResult, ViewError | PlatformError, Requirements> {
    const root = viewLocation(target)
    let receipt = yield* state(target)
    yield* refuseLiveLeases(root)
    yield* refuseInterrupted(root, "run recover before rollback")
    yield* preflight(target, receipt)
    const previous = receipt.previous
    if (!previous) return yield* viewError("VIEW_NO_PREVIOUS", "no previous owned selection")
    // A previous selection with other native settings gets them back from its own verified generation copy.
    const restored = receipt.generations.find((g) => g.id === previous)?.entries["settings.json"]
    const owned = receipt.nativeEntries["settings.json"]
    if (restored?.kind === "file" && owned?.kind === "file" && restored.hash !== owned.hash) {
      receipt = yield* replaceNativeSettings(root, target.privateRoot, receipt, yield* readMetadataText(path.join(generationDir(root, previous), "settings.json")))
    }
    const next = { ...receipt, current: previous, previous: receipt.current }
    yield* commitPointer(root, next)
    return { current: previous, restored: "owned reference selection only; source bytes/native auth/session state not restored" }
  })))

const dropStaged = Effect.fnUntraced(function*(root: string, expected: unknown) {
  const { staged } = files(root)
  if (!(yield* exists(staged))) return
  if (!same(yield* readMetadata(Receipt, staged), expected)) return yield* viewError("VIEW_DRIFT", "staged receipt drift")
  yield* unlink(staged)
})

/** Finish or undo an interrupted transaction from its journal (taking over a dead writer's lock). */
export const recoverView = (target: ViewTarget) =>
  toViewError(withRecoveryLock(viewLocation(target), Effect.gen(function*(): Effect.fn.Return<RecoverResult, ViewError | PlatformError, Requirements> {
    const root = viewLocation(target)
    const f = files(root)
    const receipt = yield* state(target)
    yield* safeDirectory(target.privateRoot)
    yield* safeDirectory(f.generations)
    if (!(yield* exists(f.journal))) {
      if (yield* exists(f.staged)) {
        return yield* viewError("VIEW_INTERRUPTED", "unrecognized receipt staging file; preserve for manual inspection")
      }
      yield* preflight(target, receipt)
      return { recovered: false }
    }
    const journal = yield* readMetadata(Journal, f.journal)
    // Apply, native-settings and pointer steps are safe to finish beside running sessions: an uncommitted
    // generation was never leased (a launch leases only after its apply commits, in the same lock hold) and
    // sessions read only their own generation. An interrupted removal is finished only with none running.
    if ("kind" in journal && journal.kind === "remove") yield* refuseLiveLeases(root)
    return yield* Effect.uninterruptible(Effect.gen(function*(): Effect.fn.Return<RecoverResult, ViewError | PlatformError, Requirements> {
      if ("kind" in journal && journal.kind === "native") {
        // Roll forward only from exactly the replaced or the replacement receipt, with text matching its hash.
        const wanted = journal.next.nativeEntries["settings.json"]
        const before = { ...journal.next, nativeEntries: { ...journal.next.nativeEntries, "settings.json": journal.previous } }
        if (wanted?.kind !== "file" || wanted.hash !== digest(journal.settings) || !(same(receipt, journal.next) || same(receipt, before))) {
          return yield* viewError("VIEW_DRIFT", "native settings journal does not match the receipt; preserved for inspection")
        }
        yield* finishNative(root, target.privateRoot, journal.previous, journal.next, journal.settings)
        yield* unlink(f.journal)
        return { recovered: true, committed: true }
      }
      if ("kind" in journal && journal.kind === "pointer") {
        yield* preflight(target, receipt)
        yield* dropStaged(root, journal.next)
        yield* unlink(f.journal)
        return { recovered: true, committed: same(receipt, journal.next) }
      }
      if ("kind" in journal && journal.kind === "remove") {
        const next = yield* finishRemove(target, journal.receipt)
        yield* dropStaged(root, next)
        yield* atomicJson(f.receipt, next)
        yield* unlink(f.journal)
        return { recovered: true, committed: true }
      }
      const applied = journal as typeof Journal.members[2]["Type"]
      const committed = receipt.current === applied.generation.id
      yield* verifyGeneration(root, applied.generation, !committed)
      const createdLinks = applied.nativeLinks ?? {}
      if (!committed) {
        yield* removeGeneration(root, applied.generation, true)
        if (applied.nativeCreated) yield* unlinkOwned(target.privateRoot, "settings.json", { kind: "file", hash: applied.nativeHash })
        // Undo only links this journal created, and only while they are still exactly our reference.
        yield* verifyEntries(target.privateRoot, createdLinks, true)
        for (const [relative, entry] of Object.entries(createdLinks)) yield* unlinkOwned(target.privateRoot, relative, entry)
      }
      const priorLinks = Object.fromEntries(Object.entries(applied.receipt.nativeEntries).filter(([relative]) => relative !== "settings.json"))
      yield* dropStaged(root, {
        current: applied.generation.id,
        previous: applied.receipt.current,
        generations: [...applied.receipt.generations, applied.generation],
        nativeEntries: { "settings.json": { kind: "file", hash: applied.nativeHash }, ...priorLinks, ...createdLinks }
      })
      yield* unlink(f.journal)
      return { recovered: true, committed }
    }))
  })))
