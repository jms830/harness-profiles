/**
 * On-disk owned-view metadata (v0.1 layout, unchanged) and the filesystem
 * primitives shared by locks and transactions.
 *
 * Layout under `<stateRoot>/profiles/<profile>/<agent>/`:
 *   .lock, .lock.takeover        {pid, host, token}           (exclusive create)
 *   leases/<token>.json          {pid, host, token}           (one per running native session)
 *   owner.json                  {version:1, manifest, profile, agent}
 *   receipt.json                 Receipt (replaced via receipt.json.next + rename)
 *   journal.json                 Journal (apply | pointer | remove | native)
 *   generations/<planId>/        settings.json, generated files, skills/<id> -> canonical bundle
 *   native/                      private native root; only receipt.nativeEntries are owned
 *                                (settings.json file; owned per-file links such as Codex auth.json)
 */
import { Effect, FileSystem, Option, Schema, SchemaIssue } from "effect"
import type { PlatformError } from "effect/PlatformError"
import * as path from "node:path"
import { describeIssue } from "../domain/issues.ts"
import { decodeUtf8, isIdentifier } from "../domain/paths.ts"
import { ViewError, viewError } from "./errors.ts"

export const FileEntry = Schema.Struct({ kind: Schema.Literal("file"), hash: Schema.String })
export const LinkEntry = Schema.Struct({ kind: Schema.Literal("link"), target: Schema.String })
export const Entry = Schema.Union([FileEntry, LinkEntry])
export type Entry = typeof Entry.Type

/**
 * Owned-path contract. Metadata is decoded before any filesystem routing, so
 * a receipt or journal can only name paths inside the owned view:
 * - generation ids and current/previous pointers: one safe path component;
 * - generation entry keys: `settings.json`, a generated name (one component or
 *   an allowlisted nested path) or `skills/<skill id>`;
 * - native entries / native links: only the private-root names hprof owns, each
 *   with its one kind (OWNED_NATIVE), so a receipt can never name user or
 *   native state such as a private auth.json file or sessions.
 */
export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/**
 * The only nested generated paths: Claude Code reads a plugin's name from
 * `.claude-plugin/plugin.json` when the generation is passed as `--plugin-dir`
 * (without it the plugin, and every skill name, would be the plan id).
 */
export const NESTED_GENERATED: ReadonlyArray<string> = [".claude-plugin/plugin.json"]
export const isSafeName = (value: string): boolean => SAFE_NAME.test(value)
export const isGenerationKey = (key: string): boolean =>
  (isSafeName(key) && key !== "skills") || NESTED_GENERATED.includes(key) || (key.startsWith("skills/") && isIdentifier(key.slice("skills/".length)))

/** Private-root entries hprof can own and their only kind. Extend here when a native module owns a new one. */
export const OWNED_NATIVE: Readonly<Record<string, Entry["kind"]>> = { "settings.json": "file", "auth.json": "link" }
export const isOwnedNative = (key: string, kind: Entry["kind"]): boolean => Object.hasOwn(OWNED_NATIVE, key) && OWNED_NATIVE[key] === kind

const UNSAFE = "unsafe owned path"
const SafeName = Schema.String.check(Schema.makeFilter(isSafeName, { message: UNSAFE }))
const keysWhere = (predicate: (key: string) => boolean) =>
  Schema.makeFilter((record: Readonly<Record<string, unknown>>) =>
    Object.keys(record).filter((key) => !predicate(key)).map((key) => ({ path: [key], issue: UNSAFE }))
  )

export const Generation = Schema.Struct({
  id: SafeName,
  /** The plan's selected skills, recorded verbatim. */
  selected: Schema.Array(Schema.Unknown),
  entries: Schema.Record(Schema.String, Entry).check(keysWhere(isGenerationKey))
})
export type Generation = typeof Generation.Type

const ownedNative = Schema.makeFilter((record: Readonly<Record<string, Entry>>) =>
  Object.entries(record).filter(([key, entry]) => !isOwnedNative(key, entry.kind)).map(([key]) => ({ path: [key], issue: UNSAFE }))
)
const NativeEntries = Schema.Record(Schema.String, Entry).check(ownedNative)

export const Receipt = Schema.Struct({
  current: Schema.NullOr(SafeName),
  previous: Schema.NullOr(SafeName),
  generations: Schema.Array(Generation),
  nativeEntries: NativeEntries
})
export type Receipt = typeof Receipt.Type
export const emptyReceipt: Receipt = { current: null, previous: null, generations: [], nativeEntries: {} }

export const PointerJournal = Schema.Struct({ kind: Schema.Literal("pointer"), next: Receipt })
export const RemoveJournal = Schema.Struct({ kind: Schema.Literal("remove"), receipt: Receipt })
export const ApplyJournal = Schema.Struct({
  generation: Generation,
  nativeCreated: Schema.Boolean,
  nativeHash: Schema.String,
  receipt: Receipt,
  /** Owned native links this apply creates in the private root (absent in older journals). */
  nativeLinks: Schema.optionalKey(Schema.Record(Schema.String, LinkEntry).check(ownedNative))
})
/**
 * Replace the owned native settings.json (roll-forward): `previous` is the owned entry being
 * replaced, `next` the receipt to commit, `settings` the exact new file text (settings never
 * carry credential values). Recovery only ever completes it.
 */
export const NativeJournal = Schema.Struct({ kind: Schema.Literal("native"), previous: FileEntry, next: Receipt, settings: Schema.String })
export const Journal = Schema.Union([PointerJournal, RemoveJournal, ApplyJournal, NativeJournal])
export type Journal = typeof Journal.Type

export const LockRecord = Schema.Struct({ pid: Schema.Number, host: Schema.String, token: Schema.String })
export type LockRecord = typeof LockRecord.Type

export const files = (root: string) => ({
  lock: path.join(root, ".lock"),
  gate: path.join(root, ".lock.takeover"),
  leases: path.join(root, "leases"),
  owner: path.join(root, "owner.json"),
  receipt: path.join(root, "receipt.json"),
  staged: path.join(root, "receipt.json.next"),
  journal: path.join(root, "journal.json"),
  generations: path.join(root, "generations")
})

export const fileAccess = (error: PlatformError): ViewError => viewError("VIEW_FILE_ACCESS", error.message)

/** lstat, with "missing" as None and every other failure kept. */
export const lstat = (file: string) =>
  FileSystem.FileSystem.use((fs) =>
    fs.lstat(file).pipe(
      Effect.map(Option.some),
      Effect.catchIf((error) => error.reason._tag === "NotFound", () => Effect.succeedNone)
    ))

export const exists = (file: string) => Effect.map(lstat(file), Option.isSome)

/** Every ancestor must be a real directory (never a link); missing ones are created 0700. */
export const safeDirectory = Effect.fnUntraced(function*(directory: string) {
  const fs = yield* FileSystem.FileSystem
  const full = path.resolve(directory)
  const chain: Array<string> = []
  for (let at = full; ; at = path.dirname(at)) {
    chain.unshift(at)
    if (path.dirname(at) === at) break
  }
  for (const dir of chain) {
    const info = yield* lstat(dir)
    if (Option.isSome(info) && info.value.type !== "Directory") {
      return yield* viewError("VIEW_UNSAFE_PATH", `unsafe directory/symlink parent: ${dir}`)
    }
    if (Option.isNone(info)) {
      // Concurrent launches create the same fresh directories: losing that race is fine, but only if
      // the winner left a real directory (never a link or file).
      yield* fs.makeDirectory(dir, { mode: 0o700 }).pipe(Effect.catchIf((error) => error.reason._tag === "AlreadyExists", () => Effect.void))
      const created = yield* lstat(dir)
      if (Option.isNone(created) || created.value.type !== "Directory") {
        return yield* viewError("VIEW_UNSAFE_PATH", `unsafe directory/symlink parent: ${dir}`)
      }
    }
  }
})

/** Exact text of a regular (non-link) metadata file. */
export const readMetadataText = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const info = yield* lstat(file)
  if (Option.isNone(info) || info.value.type !== "File") return yield* viewError("VIEW_UNSAFE_PATH", `unsafe metadata: ${file}`)
  return decodeUtf8(yield* fs.readFile(file))
})

export const readJson = (file: string) =>
  Effect.flatMap(readMetadataText(file), (text) =>
    Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => viewError("VIEW_METADATA_INVALID", `unreadable metadata: ${file}`) }))

/** Value-safe JSON location: identifier-like keys and indexes only, anything else masked. */
const pointerOf = (segments: ReadonlyArray<PropertyKey>): string =>
  segments.reduce<string>((out, key) =>
    typeof key === "number" ? `${out}[${key}]` : typeof key === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(key) ? `${out}.${key}` : `${out}.*`, "$")

/** The first owned-path violation anywhere in an issue tree (also inside union alternatives). */
const unsafePath = (issue: SchemaIssue.Issue, at: ReadonlyArray<PropertyKey> = []): ReadonlyArray<PropertyKey> | undefined => {
  switch (issue._tag) {
    case "Pointer":
      return unsafePath(issue.issue, [...at, ...issue.path])
    case "Composite":
      return issue.issues.reduce<ReadonlyArray<PropertyKey> | undefined>((found, inner) => found ?? unsafePath(inner, at), undefined)
    case "AnyOf":
      return issue.issues.reduce<ReadonlyArray<PropertyKey> | undefined>((found, inner) => found ?? unsafePath(inner, at), undefined)
    case "Encoding":
      return unsafePath(issue.issue, at)
    case "Filter":
      return issue.filter.annotations?.message === UNSAFE ? at : unsafePath(issue.issue, at)
    case "InvalidValue":
      return issue.annotations?.message === UNSAFE ? at : undefined
    default:
      return undefined
  }
}

/** Read and schema-decode metadata; unknown fields and paths outside the owned view are refused. */
export const readMetadata = <S extends Schema.Codec<any, any, never, never>>(schema: S, file: string) =>
  Effect.flatMap(readJson(file), (value) =>
    Schema.decodeUnknownEffect(schema)(value, { onExcessProperty: "error" }).pipe(
      Effect.mapError((error) => {
        const unsafe = unsafePath(error.issue)
        const reason = unsafe ? `${UNSAFE} (at ${pointerOf(unsafe)})` : describeIssue(error.issue)
        return viewError("VIEW_METADATA_INVALID", `unrecognized metadata: ${file} (${reason})`)
      })
    )) as Effect.Effect<S["Type"], ViewError | PlatformError, FileSystem.FileSystem>

export const jsonText = (data: unknown) => `${JSON.stringify(data, null, 2)}\n`

/** Exclusive create, 0600: never overwrites (a crash may have left this exact file). */
export const writeNew = (file: string, data: unknown) =>
  FileSystem.FileSystem.use((fs) =>
    fs.writeFile(file, new TextEncoder().encode(jsonText(data)), { flag: "wx", mode: 0o600 }))

/** Stage to `<file>.next` (exclusive) then rename over `<file>`. */
export const atomicJson = (file: string, data: unknown) =>
  Effect.andThen(writeNew(`${file}.next`, data), FileSystem.FileSystem.use((fs) => fs.rename(`${file}.next`, file)))

/** Unlink a file or link (never a directory's contents). */
export const unlink = (file: string) => FileSystem.FileSystem.use((fs) => fs.remove(file))
