/**
 * Pi native context: which auth/model identity a profile uses, how Pi is
 * launched to use it, and what is safe to claim about it.
 *
 * Routes (evidence: docs/implementation/effect-rewrite/native-context-*.{md,json}):
 * - `sdk-host` (default for identity `shared`): a generated host runs Pi's own
 *   TUI/RPC/print modes through Pi's public SDK with a PRIVATE agent dir and one
 *   ModelRuntime on the BASE auth.json/models.json, at the same lexical path as
 *   ordinary sessions (same native lock identity). MCP OAuth stays private.
 * - `isolated`: private agent dir, no base references (fresh native identity).
 * - `base-agent-dir` (experimental opt-in): native `pi` on the base agent dir
 *   with curated flags; shares MCP OAuth too, but profile-session native writes
 *   (settings, trust, /mcp edits) land in base files.
 * - `per-file-links`: refused. Pi 1.4 locks the alias path (realpath:false), so
 *   per-file auth.json symlinks lose concurrent updates, including ordinary sessions'.
 *
 * Nothing here opens auth.json, models.json or mcp-auth.json; base settings.json
 * is read only for the allowlisted model-preference keys.
 */
import { Effect, FileSystem, Result, Schema } from "effect"
import * as path from "node:path"
import { isAbsoluteWithoutTraversal, isIdentifier, isSingleLineText } from "../../domain/paths.ts"
import { piInventory } from "../../launch/native-args/pi.ts"
import { untestedVersionNote, type VersionStatus, versionStatus } from "../versions.ts"
import { PI_HOST_CONFIG_FILE, PI_HOST_FILE, PI_RUNTIME_SETTINGS_DIRECTORY, piHostSource } from "./context-host.ts"

/** Pi versions the SDK host was tested on; others are launched with a note (native/versions.ts). */
export const TESTED_PI_HOST_VERSIONS: ReadonlyArray<string> = ["1.4.0"]
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent"
/** Base settings.json keys a profile may inherit; nothing else is read. */
export const INHERITED_PREFERENCE_KEYS = ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels"] as const
export type InheritedKey = typeof INHERITED_PREFERENCE_KEYS[number]
export type InheritedPreference = string | ReadonlyArray<string>
const THINKING_LEVELS: ReadonlyArray<string> = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]
export const EMPTY_PROMPT_FILE = "hprof-empty-prompt.md"
/**
 * Generation file holding the profile prompt (domain/prompt.ts), passed as the
 * `--append-system-prompt` value. Pi reads an existing path as a file, so the text
 * never travels in argv and is never mistaken for a path.
 */
export const PROFILE_PROMPT_FILE = "hprof-profile-prompt.md"

// ---------------------------------------------------------------------------
// Manifest fragment

const filter = <T>(predicate: (value: T) => boolean, message: string) =>
  Schema.makeFilter<T>((value) => predicate(value) || message, { message })
export const Text = (label: string) => {
  const message = `${label}: expected nonempty single-line string`
  return Schema.String.annotate({ message }).check(filter(isSingleLineText, message))
}
export const AbsolutePath = (label: string) =>
  Text(label).check(filter(isAbsoluteWithoutTraversal, `${label}: expected machine-local absolute path without traversal`))

export const PiIdentity = Schema.Literals(["shared", "isolated"]).annotate({ message: "Pi identity must be shared or isolated" })
export type PiIdentity = typeof PiIdentity.Type
export const PiRoute = Schema.Literals(["sdk-host", "base-agent-dir", "per-file-links"]).annotate({
  message: "Pi route must be sdk-host, base-agent-dir or per-file-links"
})
export type PiRoute = typeof PiRoute.Type

export const PiProviderModule = Schema.Struct({
  id: Schema.optionalKey(Text("Pi provider module id").check(filter(isIdentifier, "unsafe provider module id"))),
  path: Schema.optionalKey(AbsolutePath("Pi provider module path")),
  version: Schema.optionalKey(Text("Pi provider module version"))
}).annotate({ message: "Pi provider module: expected object" }).check(Schema.makeFilter((module) =>
  module.id !== undefined || module.path !== undefined || "Pi provider module requires an id or a legacy local path"
))
export type PiProviderModule = typeof PiProviderModule.Type

/**
 * `native.pi` manifest fragment (manifest v2), valid at manifest level and per
 * profile; profile fields win field by field.
 */
export const PiContextPolicy = Schema.Struct({
  identity: Schema.optionalKey(PiIdentity),
  route: Schema.optionalKey(PiRoute),
  baseAgentDir: Schema.optionalKey(AbsolutePath("Pi baseAgentDir")),
  package: Schema.optionalKey(Schema.Struct({
    root: AbsolutePath("Pi package root"),
    node: AbsolutePath("Pi node executable")
  }).annotate({ message: "Pi package: expected object" })),
  providerModules: Schema.optionalKey(Schema.Array(PiProviderModule).annotate({ message: "Pi providerModules: expected array" }).check(Schema.makeFilter((modules) => {
    const ids = modules.flatMap(({ id }) => id === undefined ? [] : [id])
    return new Set(ids).size === ids.length || "duplicate provider module id"
  })))
}).annotate({ message: "Pi native context: expected object" }).check(Schema.makeFilter((policy) =>
  policy.identity === "isolated" && policy.route !== undefined
    ? { path: ["route"], issue: "route applies to the shared identity only" }
    : undefined
))
export type PiContextPolicy = typeof PiContextPolicy.Type

export const PiContextCode = Schema.Literals([
  "PI_LOCK_IDENTITY",
  "PI_BASE_AUTH_MISSING",
  "PI_BASE_UNRESOLVED",
  "PI_PACKAGE_UNBOUND",
  "PI_PROVIDER_MODULE"
])
export class PiContextError extends Schema.TaggedError<PiContextError>()("PiContextError", {
  code: PiContextCode,
  message: Schema.String
}) {}

// ---------------------------------------------------------------------------
// Policy and base selection (pure)

export type PiRouteResolved = "sdk-host" | "base-agent-dir" | "isolated" | "per-file-links"
export interface ResolvedPiPolicy {
  readonly identity: PiIdentity
  readonly route: PiRouteResolved
  readonly baseAgentDir?: { readonly path: string; readonly selectedBy: "profile" | "manifest" }
  readonly package?: { readonly root: string; readonly node: string }
  readonly providerModules: ReadonlyArray<PiProviderModule>
}

/** Merge manifest-level and profile-level policy; defaults: shared → sdk-host. */
export const resolvePiPolicy = (manifestLevel?: PiContextPolicy, profileLevel?: PiContextPolicy): ResolvedPiPolicy => {
  const identity = profileLevel?.identity ?? manifestLevel?.identity ?? "shared"
  const route: PiRouteResolved = identity === "isolated"
    ? "isolated"
    : profileLevel?.route ?? (profileLevel?.identity === "shared" ? undefined : manifestLevel?.route) ?? "sdk-host"
  const base = profileLevel?.baseAgentDir !== undefined
    ? { path: profileLevel.baseAgentDir, selectedBy: "profile" as const }
    : manifestLevel?.baseAgentDir !== undefined
    ? { path: manifestLevel.baseAgentDir, selectedBy: "manifest" as const }
    : undefined
  const pkg = profileLevel?.package ?? manifestLevel?.package
  return {
    identity,
    route,
    ...(base ? { baseAgentDir: base } : {}),
    ...(pkg ? { package: pkg } : {}),
    providerModules: profileLevel?.providerModules ?? manifestLevel?.providerModules ?? []
  }
}

/** Values the CLI edge reads once from its own process environment. */
export interface PiEdgeEnv {
  readonly PI_CODING_AGENT_DIR?: string | undefined
  readonly HOME?: string | undefined
}
export type BaseSelection =
  | { readonly agentDir: string; readonly selectedBy: "profile" | "manifest" | "env:PI_CODING_AGENT_DIR" | "default:~/.pi/agent" }
  | { readonly agentDir: null; readonly selectedBy: "unresolved"; readonly reason: string }

/** Base precedence: explicit binding; else PI_CODING_AGENT_DIR; else ~/.pi/agent (Pi config.js getAgentDir). */
export const selectPiBase = (policy: ResolvedPiPolicy, env: PiEdgeEnv): BaseSelection => {
  if (policy.baseAgentDir) return { agentDir: policy.baseAgentDir.path, selectedBy: policy.baseAgentDir.selectedBy }
  const expand = (value: string) =>
    value === "~" || value.startsWith("~/") ? (env.HOME ? path.join(env.HOME, value.slice(1)) : undefined) : value
  if (env.PI_CODING_AGENT_DIR) {
    const dir = expand(env.PI_CODING_AGENT_DIR)
    return dir !== undefined && isAbsoluteWithoutTraversal(dir)
      ? { agentDir: path.normalize(dir), selectedBy: "env:PI_CODING_AGENT_DIR" }
      : { agentDir: null, selectedBy: "unresolved", reason: "PI_CODING_AGENT_DIR is not an absolute path; bind native.pi.baseAgentDir explicitly" }
  }
  return env.HOME && path.isAbsolute(env.HOME)
    ? { agentDir: path.join(env.HOME, ".pi", "agent"), selectedBy: "default:~/.pi/agent" }
    : { agentDir: null, selectedBy: "unresolved", reason: "HOME is unavailable; bind native.pi.baseAgentDir explicitly" }
}

// ---------------------------------------------------------------------------
// Facts from the filesystem (effectful; never reads credential contents)

export type EntryKind = "file" | "symlink" | "dangling" | "missing" | "not-a-file" | "unreadable"
export interface PiContextFacts {
  readonly base: BaseSelection | null
  readonly auth: EntryKind | null
  /** Base auth.json is a regular file of at most 2 bytes (`{}`: no stored credentials). Size only; contents never read. */
  readonly authStoresNothing?: boolean
  readonly models: EntryKind | null
  readonly settings: { readonly state: "read" | "missing" | "invalid" | "not-used"; readonly values: Readonly<Partial<Record<InheritedKey, InheritedPreference>>> }
  readonly pi: { readonly version: string | null; readonly packageName: string | null; readonly node: EntryKind } | null
  readonly providerModules: ReadonlyArray<{ readonly path: string; readonly kind: EntryKind; readonly version: string | null }>
  /**
   * An explicit base binding compared with what ordinary sessions select (PI_CODING_AGENT_DIR,
   * else ~/.pi/agent): `same` (lexically), `same-physical` (same realpath, different spelling — Pi
   * creates `<dir>/auth.json.lock` through the parents, so the lock is the same physical
   * directory; tested), `different`, or `unknown`. Absent when the base is not an explicit binding.
   */
  readonly ordinary?: { readonly agentDir: string | null; readonly relation: "same" | "same-physical" | "different" | "unknown" }
}

/** Kind of one path without following it into contents (symlink, dangling, missing...). */
export const entryKind = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const isLink = yield* fs.readLink(file).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
  // On Windows an existence check may see a dangling symlink entry; stat follows it.
  const info = yield* fs.stat(file).pipe(Effect.map((i) => i.type), Effect.catch((error) =>
    Effect.succeed(error.reason._tag === "NotFound" ? "missing" as const : "unreadable" as const)))
  if (info === "missing") return (isLink ? "dangling" : "missing") as EntryKind
  if (info === "unreadable") return "unreadable" as EntryKind
  return (info === "File" ? (isLink ? "symlink" : "file") : "not-a-file") as EntryKind
})

/** Parse JSON text and keep only the requested string-valued keys; contents never surface in errors. */
const readJsonKeys = Effect.fnUntraced(function*(file: string, keys: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)
  if (text._tag === "None") return { state: "missing" as const, values: {} as Record<string, string> }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.value.replace(/^\uFEFF/, ""))
  } catch {
    return { state: "invalid" as const, values: {} as Record<string, string> }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state: "invalid" as const, values: {} as Record<string, string> }
  const values: Record<string, string> = {}
  for (const key of keys) {
    const value = (parsed as Record<string, unknown>)[key]
    if (typeof value === "string" && isSingleLineText(value)) values[key] = value
  }
  return { state: "read" as const, values }
})

const isInherited = (key: InheritedKey, value: InheritedPreference): boolean => {
  if (key === "enabledModels") return Array.isArray(value) && value.every(isSingleLineText)
  return typeof value === "string" && (key !== "defaultThinkingLevel" || THINKING_LEVELS.includes(value))
}

/** Read only the model preferences approved for inheritance; never surface other base settings. */
const readJsonPreferences = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)
  if (text._tag === "None") return { state: "missing" as const, values: {} as Partial<Record<InheritedKey, InheritedPreference>> }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.value.replace(/^\uFEFF/, ""))
  } catch {
    return { state: "invalid" as const, values: {} as Partial<Record<InheritedKey, InheritedPreference>> }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state: "invalid" as const, values: {} as Partial<Record<InheritedKey, InheritedPreference>> }
  const source = parsed as Record<string, unknown>
  const values: Partial<Record<InheritedKey, InheritedPreference>> = {}
  for (const key of INHERITED_PREFERENCE_KEYS) {
    const value = source[key]
    if (key === "enabledModels") {
      if (Array.isArray(value) && value.every((item): item is string => typeof item === "string" && isSingleLineText(item))) values.enabledModels = value
    } else if (typeof value === "string" && isSingleLineText(value)) {
      if (key !== "defaultThinkingLevel" || THINKING_LEVELS.includes(value)) values[key] = value
    }
  }
  return { state: "read" as const, values }
})

/**
 * Inspect the selected base and declared modules. Reads only: entry kinds of
 * base auth.json/models.json (never contents), allowlisted base settings keys,
 * Pi package name/version, provider module versions.
 */
export const inspectPiContext = Effect.fnUntraced(function*(policy: ResolvedPiPolicy, env: PiEdgeEnv) {
  const base = policy.route === "isolated" ? null : selectPiBase(policy, env)
  const dir = base?.agentDir ?? null
  const auth = dir ? yield* entryKind(path.join(dir, "auth.json")) : null
  const authStoresNothing = dir !== null && (auth === "file" || auth === "symlink")
    ? yield* FileSystem.FileSystem.use((fs) => fs.stat(path.join(dir, "auth.json"))).pipe(Effect.map((i) => Number(i.size) <= 2), Effect.orElseSucceed(() => false))
    : false
  const models = dir ? yield* entryKind(path.join(dir, "models.json")) : null
  const settings = dir && policy.route === "sdk-host"
    ? yield* readJsonPreferences(path.join(dir, "settings.json")).pipe(
      Effect.map((r) => ({ state: r.state, values: Object.fromEntries(Object.entries(r.values).filter(([k, v]) => isInherited(k as InheritedKey, v))) }))
    )
    : { state: "not-used" as const, values: {} }
  let pi: PiContextFacts["pi"] = null
  if (policy.route === "sdk-host" && policy.package) {
    const meta = yield* readJsonKeys(path.join(policy.package.root, "package.json"), ["name", "version"])
    pi = { version: meta.values.version ?? null, packageName: meta.values.name ?? null, node: yield* entryKind(policy.package.node) }
  }
  const providerModules: Array<PiContextFacts["providerModules"][number]> = []
  for (const module of policy.providerModules) {
    if (module.path === undefined) continue
    const fs = yield* FileSystem.FileSystem
    const isDir = yield* fs.stat(module.path).pipe(Effect.map((i) => i.type === "Directory"), Effect.orElseSucceed(() => false))
    const kind = isDir ? "file" as const : yield* entryKind(module.path)
    const version = isDir ? (yield* readJsonKeys(path.join(module.path, "package.json"), ["version"])).values.version ?? null : null
    providerModules.push({ path: module.path, kind, version })
  }
  let ordinary: PiContextFacts["ordinary"]
  if (dir !== null && policy.baseAgentDir !== undefined) {
    const { baseAgentDir: _explicit, ...rest } = policy
    const selected = selectPiBase(rest, env)
    if (selected.agentDir === null) ordinary = { agentDir: null, relation: "unknown" }
    else if (path.normalize(selected.agentDir) === path.normalize(dir)) ordinary = { agentDir: selected.agentDir, relation: "same" }
    else {
      const fs = yield* FileSystem.FileSystem
      const real = (p: string) => fs.realPath(p).pipe(Effect.option)
      const [a, b] = [yield* real(dir), yield* real(selected.agentDir)]
      ordinary = {
        agentDir: selected.agentDir,
        relation: a._tag === "Some" && b._tag === "Some" ? (a.value === b.value ? "same-physical" : "different") : "different"
      }
    }
  }
  return { base, auth, authStoresNothing, models, settings, pi, providerModules, ...(ordinary ? { ordinary } : {}) } satisfies PiContextFacts
})

// ---------------------------------------------------------------------------
// Plan section (pure)

export type Readiness = "ready" | "missing" | "private" | "not-applicable" | `blocked:${string}`
export interface FileReference {
  readonly path: string | null
  readonly entry: EntryKind | "not-applicable"
  readonly sharing: "shared-canonical" | "private" | "none"
  readonly readiness: Readiness
  readonly note: string
}
export interface PreferenceValue {
  readonly value: InheritedPreference | null
  readonly from: "profile" | "base" | "unset"
}
export interface PiContextDescription {
  readonly status: "resolved"
  readonly harness: "pi"
  readonly identity: PiIdentity
  readonly route: PiRouteResolved
  readonly experimental: boolean
  readonly base: { readonly agentDir: string | null; readonly selectedBy: string }
  readonly privateAgentDir: string
  readonly auth: FileReference
  readonly models: FileReference
  readonly mcpAuth: FileReference
  readonly preferences: {
    readonly source: string | null
    readonly sourceState: PiContextFacts["settings"]["state"]
    readonly mode: "snapshot-at-apply" | "live-from-base" | "profile-only"
    readonly values: Readonly<Record<InheritedKey, PreferenceValue>>
  }
  readonly runtime: {
    readonly launcher: "generated-sdk-host" | "native-cli"
    readonly packageRoot: string | null
    readonly node: string | null
    readonly version: string | null
    readonly testedVersions: ReadonlyArray<string>
    /** sdk-host only: the bound package version against the tested set; null on the CLI route. */
    readonly versionStatus: VersionStatus | null
  }
  readonly providerModules: ReadonlyArray<{ readonly id?: string; readonly path: string | null; readonly version: string | null; readonly expected: string | null; readonly readiness: Readiness }>
  /** First blocking reason, else ready. Launch is refused unless ready. */
  readonly readiness: Readiness
  readonly limitations: ReadonlyArray<string>
  readonly credentialContent: "not opened"
}

export interface PiProfilePreferences {
  readonly defaultProvider?: string
  readonly defaultModel?: string
  readonly defaultThinkingLevel?: string
  readonly enabledModels?: ReadonlyArray<string>
}

const LIMITS = {
  sdkHost: [
    "Shared identity: Pi sign-in, logout, token refresh and provider edits through this profile change the base auth.json for every profile and ordinary session.",
    "MCP OAuth is private per profile (<private agent dir>/mcp-auth.json); shared MCP OAuth is not available through Pi 1.4's public API (createMcpExtension credentials type is not exported).",
    "Pi /login reports the private agent dir path, but credentials are saved to the base auth.json (cosmetic, Pi interactive-mode).",
    "Generated host replaces Pi CLI composition: only the curated flag allowlist; no --continue/--resume, @file or subcommands; project trust only from the private trust store (default untrusted, no prompt).",
    "Model preferences, including enabledModels, are a snapshot of allowlisted base keys taken when the profile is applied; re-apply to pick up base changes.",
    "Dynamic model catalogs are shared through the base models-store.json using Pi's file lock, so custom models cached by ordinary Pi are available to every shared profile.",
    "Tested on Pi 1.4.0; other versions run with an untested-version notice.",
    "Shared Pi auth/models do not include extension-owned configuration or a downstream client's identity. Provider version/path checks do not verify provider login or model execution.",
    "Session replacement verified only for RPC new_session with a declared legacy-config provider module; fork/switch and native Provider objects are not verified."
  ],
  baseAgentDir: [
    "Experimental: Pi runs on the BASE agent dir. Native writes during a profile session (saved default model, /settings, project trust, /mcp edits) change base files.",
    "Base SYSTEM.md/APPEND_SYSTEM.md are suppressed only through hprof-owned --system-prompt (an empty file) and --append-system-prompt (the profile prompt, else an empty file) values.",
    "Model preferences are live from base settings.json; profile preferences are applied as --provider/--model/--thinking launch flags.",
    "Theme suppression by --no-themes is not observed by the hprof probe."
  ],
  isolated: [
    "Isolated identity: a fresh native Pi identity in the private agent dir; sign in inside the profile. No base auth/models are referenced."
  ],
  perFileLinks: [
    "Refused: Pi 1.4 FileAuthStorageBackend locks the supplied path with proper-lockfile realpath:false (dist/core/auth-storage.js:50,:91), so per-file auth.json symlinks lose concurrent updates, including ordinary sessions'. Needs an upstream fix: lock canonicalizePath(authPath) and derive the MCP refresh lockDir from the canonical mcp-auth.json parent."
  ]
}

const blocked = (reason: string): Readiness => `blocked:${reason}`

/** Pure plan section for one profile. `privateAgentDir` is the profile's private native root. */
export const describePiContext = (
  policy: ResolvedPiPolicy,
  facts: PiContextFacts,
  profile: PiProfilePreferences,
  privateAgentDir: string
): PiContextDescription => {
  const route = policy.route
  const dir = facts.base?.agentDir ?? null
  const shared = route === "sdk-host" || route === "base-agent-dir"
  const baseFile = (name: string, entry: EntryKind | null, required: boolean): FileReference => {
    if (!shared || dir === null || entry === null) {
      return route === "isolated"
        ? { path: path.join(privateAgentDir, name), entry: "not-applicable", sharing: "private", readiness: "private", note: "fresh native identity in the private agent dir" }
        : { path: null, entry: "not-applicable", sharing: "none", readiness: blocked("base-unresolved"), note: "base agent dir unresolved" }
    }
    const file = path.join(dir, name)
    if (entry === "file" || entry === "symlink") {
      const o = facts.ordinary
      const note = o === undefined || o.relation === "same"
        ? entry === "symlink" ? "base path is itself a link; Pi locks this same lexical path in ordinary sessions" : "same path and lock identity as ordinary Pi sessions"
        : o.relation === "same-physical"
        ? `a different spelling of the ordinary base dir ${o.agentDir}; Pi's lock directory resolves through parent directories to the same physical path (tested), so ordinary sessions share this identity`
        : o.relation === "different"
        ? `a different base agent dir than ordinary sessions (${o.agentDir}); they do not share this identity`
        : "ordinary sessions' base agent dir is unknown (no PI_CODING_AGENT_DIR or HOME); whether they share this identity is unknown"
      return { path: file, entry, sharing: "shared-canonical", readiness: "ready", note }
    }
    if (entry === "missing" || entry === "dangling") {
      return required
        ? { path: file, entry, sharing: "shared-canonical", readiness: "missing", note: "sign in with ordinary pi first or choose the isolated identity policy; hprof never creates base identity files" }
        : { path: file, entry, sharing: "shared-canonical", readiness: "missing", note: "no custom models; Pi does not create models.json" }
    }
    return { path: file, entry, sharing: "shared-canonical", readiness: blocked(`base-${name.replace(".json", "")}-${entry}`), note: "base entry is not a regular file" }
  }
  const authRef = baseFile("auth.json", facts.auth, true)
  // `{}` is still the ordinary identity (env-provided provider keys keep working), so it does not
  // block; it is reported because a running Pi recreates it as `{}` after a live logout.
  const auth: FileReference = facts.authStoresNothing && authRef.readiness === "ready"
    ? { ...authRef, note: `${authRef.note}; it currently stores no credentials (e.g. signed out); environment-based and extension-owned credentials are separate and have not been verified` }
    : authRef
  const models = baseFile("models.json", facts.models, false)
  const mcpAuth: FileReference = route === "base-agent-dir" && dir !== null
    ? { path: path.join(dir, "mcp-auth.json"), entry: "not-applicable", sharing: "shared-canonical", readiness: "ready", note: "native Pi on the base agent dir; same MCP storage and refresh locks as ordinary sessions" }
    : { path: path.join(privateAgentDir, "mcp-auth.json"), entry: "not-applicable", sharing: "private", readiness: "private", note: "per-profile MCP OAuth; sign in with /mcp login inside the profile session" }

  const values = Object.fromEntries(INHERITED_PREFERENCE_KEYS.map((key) => {
    const own = profile[key]
    const inherited = facts.settings.values[key]
    const value: PreferenceValue = own !== undefined ? { value: own, from: "profile" } : inherited !== undefined && route === "sdk-host" ? { value: inherited, from: "base" } : { value: null, from: "unset" }
    return [key, value]
  })) as Record<InheritedKey, PreferenceValue>

  const providerModules = policy.providerModules.map((declared) => {
    const fact = facts.providerModules.find((m) => m.path === declared.path)
    const readiness: Readiness = declared.path === undefined ? blocked("provider-module-unbound")
      : !fact || fact.kind === "missing" || fact.kind === "dangling"
      ? blocked("provider-module-missing")
      : fact.kind !== "file" && fact.kind !== "symlink"
      ? blocked("provider-module-unreadable")
      : declared.version !== undefined && fact.version !== declared.version
      ? blocked("provider-module-version")
      : "ready"
    return { ...(declared.id === undefined ? {} : { id: declared.id }), path: declared.path ?? null, version: fact?.version ?? null, expected: declared.version ?? null, readiness }
  })

  const runtimeReadiness: Readiness = route !== "sdk-host"
    ? "not-applicable"
    : !policy.package
    ? blocked("pi-package-unbound")
    : !facts.pi || facts.pi.packageName !== PI_PACKAGE_NAME
    ? blocked("pi-package-invalid")
    : facts.pi.node !== "file" && facts.pi.node !== "symlink"
    ? blocked("pi-node-missing")
    : "ready"
  // The version is reported, never a gate (native/versions.ts).
  const piVersion = facts.pi?.version ?? null
  const versionNote = route === "sdk-host" && runtimeReadiness === "ready" ? untestedVersionNote("Pi", piVersion, TESTED_PI_HOST_VERSIONS) : null

  const gates: ReadonlyArray<Readiness> = [
    route === "per-file-links" ? blocked("native-lock-identity") : "ready",
    shared && dir === null ? blocked("base-unresolved") : "ready",
    runtimeReadiness,
    shared ? auth.readiness : "ready",
    shared && models.readiness.startsWith("blocked:") ? models.readiness : "ready",
    ...providerModules.map((m) => m.readiness)
  ]
  const readiness = gates.find((g) => g.startsWith("blocked:") || g === "missing") ?? "ready"

  return {
    status: "resolved",
    harness: "pi",
    identity: policy.identity,
    route,
    experimental: route === "base-agent-dir",
    base: facts.base ? { agentDir: facts.base.agentDir, selectedBy: facts.base.selectedBy } : { agentDir: null, selectedBy: "not-used" },
    privateAgentDir,
    auth,
    models,
    mcpAuth,
    preferences: {
      source: route === "sdk-host" && dir !== null ? path.join(dir, "settings.json") : route === "base-agent-dir" && dir !== null ? path.join(dir, "settings.json") : null,
      sourceState: facts.settings.state,
      mode: route === "sdk-host" ? "snapshot-at-apply" : route === "base-agent-dir" ? "live-from-base" : "profile-only",
      values
    },
    runtime: {
      launcher: route === "sdk-host" ? "generated-sdk-host" : "native-cli",
      packageRoot: policy.package?.root ?? null,
      node: policy.package?.node ?? null,
      version: facts.pi?.version ?? null,
      testedVersions: TESTED_PI_HOST_VERSIONS,
      versionStatus: route === "sdk-host" ? versionStatus(piVersion, TESTED_PI_HOST_VERSIONS) : null
    },
    providerModules,
    readiness,
    limitations: [
      ...(route === "sdk-host" ? LIMITS.sdkHost : route === "base-agent-dir" ? LIMITS.baseAgentDir : route === "isolated" ? LIMITS.isolated : LIMITS.perFileLinks),
      ...(versionNote === null ? [] : [versionNote])
    ],
    credentialContent: "not opened"
  }
}

// ---------------------------------------------------------------------------
// Launch contribution (pure data consumed by the launch module)

/** A literal argument, or a path inside the generation being launched. */
export type LaunchArg = string | { readonly generated: string }
export interface GeneratedFile {
  readonly relative: string
  readonly content: string
}
/** MCP worker contribution as consumed here (paths relative to the generation or absolute). */
export interface PiMcpInput {
  readonly extensions: ReadonlyArray<LaunchArg>
  readonly builtins: ReadonlyArray<"codemode" | "tool-search">
}
export interface PiLaunchInput {
  /** Native `pi` binding (targets.pi) for the native-cli routes. */
  readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
  /** Selected skill ids; linked by the view module at `<generation>/skills/<id>`. */
  readonly skills: ReadonlyArray<string>
  readonly mcp?: PiMcpInput
  /** Profile `settings.pi` (explicit preferences). */
  readonly profilePreferences: PiProfilePreferences & { readonly quietStartup?: boolean | "header" }
  /** Resolved profile prompt text: written to {@link PROFILE_PROMPT_FILE} and appended after Pi's default prompt. */
  readonly prompt?: string
}
export interface PiLaunchContribution {
  readonly executable: string
  /** Arguments placed before user-forwarded arguments. */
  readonly args: ReadonlyArray<LaunchArg>
  readonly env: Readonly<Record<string, string>>
  /** Files written into the replaceable generation. */
  readonly generated: ReadonlyArray<GeneratedFile>
  /** Body of `<private agent dir>/settings.json`; null when the route keeps no private settings. */
  readonly settings: Readonly<Record<string, unknown>> | null
  /**
   * Argument groups appended after `args` (before forwarded arguments) unless the forwarded
   * arguments contain `omitWhen`. Native CLI routes: the profile's MCP `-e` modules, dropped by `--no-mcp`.
   */
  readonly conditionalArgs?: ReadonlyArray<{ readonly omitWhen: string; readonly args: ReadonlyArray<LaunchArg> }>
}

/** `--api-key` -> `apiKey`: the field Pi's parseArgs fills for a built-in option. */
const parsedField = (name: string) => name.replace(/^-+/, "").replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())

/** Host-side refusals, generated from the one Pi inventory (src/launch/native-args/pi.ts). */
const HOST_REFUSALS = {
  refusedOptions: piInventory.options.filter((o) => o.class === "refuse").map((o) => ({ names: [...o.names], field: parsedField(o.names[0]!), reason: o.reason })),
  refusedSubcommands: piInventory.subcommands.filter((s) => s.class === "refuse").flatMap((s) => s.names.map((name) => ({ name, reason: s.reason })))
}

const HARDENED_SETTINGS = {
  packages: [],
  skills: [],
  extensions: [],
  prompts: [],
  themes: [],
  enableInstallTelemetry: false,
  enableAnalytics: false,
  defaultProjectTrust: "never"
} as const

const CURATED_FLAGS = ["--no-skills", "--no-extensions", "--no-mcp", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve"] as const

const refusal = (description: PiContextDescription): PiContextError | null => {
  const readiness = description.readiness
  if (readiness === "ready") return null
  if (readiness === "blocked:native-lock-identity") {
    return new PiContextError({ code: "PI_LOCK_IDENTITY", message: "per-file auth links are refused: Pi 1.4 locks the alias path (realpath:false), losing concurrent updates; use the sdk-host or isolated policy" })
  }
  if (readiness === "missing") {
    const fromEnv = description.base.selectedBy === "env:PI_CODING_AGENT_DIR"
      ? ` (base selected from PI_CODING_AGENT_DIR=${description.base.agentDir}; inside a curated hprof child this is the profile's private dir — bind native.pi.baseAgentDir explicitly)`
      : ""
    return new PiContextError({ code: "PI_BASE_AUTH_MISSING", message: `base auth.json is missing${fromEnv}; sign in with ordinary pi first or choose the isolated identity policy (hprof never creates base identity files)` })
  }
  if (readiness === "blocked:base-unresolved" || readiness.startsWith("blocked:base-")) {
    return new PiContextError({ code: "PI_BASE_UNRESOLVED", message: `Pi base context not usable (${readiness})` })
  }
  if (readiness.startsWith("blocked:pi-")) return new PiContextError({ code: "PI_PACKAGE_UNBOUND", message: `Pi SDK host needs native.pi.package {root, node} (${readiness})` })
  const module = description.providerModules.find((m) => m.readiness === readiness)
  return new PiContextError({ code: "PI_PROVIDER_MODULE", message: `declared Pi provider module${module?.id ? ` '${module.id}'` : ""} not usable (${readiness}); check the local path and expected version` })
}

/** Launch data for a resolved, ready description; refuses (typed) anything not ready. */
export const piLaunchContribution = (description: PiContextDescription, input: PiLaunchInput): Result.Result<PiLaunchContribution, PiContextError> => {
  const error = refusal(description)
  if (error) return Result.fail(error)
  // The readiness gate above rejects every unbound module.
  const providerPaths = description.providerModules.map((m) => m.path!)
  const mcpExtensions = input.mcp?.extensions ?? []
  const skillPath = (id: string) => ({ generated: `skills/${id}` })
  const explicit = Object.fromEntries(INHERITED_PREFERENCE_KEYS.flatMap((k) => (input.profilePreferences[k] !== undefined ? [[k, input.profilePreferences[k]]] : [])))
  const quiet = input.profilePreferences.quietStartup !== undefined ? { quietStartup: input.profilePreferences.quietStartup } : {}
  // Append-only: the profile prompt is Pi's addendum section, never --system-prompt (which drops Pi's
  // default preamble, tool list and rules). Forwarded --append-system-prompt values accumulate after it.
  const promptFiles: ReadonlyArray<GeneratedFile> = input.prompt === undefined ? [] : [{ relative: PROFILE_PROMPT_FILE, content: input.prompt }]
  const promptArgs: ReadonlyArray<LaunchArg> = input.prompt === undefined ? [] : ["--append-system-prompt", { generated: PROFILE_PROMPT_FILE }]

  if (description.route === "sdk-host") {
    const resolvedPrefs = Object.fromEntries(INHERITED_PREFERENCE_KEYS.flatMap((k) => (description.preferences.values[k].value !== null ? [[k, description.preferences.values[k].value]] : [])))
    const config = {
      version: 1,
      piPackage: description.runtime.packageRoot,
      baseAgentDir: description.base.agentDir,
      privateAgentDir: description.privateAgentDir,
      runtimeSettingsDir: path.join(description.privateAgentDir, PI_RUNTIME_SETTINGS_DIRECTORY),
      sessionDir: path.join(description.privateAgentDir, "sessions"),
      skills: input.skills.map((id) => `skills/${id}`),
      extensions: [...providerPaths],
      /** The profile's MCP module(s) and the builtins they need; the host skips both under `--no-mcp`. */
      mcpExtensions: mcpExtensions.map((e) => (typeof e === "string" ? e : e.generated)),
      mcpBuiltins: [...(input.mcp?.builtins ?? [])],
      /** Origin (base | profile) of each requested default, for the host's E8 refusal message. */
      defaults: Object.fromEntries((["defaultProvider", "defaultModel"] as const).flatMap((k) => (description.preferences.values[k].value !== null ? [[k, description.preferences.values[k].from]] : []))),
      ...HOST_REFUSALS
    }
    return Result.succeed({
      executable: description.runtime.node!,
      args: [{ generated: PI_HOST_FILE }, ...promptArgs],
      env: { PI_CODING_AGENT_DIR: description.privateAgentDir },
      generated: [
        { relative: PI_HOST_FILE, content: piHostSource },
        { relative: PI_HOST_CONFIG_FILE, content: `${JSON.stringify(config, null, 2)}\n` },
        ...promptFiles
      ],
      settings: { ...HARDENED_SETTINGS, ...resolvedPrefs, ...quiet }
    })
  }

  const resources: Array<LaunchArg> = [...CURATED_FLAGS]
  for (const id of input.skills) resources.push("--skill", skillPath(id))
  for (const module of providerPaths) resources.push("-e", module)
  // Pi's own --no-mcp only disables builtin:mcp; the profile's servers come from these modules.
  const conditionalArgs = mcpExtensions.length === 0 ? [] : [{ omitWhen: "--no-mcp", args: mcpExtensions.flatMap((module) => ["-e", module]) }]
  const target = { executable: input.target.executable, prefix: [...input.target.prefixArgs] }

  if (description.route === "base-agent-dir") {
    const overrides: Array<string> = []
    if (typeof explicit.defaultModel === "string") {
      if (typeof explicit.defaultProvider === "string") overrides.push("--provider", explicit.defaultProvider)
      overrides.push("--model", explicit.defaultModel)
    }
    if (typeof explicit.defaultThinkingLevel === "string") overrides.push("--thinking", explicit.defaultThinkingLevel)
    if (Array.isArray(explicit.enabledModels)) overrides.push("--models", explicit.enabledModels.join(","))
    return Result.succeed({
      executable: target.executable,
      args: [
        ...target.prefix,
        ...resources,
        "--session-dir", path.join(description.privateAgentDir, "sessions"),
        // Both slots are always occupied: that is what keeps the base SYSTEM.md/APPEND_SYSTEM.md out.
        "--system-prompt", { generated: EMPTY_PROMPT_FILE },
        "--append-system-prompt", { generated: input.prompt === undefined ? EMPTY_PROMPT_FILE : PROFILE_PROMPT_FILE },
        ...overrides
      ],
      env: { PI_CODING_AGENT_DIR: description.base.agentDir! },
      generated: [{ relative: EMPTY_PROMPT_FILE, content: "" }, ...promptFiles],
      settings: null,
      conditionalArgs
    })
  }

  // isolated
  return Result.succeed({
    executable: target.executable,
    args: [...target.prefix, ...resources, ...promptArgs],
    env: { PI_CODING_AGENT_DIR: description.privateAgentDir },
    generated: [...promptFiles],
    settings: { ...HARDENED_SETTINGS, ...explicit, ...quiet },
    conditionalArgs
  })
}
