/**
 * Portable grants through machine-local bindings (E22).
 *
 * The grant manifest stays the single logical authority (sources, bindings,
 * base/profiles/add/exclude, MCP, native policy). A local bindings file maps
 * logical ids to machine-local values only — state root, source roots,
 * profile working directories and prompt files, native base dirs/package paths and target
 * executables — and carries a host label. It cannot carry grants, selections,
 * versions or observed state (strict schema).
 *
 * Resolution is pure and happens at the load edge, before schema, containment,
 * draft or identity checks: portable manifest JSON + bindings → manifest JSON,
 * plus the origin of every machine-local value. Missing, ambiguous, unknown
 * and wrong-host bindings fail before any write or native start.
 */
import { Context, Effect, FileSystem, Predicate, Result, Schema } from "effect"
import * as path from "node:path"
import { describeIssue } from "./issues.ts"
import { decodeUtf8, digest, isAbsoluteWithoutTraversal, isIdentifier, isSingleLineText } from "./paths.ts"

export const BindingsCode = Schema.Literals([
  "BINDINGS_UNREADABLE",
  "BINDINGS_NOT_JSON",
  "BINDINGS_INVALID",
  "BINDINGS_WRONG_HOST",
  "BINDINGS_UNKNOWN_ID",
  "BINDINGS_AMBIGUOUS",
  "BINDINGS_MISSING",
  "BINDINGS_ALREADY_PORTABLE"
])
export class BindingsError extends Schema.TaggedError<BindingsError>()("BindingsError", {
  code: BindingsCode,
  message: Schema.String
}) {}
const bindingsError = (code: typeof BindingsCode.Type, message: string) => new BindingsError({ code, message })

const LOCAL_ONLY = "bindings carry machine-local values only"
const Local = Schema.String.annotate({ message: `${LOCAL_ONLY}: expected a path or executable string` })
const strict = <F extends Schema.Struct.Fields>(fields: F) => Schema.Struct(fields).annotate({ message: `${LOCAL_ONLY}: expected object` })
const Package = strict({ root: Local, node: Local })
const NativeLocal = strict({
  pi: Schema.optionalKey(strict({
    baseAgentDir: Schema.optionalKey(Local), package: Schema.optionalKey(Package),
    providerModules: Schema.optionalKey(Schema.Record(Schema.String, Local.check(
      Schema.makeFilter((value) => (isSingleLineText(value) && isAbsoluteWithoutTraversal(value)) || "expected an absolute provider module path without traversal")
    )).check(Schema.makeFilter((record) => Object.keys(record).every(isIdentifier) || "unsafe provider module id")))
  })),
  claude: Schema.optionalKey(strict({ configDir: Schema.optionalKey(Local) })),
  codex: Schema.optionalKey(strict({ codexHome: Schema.optionalKey(Local) }))
})

const PromptFileLocal = strict({ file: Schema.optionalKey(Local) })
const PromptLocal = strict({
  file: Schema.optionalKey(Local),
  pi: Schema.optionalKey(PromptFileLocal),
  claude: Schema.optionalKey(PromptFileLocal),
  codex: Schema.optionalKey(PromptFileLocal),
  omp: Schema.optionalKey(PromptFileLocal)
})

export const LocalBindings = strict({
  version: Schema.Literal(1).annotate({ message: "bindings version must be 1" }),
  host: Schema.String.annotate({ message: "bindings host: expected a nonempty label" }).check(
    Schema.makeFilter((host: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(host), { message: "bindings host: expected a nonempty label" })
  ),
  stateRoot: Schema.optionalKey(Local),
  sources: Schema.optionalKey(Schema.Record(Schema.String, strict({ root: Schema.optionalKey(Local), draftRoot: Schema.optionalKey(Local) }))),
  profiles: Schema.optionalKey(Schema.Record(Schema.String, strict({ cwd: Schema.optionalKey(Local), native: Schema.optionalKey(NativeLocal), prompt: Schema.optionalKey(PromptLocal) }))),
  targets: Schema.optionalKey(Schema.Record(Schema.String, strict({
    executable: Schema.optionalKey(Local),
    prefixArgs: Schema.optionalKey(Schema.Array(Schema.String).annotate({ message: `${LOCAL_ONLY}: prefixArgs must be literal strings` }))
  }))),
  native: Schema.optionalKey(NativeLocal)
})
export type LocalBindings = typeof LocalBindings.Type

/** The bindings file a load uses and how it was selected. */
export interface BindingsChoice {
  readonly file: string
  /** `--bindings` or the named app-config environment variable. */
  readonly selectedBy: "flag" | "env:HPROF_BINDINGS"
  /** Identity of this machine the file's `host` must equal. */
  readonly host: { readonly label: string; readonly selectedBy: "env:HPROF_HOST" | "hostname" }
}

/**
 * Bindings selected for manifest loads. Default: none (the manifest must then
 * be fully machine-local, as v1/v2 files are today). The CLI edge provides it
 * from `--bindings` / HPROF_BINDINGS; library callers provide it explicitly.
 */
export const SelectedBindings = Context.Reference<BindingsChoice | undefined>("hprof/domain/SelectedBindings", {
  defaultValue: () => undefined
})

/** Where a machine-local manifest value came from. */
export type ValueOrigin = "manifest" | `bindings:${string}#${string}`
export interface LoadedBindings {
  readonly file: string
  readonly host: string
  readonly selectedBy: BindingsChoice["selectedBy"]
  readonly fingerprint: string
}

// ---------------------------------------------------------------------------
// Pure resolution

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json => Predicate.isObject(value) && !Array.isArray(value)

/** JSON pointer of a manifest location; non-identifier keys are masked (value-safe). */
export const pointer = (segments: ReadonlyArray<string>): string =>
  `/${segments.map((s) => isIdentifier(s) || /^[a-z]+(?:[A-Z][a-z0-9]*)*$/.test(s) ? s : "*").join("/")}`

/** Bindable machine-local slots relative to a manifest object (`*` = any declared id). */
const NATIVE_SLOTS: ReadonlyArray<ReadonlyArray<string>> = [["pi", "baseAgentDir"], ["pi", "package"], ["claude", "configDir"], ["codex", "codexHome"]]
/**
 * Profile prompt file slots relative to `profiles.<id>.prompt`. A portable manifest keeps a
 * moved prompt file as `null` (declared, bound elsewhere): without it, a missing binding would
 * silently drop the prompt instead of failing with BINDINGS_MISSING.
 */
export const PROMPT_SLOTS: ReadonlyArray<ReadonlyArray<string>> = [["file"], ["pi", "file"], ["claude", "file"], ["codex", "file"], ["omp", "file"]]
const isPromptSlot = (segments: ReadonlyArray<string>) => segments[0] === "profiles" && segments[2] === "prompt"
const promptSlotsOf = (data: Json, value: (leaf: unknown) => boolean): Array<ReadonlyArray<string>> =>
  Object.keys(isObject(data.profiles) ? data.profiles : {}).flatMap((id) =>
    PROMPT_SLOTS.map((slot) => ["profiles", id, "prompt", ...slot]).filter((segments) => value(at(data, segments))))

const at = (root: unknown, segments: ReadonlyArray<string>): unknown =>
  segments.reduce<unknown>((node, key) => (isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined), root)

const moduleSlot = ["pi", "providerModules"] as const
const nativeScopes = (data: Json): ReadonlyArray<ReadonlyArray<string>> => [
  ["native"], ...Object.keys(isObject(data.profiles) ? data.profiles : {}).map((id) => ["profiles", id, "native"])
]
const modulesAt = (root: unknown, scope: ReadonlyArray<string>) => {
  const modules = at(root, [...scope, ...moduleSlot])
  return Array.isArray(modules) ? modules.flatMap((module, index) => isObject(module) ? [{ module, index }] : []) : []
}

/** Every machine-local slot that has a value in `data`, with its path. */
const presentSlots = (data: Json): Array<ReadonlyArray<string>> => {
  const out: Array<ReadonlyArray<string>> = []
  const consider = (segments: ReadonlyArray<string>) => { if (at(data, segments) !== undefined) out.push(segments) }
  consider(["stateRoot"])
  for (const id of Object.keys(isObject(data.sources) ? data.sources : {})) for (const key of ["root", "draftRoot"]) consider(["sources", id, key])
  for (const id of Object.keys(isObject(data.profiles) ? data.profiles : {})) {
    // A user-wide profile's current-directory marker is portable intent, not a local binding.
    if (at(data, ["profiles", id, "cwd"]) !== ".") consider(["profiles", id, "cwd"])
    for (const slot of NATIVE_SLOTS) consider(["profiles", id, "native", ...slot])
  }
  out.push(...promptSlotsOf(data, (leaf) => leaf !== undefined && leaf !== null))
  for (const id of Object.keys(isObject(data.targets) ? data.targets : {})) for (const key of ["executable", "prefixArgs"]) consider(["targets", id, key])
  for (const slot of NATIVE_SLOTS) consider(["native", ...slot])
  return out
}

/** Slots that must have a value for the manifest to be usable. */
const requiredSlots = (data: Json): Array<ReadonlyArray<string>> => [
  ["stateRoot"],
  ...Object.keys(isObject(data.sources) ? data.sources : {}).map((id) => ["sources", id, "root"]),
  ...Object.keys(isObject(data.profiles) ? data.profiles : {}).map((id) => ["profiles", id, "cwd"]),
  ...Object.keys(isObject(data.targets) ? data.targets : {}).map((id) => ["targets", id, "executable"]),
  // A prompt file declared as bound elsewhere (null) must be bound.
  ...promptSlotsOf(data, (leaf) => leaf === null)
]

/** Leaf assignments a bindings file makes, as manifest paths. */
const assignments = (bindings: LocalBindings): Array<readonly [ReadonlyArray<string>, unknown]> => {
  const out: Array<readonly [ReadonlyArray<string>, unknown]> = []
  const native = (prefix: ReadonlyArray<string>, value: typeof NativeLocal.Type | undefined) => {
    for (const slot of NATIVE_SLOTS) {
      const leaf = at(value, slot)
      if (leaf !== undefined) out.push([[...prefix, ...slot], leaf])
    }
  }
  if (bindings.stateRoot !== undefined) out.push([["stateRoot"], bindings.stateRoot])
  for (const [id, source] of Object.entries(bindings.sources ?? {})) {
    for (const key of ["root", "draftRoot"] as const) if (source[key] !== undefined) out.push([["sources", id, key], source[key]])
  }
  for (const [id, profile] of Object.entries(bindings.profiles ?? {})) {
    if (profile.cwd !== undefined) out.push([["profiles", id, "cwd"], profile.cwd])
    native(["profiles", id, "native"], profile.native)
    for (const slot of PROMPT_SLOTS) {
      const leaf = at(profile.prompt, slot)
      if (leaf !== undefined) out.push([["profiles", id, "prompt", ...slot], leaf])
    }
  }
  for (const [id, target] of Object.entries(bindings.targets ?? {})) {
    for (const key of ["executable", "prefixArgs"] as const) if (target[key] !== undefined) out.push([["targets", id, key], target[key]])
  }
  native(["native"], bindings.native)
  return out
}

/** The declared entity a binding attaches to (source, profile or target id must exist). */
const entityOf = (segments: ReadonlyArray<string>): ReadonlyArray<string> | undefined =>
  ["sources", "profiles", "targets"].includes(segments[0]!) ? segments.slice(0, 2) : undefined

const assign = (root: Json, segments: ReadonlyArray<string>, value: unknown) => {
  let node = root
  for (const key of segments.slice(0, -1)) {
    if (!Object.hasOwn(node, key) || !isObject(node[key])) node[key] = {}
    node = node[key] as Json
  }
  node[segments.at(-1)!] = structuredClone(value)
}

export interface Resolved {
  /** Manifest JSON with machine-local values filled in (still unvalidated). */
  readonly data: unknown
  /** Origin of every machine-local value, keyed by JSON pointer. */
  readonly origins: Readonly<Record<string, ValueOrigin>>
}

/** Pure: origins when no bindings file is used. */
export const manifestOrigins = (data: unknown): Record<string, ValueOrigin> =>
  isObject(data) ? Object.fromEntries([
    ...presentSlots(data),
    ...nativeScopes(data).flatMap((scope) => modulesAt(data, scope).flatMap(({ module, index }) =>
      module.path === undefined ? [] : [[...scope, ...moduleSlot, String(index), "path"]]))
  ].map((slot) => [pointer(slot), "manifest" as const])) : {}

/**
 * Pure: fill a portable manifest's machine-local slots from `bindings`.
 * A slot may come from exactly one place; every binding must attach to a
 * declared id; required slots must end up with a value.
 */
export const applyBindings = (manifest: unknown, bindings: LocalBindings, origin: `bindings:${string}#${string}`): Result.Result<Resolved, BindingsError> => {
  if (!isObject(manifest)) return Result.succeed({ data: manifest, origins: {} })
  const data = structuredClone(manifest)
  const origins: Record<string, ValueOrigin> = manifestOrigins(manifest)
  for (const [segments, value] of assignments(bindings)) {
    const entity = entityOf(segments)
    if (entity && at(manifest, entity) === undefined) {
      return Result.fail(bindingsError("BINDINGS_UNKNOWN_ID", `bindings name ${pointer(entity)}, which the manifest does not declare`))
    }
    const existing = at(manifest, segments)
    if (existing !== undefined && !(existing === null && isPromptSlot(segments))) {
      return Result.fail(bindingsError("BINDINGS_AMBIGUOUS", `${pointer(segments)} is set in both the manifest and the bindings; keep exactly one`))
    }
    assign(data, segments, value)
    origins[pointer(segments)] = origin
  }
  for (const scope of nativeScopes(bindings)) {
    const locations = at(bindings, [...scope, ...moduleSlot])
    if (!isObject(locations)) continue
    const modules = modulesAt(data, scope)
    for (const [id, value] of Object.entries(locations)) {
      const matches = modules.filter(({ module }) => module.id === id)
      const match = matches[0]
      if (!match) return Result.fail(bindingsError("BINDINGS_UNKNOWN_ID", `${pointer([...scope, ...moduleSlot, id])} does not name a declared provider module at this scope`))
      const location = pointer([...scope, ...moduleSlot, String(match.index), "path"])
      if (matches.length !== 1 || match.module.path !== undefined) {
        return Result.fail(bindingsError("BINDINGS_AMBIGUOUS", `${location}: declare the module once and supply its path in exactly one place`))
      }
      match.module.path = value
      origins[location] = origin
    }
  }
  for (const slot of requiredSlots(data)) {
    if (at(data, slot) === undefined || at(data, slot) === null) {
      return Result.fail(bindingsError("BINDINGS_MISSING", `${pointer(slot)} has no value in the manifest or the bindings`))
    }
  }
  return Result.succeed({ data, origins })
}

/**
 * Pure: split a machine-local manifest into a portable manifest and a bindings
 * file for `host` (every machine-local value moves to the bindings).
 */
export const splitManifest = (manifest: unknown, host: string): { readonly portable: unknown; readonly bindings: Json } => {
  if (!isObject(manifest)) return { portable: manifest, bindings: { version: 1, host } }
  const portable = structuredClone(manifest)
  const bindings: Json = { version: 1, host }
  for (const slot of presentSlots(manifest)) {
    assign(bindings, slot, at(manifest, slot))
    const parent = at(portable, slot.slice(0, -1)) as Json
    if (isPromptSlot(slot)) parent[slot.at(-1)!] = null
    else delete parent[slot.at(-1)!]
  }
  for (const scope of nativeScopes(portable)) {
    const modules = modulesAt(portable, scope)
    const ids = new Set(modules.map(({ module }) => module.id))
    for (const { module, index } of modules) {
      if (module.path === undefined) continue
      // Legacy path-only declarations get a stable id at split time. Once
      // exported, reordering cannot retarget a binding to a different module.
      let id = typeof module.id === "string" ? module.id : `module-${index + 1}`
      if (module.id === undefined) {
        while (ids.has(id)) id += "-local"
        ids.add(id)
        module.id = id
      }
      assign(bindings, [...scope, ...moduleSlot, id], module.path)
      delete module.path
    }
  }
  // Drop native containers emptied by the move (they would otherwise read as explicit empty policies).
  const prune = (node: unknown, keys: ReadonlyArray<string>) => {
    const native = at(node, keys)
    if (!isObject(native)) return
    for (const harness of Object.keys(native)) if (isObject(native[harness]) && Object.keys(native[harness] as Json).length === 0) delete native[harness]
    if (Object.keys(native).length === 0) delete (at(node, keys.slice(0, -1)) as Json)[keys.at(-1)!]
  }
  prune(portable, ["native"])
  for (const id of Object.keys(isObject(portable.profiles) ? portable.profiles : {})) prune(portable, ["profiles", id, "native"])
  return { portable, bindings }
}

// ---------------------------------------------------------------------------
// Effects

const decodeBindings = Schema.decodeUnknownResult(LocalBindings)

/** Pure: validate parsed bindings JSON. */
export const validateBindings = (input: unknown): Result.Result<LocalBindings, BindingsError> =>
  Result.mapError(
    decodeBindings(input, { onExcessProperty: "error", errors: "first" }),
    (error) => bindingsError("BINDINGS_INVALID", describeIssue(error.issue))
  )

/** Read and validate the selected bindings file and check its host label. Contents never reach errors. */
export const loadBindings = Effect.fnUntraced(function*(choice: BindingsChoice) {
  const fs = yield* FileSystem.FileSystem
  const file = path.resolve(choice.file)
  const bytes = yield* fs.readFile(file).pipe(
    Effect.mapError((error) => bindingsError("BINDINGS_UNREADABLE", `bindings unreadable: ${error.reason._tag} (${file}; selected by ${choice.selectedBy})`))
  )
  const raw = decodeUtf8(bytes)
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: () => bindingsError("BINDINGS_NOT_JSON", `bindings must be valid JSON (contents not logged): ${file}`)
  })
  const bindings = yield* Effect.fromResult(validateBindings(parsed))
  if (bindings.host !== choice.host.label) {
    return yield* bindingsError(
      "BINDINGS_WRONG_HOST",
      `bindings ${file} are for host "${bindings.host}", this host is "${choice.host.label}" (${choice.host.selectedBy})`
    )
  }
  const loaded: LoadedBindings = { file, host: bindings.host, selectedBy: choice.selectedBy, fingerprint: digest(raw) }
  return { bindings, loaded }
})
