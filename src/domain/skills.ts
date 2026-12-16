/**
 * Canonical skill bundles: frontmatter parsing (yaml 2.9.0, Pi 1.4 framing),
 * source inventory and per-profile resolution. Semantics match the accepted
 * v0.1 behaviour (src/manifest.js readSkill/inventory/resolve); filesystem
 * access goes through the supplied FileSystem service.
 */
import { Effect, FileSystem, Result, Schema } from "effect"
import type { PlatformError } from "effect/PlatformError"
import * as path from "node:path"
import { parse as parseYaml } from "yaml"
import { type FileAccessError, fromPlatformError, SelectionError, SkillError } from "./errors.ts"
import { firstIssuePath, type Manifest, type Origin } from "./manifest.ts"
import { decodeUtf8, digest, inside, isIdentifier, isSafeResourcePath, isSingleLineText } from "./paths.ts"

export interface SkillBundle {
  readonly name: string
  readonly path: string
  readonly fingerprint: string
}
export interface Candidate extends SkillBundle {
  readonly source: string
  readonly relative: string
  readonly origin: Origin
  readonly owner: string
}
export interface SelectedSkill extends SkillBundle {
  readonly id: string
  readonly source: string
  /** Present for name-discovered skills; absent for explicit bindings. */
  readonly relative?: string
  readonly origin: Origin
  readonly owner: string
}
/** An approved-source entry that looked like a bundle but could not be read as one. */
export interface InvalidBundle {
  readonly source: string
  /** Entry under the canonical source root, or "." when the root itself is the bundle. */
  readonly relative: string
  readonly path: string
  /** Native names it may claim: its directory name and, when parseable, its frontmatter name. */
  readonly claims: ReadonlyArray<string>
  readonly error: SkillError | SelectionError | FileAccessError
}
export interface Inventory {
  readonly candidates: ReadonlyArray<Candidate>
  readonly invalid: ReadonlyArray<InvalidBundle>
}
/** Value-safe report of an invalid bundle the inventory skipped (codes, identifiers and paths only). */
export interface SkippedBundle {
  readonly source: string
  readonly relative: string
  readonly path: string
  readonly code: string
  readonly message: string
}
export interface Resolution {
  readonly profile: string
  readonly cwd: string
  readonly selected: ReadonlyArray<SelectedSkill>
  /** Only when non-empty: invalid, unselected bundles the inventory used for this selection skipped. */
  readonly skipped?: ReadonlyArray<SkippedBundle>
}

/** Pure: the value-safe report of one invalid bundle. */
export const skippedBundle = (bundle: InvalidBundle): SkippedBundle =>
  ({ source: bundle.source, relative: bundle.relative, path: bundle.path, code: bundle.error.code, message: bundle.error.message })

const skillError = (code: SkillError["code"], message: string) => new SkillError({ code, message })
const selectionError = (code: SelectionError["code"], message: string) => new SelectionError({ code, message })

export const SkillFrontmatter = Schema.Struct({
  description: Schema.String.check(Schema.makeFilter((value: string) => value.trim() !== "")),
  name: Schema.String.check(Schema.makeFilter(isIdentifier))
})
export type SkillFrontmatter = typeof SkillFrontmatter.Type
const decodeFrontmatter = Schema.decodeUnknownResult(SkillFrontmatter)

/**
 * Pure: Pi 1.4 BOM/newline normalization and first closing-prefix boundary,
 * requiring standalone `---` delimiters; then complete YAML parsing (errors,
 * duplicate keys and bad aliases fail; warnings are suppressed). Returns the
 * whole frontmatter mapping.
 */
export const frontmatterDocument = (body: string): Result.Result<Readonly<Record<string, unknown>>, SkillError> => {
  const normalized = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const end = normalized.indexOf("\n---", 3)
  if (!normalized.startsWith("---\n") || end < 0 || normalized.slice(end + 1).split("\n", 1)[0] !== "---") {
    return Result.fail(skillError("SKILL_FRONTMATTER", "malformed skill frontmatter delimiters"))
  }
  let front: unknown
  try {
    front = parseYaml(normalized.slice(4, end), { logLevel: "error", prettyErrors: false })
  } catch {
    return Result.fail(skillError("SKILL_FRONTMATTER", "malformed skill YAML frontmatter"))
  }
  if (!front || typeof front !== "object" || Array.isArray(front)) {
    return Result.fail(skillError("SKILL_FRONTMATTER", "skill frontmatter must be a mapping"))
  }
  return Result.succeed(front as Record<string, unknown>)
}

/** Pure: the complete frontmatter document schema-decoded to the required `name`/`description`. */
export const parseFrontmatter = (body: string): Result.Result<SkillFrontmatter, SkillError> =>
  Result.flatMap(frontmatterDocument(body), (front) =>
    Result.mapError(decodeFrontmatter(front, { errors: "first" }), (error) =>
      firstIssuePath(error.issue)[0] === "description"
        ? skillError("SKILL_DESCRIPTION", "description must be a nonempty string after YAML decoding")
        : skillError("SKILL_NAME", "skill name must be a safe identifier")))

/** Like existsSync: any access failure (missing, dangling link, denied) is "absent". */
const exists = (fs: FileSystem.FileSystem, file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

const isDirectory = (fs: FileSystem.FileSystem, file: string) =>
  Effect.map(fs.stat(file), (info) => info.type === "Directory")

/** Bound for reading a rejected (escaping) SKILL.md only to recover the native name it claims. */
const CLAIM_READ_LIMIT = 256 * 1024

/**
 * Pure, best effort: the native name(s) a SKILL.md body claims. A fully parsed
 * frontmatter wins; otherwise top-level `name:` lines of the leading
 * frontmatter block are recovered, so malformed YAML elsewhere does not hide it.
 */
export const recoverNames = (body: string): Array<string> => {
  const parsed = frontmatterDocument(body)
  // An unsafe name can never be selected, so it is treated as unavailable (the directory name is claimed).
  if (Result.isSuccess(parsed)) return typeof parsed.success.name === "string" && isIdentifier(parsed.success.name) ? [parsed.success.name] : []
  const normalized = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  if (!normalized.startsWith("---\n")) return []
  const end = normalized.indexOf("\n---", 3)
  const names = new Set<string>()
  for (const line of normalized.slice(4, end < 0 ? undefined : end).split("\n")) {
    const match = /^(?:name|"name"|'name')\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const value = match[1]!.replace(/\s+#.*$/, "").trim().replace(/^(["'])(.*)\1$/, "$2")
    if (isIdentifier(value)) names.add(value)
  }
  return [...names]
}

/** A failed bundle read with the native names it may claim (never re-read through a rejected path). */
interface BundleFailure {
  readonly error: SkillError | FileAccessError
  readonly claims: ReadonlyArray<string>
}

/**
 * Read one bundle, keeping the names a failure may claim. SKILL.md must be a
 * regular file inside the bundle's canonical directory. A special file is
 * never opened; an escaping one is read only when regular and small, and only
 * to recover its claimed name. Claims fall back to `fallbackName` only when no
 * native name can be recovered.
 */
const examineBundle = (directory: string, fallbackName: string = path.basename(directory)) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const fallback = [fallbackName]
    const failWith = (error: SkillError | FileAccessError, names: ReadonlyArray<string> = []) =>
      Effect.fail<BundleFailure>({ error, claims: names.length ? names : fallback })
    const attempt = <A>(effect: Effect.Effect<A, PlatformError | SkillError>) =>
      effect.pipe(Effect.mapError((error): BundleFailure => ({ error: error._tag === "PlatformError" ? fromPlatformError(error) : error, claims: fallback })))
    if (!(yield* attempt(isDirectory(fs, directory)))) return yield* failWith(skillError("SKILL_NOT_DIRECTORY", `skill is not a directory: ${directory}`))
    const file = path.join(directory, "SKILL.md")
    const target = yield* attempt(resolveSkillFile(fs, directory, file))
    const where = target === file ? `(${file})` : `(${file} -> ${target})`
    const info = yield* attempt(fs.stat(target))
    const regular = info.type === "File"
    if (!inside(yield* attempt(fs.realPath(directory)), target)) {
      const names = regular && Number(info.size) <= CLAIM_READ_LIMIT
        ? yield* fs.readFile(target).pipe(Effect.map((bytes) => recoverNames(decodeUtf8(bytes))), Effect.orElseSucceed((): Array<string> => []))
        : []
      return yield* failWith(skillError("SKILL_ESCAPES_BUNDLE", `SKILL.md escapes bundle ${directory}: resolves to ${target}`), names)
    }
    if (!regular) return yield* failWith(skillError("SKILL_UNREADABLE", `SKILL.md in bundle ${directory} is not a regular file ${where}`))
    const read = yield* Effect.result(fs.readFile(target))
    if (Result.isFailure(read)) {
      return yield* failWith(skillError("SKILL_UNREADABLE", `SKILL.md in bundle ${directory} cannot be read (${read.failure.reason._tag}) ${where}`))
    }
    const body = decodeUtf8(read.success)
    const front = parseFrontmatter(body)
    if (Result.isFailure(front)) return yield* failWith(skillError(front.failure.code, `${front.failure.message} ${where}`), recoverNames(body))
    return { name: front.success.name, path: directory, fingerprint: digest(body) } satisfies SkillBundle
  })

/** The resolved SKILL.md, or a SKILL_UNREADABLE naming the bundle (and a dangling link's text). */
const resolveSkillFile = (fs: FileSystem.FileSystem, directory: string, file: string) =>
  fs.realPath(file).pipe(Effect.catch((error) =>
    fs.readLink(file).pipe(
      Effect.map((link) => error.reason._tag === "NotFound"
        ? `SKILL.md in bundle ${directory} is a broken link to ${link} (NotFound)`
        : `SKILL.md in bundle ${directory} cannot be resolved (${error.reason._tag}) (${file} -> ${path.resolve(path.dirname(file), link)})`),
      Effect.orElseSucceed(() => `SKILL.md in bundle ${directory} cannot be resolved (${error.reason._tag}) (${file})`),
      Effect.flatMap((message) => Effect.fail(skillError("SKILL_UNREADABLE", message)))
    )))

/**
 * Read one bundle directory's SKILL.md, which must be a regular file resolving
 * inside the bundle's canonical directory (an internal symlink is fine; one
 * leaving the bundle is not). Failures name the bundle file and resolved target.
 */
export const readSkill = (directory: string) => examineBundle(directory).pipe(Effect.mapError((failure) => failure.error))

/** Canonical realpath of a safe relative resource that must stay inside `root`. */
export const resource = Effect.fnUntraced(function*(root: string, relative: string) {
  const fs = yield* FileSystem.FileSystem
  if (!isSingleLineText(relative) || !isSafeResourcePath(relative)) {
    return yield* selectionError("RESOURCE_UNSAFE", "unsafe relative resource path")
  }
  const resolved = yield* fs.realPath(path.join(root, relative))
  if (!inside(yield* fs.realPath(root), resolved)) return yield* selectionError("RESOURCE_UNSAFE", "resource escapes canonical root")
  return resolved
}, Effect.mapError((error) => error._tag === "PlatformError" ? fromPlatformError(error) : error))

const sorted = <A>(values: ReadonlyArray<A>, compare?: (a: A, b: A) => number): Array<A> => [...values].sort(compare)
const byKey = <A>(a: readonly [string, A], b: readonly [string, A]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)

/** A link entry, present even when dangling (`exists` follows links and reports those absent). */
const isLink = (fs: FileSystem.FileSystem, file: string) => fs.readLink(file).pipe(Effect.as(true), Effect.orElseSucceed(() => false))

/**
 * Every approved bundle across all sources; drafts are never listed. A source
 * layout problem fails the scan; a single unreadable bundle (escaping or
 * broken SKILL.md, bad frontmatter, entry escaping its root) is recorded in
 * `invalid` and skipped, so it only fails a profile that selects it.
 */
export const scanInventory = Effect.fnUntraced(function*(manifest: Manifest) {
  const fs = yield* FileSystem.FileSystem
  const sources = Object.values(manifest.data.sources)
  const roots = yield* Effect.forEach(sources, (source) => fs.realPath(source.root))
  const drafts = yield* Effect.forEach(sources.flatMap((source) => source.draftRoot ? [source.draftRoot] : []), (draft) => fs.realPath(draft))
  if (roots.some((root) => drafts.some((draft) => inside(root, draft) || inside(draft, root)))) {
    return yield* selectionError("SOURCE_LAYOUT", "approved and draft roots must be disjoint across all sources")
  }
  if (roots.some((root, i) => roots.some((other, j) => i !== j && (inside(root, other) || inside(other, root))))) {
    return yield* selectionError("SOURCE_LAYOUT", "canonical approved source roots overlap; declare one update owner")
  }
  const candidates: Array<Candidate> = []
  const invalid: Array<InvalidBundle> = []
  const add = (source: string, relative: string, bundle: SkillBundle) => {
    const spec = manifest.data.sources[source]!
    candidates.push({ ...bundle, source, relative, origin: spec.origin, owner: spec.owner })
  }
  /** Read one bundle; a failure is recorded with the claims gathered while reading it. */
  const collect = (source: string, relative: string, lexical: string, dir: string, fallbackName: string) =>
    examineBundle(dir, fallbackName).pipe(
      Effect.flatMap((bundle) => Effect.sync(() => add(source, relative, bundle))),
      Effect.catch((failure) => Effect.sync(() => {
        invalid.push({ source, relative, path: lexical, claims: failure.claims, error: failure.error })
      }))
    )
  for (const [source, spec] of sorted(Object.entries(manifest.data.sources), byKey)) {
    const root = yield* fs.realPath(spec.root)
    if (!(yield* isDirectory(fs, root))) return yield* selectionError("SOURCE_LAYOUT", "source root must be directory")
    if (spec.draftRoot && inside(root, yield* fs.realPath(spec.draftRoot))) {
      return yield* selectionError("SOURCE_LAYOUT", "draft root must be outside approved root")
    }
    // A discovered canonical bundle can be a source itself. This avoids scanning unrelated
    // siblings or following default-discovery links that escape a catalog root.
    const rootFile = path.join(root, "SKILL.md")
    if (yield* exists(fs, rootFile)) {
      yield* collect(source, ".", root, root, path.basename(root))
      continue
    }
    // A dangling root SKILL.md link is reported, but the catalog's children are still scanned.
    const danglingRoot = yield* isLink(fs, rootFile)
    if (danglingRoot) yield* collect(source, ".", root, root, path.basename(root))
    for (const entry of sorted(yield* fs.readDirectory(root))) {
      if (entry.startsWith(".") || (danglingRoot && entry === "SKILL.md")) continue
      const lexical = path.join(root, entry)
      // A rejected entry is never opened: its claim is its entry name only.
      const resolved = yield* Effect.result(resource(root, entry))
      if (Result.isFailure(resolved)) {
        invalid.push({ source, relative: entry, path: lexical, claims: [entry], error: resolved.failure })
        continue
      }
      const dir = resolved.success
      if (!(yield* isDirectory(fs, dir).pipe(Effect.orElseSucceed(() => false)))) continue
      if (!(yield* exists(fs, path.join(dir, "SKILL.md"))) && !(yield* isLink(fs, path.join(dir, "SKILL.md")))) continue
      yield* collect(source, entry, lexical, dir, entry)
    }
  }
  return { candidates, invalid } satisfies Inventory
}, Effect.mapError((error) => error._tag === "PlatformError" ? fromPlatformError(error) : error))

/** Every valid approved bundle across all sources (invalid ones are skipped; see `scanInventory`). */
export const inventory = (manifest: Manifest) => Effect.map(scanInventory(manifest), (scan): ReadonlyArray<Candidate> => scan.candidates)

/** Pure: base ∪ add minus exclude, sorted, without duplicates. */
export const selectedIds = (base: ReadonlyArray<string>, add: ReadonlyArray<string>, exclude: ReadonlyArray<string>): Array<string> =>
  sorted([...new Set([...base, ...add])].filter((id) => !exclude.includes(id)))

/**
 * Pure: the single discovered candidate whose native name is `id`. An invalid
 * bundle that may claim `id` never lets the choice silently move: alone it
 * fails with its own error; beside valid matches the name is ambiguous.
 */
export const pickByName = (
  all: ReadonlyArray<Candidate>,
  id: string,
  invalid: ReadonlyArray<InvalidBundle> = []
): Result.Result<Candidate, SelectionError | SkillError | FileAccessError> => {
  const matches = all.filter((skill) => skill.name === id)
  const blocked = invalid.filter((bundle) => bundle.claims.includes(id))
  if (blocked.length === 0) {
    if (matches.length === 1) return Result.succeed(matches[0]!)
    return Result.fail(
      matches.length
        ? selectionError("SKILL_AMBIGUOUS", `ambiguous skill: ${id}; add explicit binding`)
        : selectionError("SKILL_MISSING", `missing skill: ${id}; add explicit binding`)
    )
  }
  if (matches.length === 0 && blocked.length === 1) return Result.fail(blocked[0]!.error)
  const described = blocked.map((bundle) => `${bundle.path} [${bundle.error.code}]`).join(", ")
  return Result.fail(selectionError(
    "SKILL_AMBIGUOUS",
    `ambiguous skill: ${id}; invalid bundle ${described} also claims this name beside ${matches.length} valid bundle(s); fix it or add explicit binding`
  ))
}

/** Pure: native names and canonical paths must both be unique. */
export const hasCollision = (selected: ReadonlyArray<SkillBundle>): boolean =>
  new Set(selected.map((skill) => skill.name)).size !== selected.length ||
  new Set(selected.map((skill) => skill.path)).size !== selected.length

/** Resolve a profile's exact skill set (explicit bindings first, else unique name). */
export const resolveProfile = Effect.fnUntraced(function*(manifest: Manifest, profileId: string) {
  const fs = yield* FileSystem.FileSystem
  const { data } = manifest
  if (!Object.hasOwn(data.profiles, profileId)) return yield* selectionError("PROFILE_UNKNOWN", `unknown profile: ${profileId}`)
  const profile = data.profiles[profileId]!
  const { candidates: all, invalid } = yield* scanInventory(manifest)
  const selected: Array<SelectedSkill> = []
  for (const id of selectedIds(data.base, profile.add, profile.exclude)) {
    if (Object.hasOwn(data.bindings, id)) {
      const binding = data.bindings[id]!
      const source = data.sources[binding.source]!
      const dir = binding.path === "." ? yield* fs.realPath(source.root) : yield* resource(source.root, binding.path)
      if (source.draftRoot && inside(yield* fs.realPath(source.draftRoot), dir)) {
        return yield* selectionError("DRAFT_NOT_GRANTABLE", "draft cannot be granted")
      }
      selected.push({ id, ...(yield* readSkill(dir)), source: binding.source, origin: source.origin, owner: source.owner })
    } else {
      selected.push({ id, ...(yield* Effect.fromResult(pickByName(all, id, invalid))) })
    }
  }
  if (hasCollision(selected)) return yield* selectionError("SKILL_COLLISION", "native skill name/path collision")
  return {
    profile: profileId,
    cwd: path.resolve(profile.cwd),
    selected,
    ...(invalid.length ? { skipped: invalid.map(skippedBundle) } : {})
  } satisfies Resolution
}, Effect.mapError((error) => error._tag === "PlatformError" ? fromPlatformError(error) : error))
