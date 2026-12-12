/**
 * Codex native context: a private CODEX_HOME (so interactive and exec launches
 * see no user config) that references the base auth.json by an owned per-file
 * link, plus `-c` overlays for allowlisted model/provider preferences.
 *
 * Evidence (docs/implementation/effect-rewrite/native-identity-phase7.md,
 * codex-rs at rust-v0.171.0):
 * - Default store `file` (config/src/types.rs:136-149). `save` resolves a
 *   symlinked auth.json and atomically replaces the TARGET, so links are kept
 *   (login/src/auth/storage.rs:274-295, storage_file.rs:1-32). The commit lock is
 *   `<resolved target>.json.lock`, shared through links (storage_commit.rs:29-43).
 *   Refresh persists by compare-and-save under it (manager.rs:1760-1803).
 * - Keyring entries are keyed by sha256(canonical CODEX_HOME) (storage.rs:307-321),
 *   so keyring/auto identities cannot be shared by another home.
 * - Logout removes `<home>/auth.json` (storage.rs:171-178): in a profile this
 *   unlinks only the reference, and a later profile login writes a private
 *   file, which this module detects and refuses rather than "repairing".
 * - Observed: a private home with the link sends the base credential; the
 *   generated overlays set the model; base AGENTS.md/skills are not loaded.
 *
 * Reads: entry kinds of base/private auth.json (never contents) and allowlisted
 * keys of base config.toml / requirements.toml.
 */
import { Effect, FileSystem, Result, Schema } from "effect"
import * as path from "node:path"
import { isAbsoluteWithoutTraversal } from "../../domain/paths.ts"
import { PROMPT_ARGUMENT_MAX_BYTES } from "../../domain/prompt.ts"
import { checkExecutable } from "../../launch/invocation.ts"
import type { LaunchError } from "../../launch/errors.ts"
import { AbsolutePath, type EntryKind, entryKind, type LaunchArg, Text } from "../pi/context.ts"
import { untestedVersionNote, type VersionStatus, versionStatus } from "../versions.ts"

export const TESTED_CODEX_VERSIONS: ReadonlyArray<string> = ["0.171.0"]
export const CODEX_REQUIREMENTS_FILE = "/etc/codex/requirements.toml"
export const BUILTIN_CODEX_PROVIDERS: ReadonlyArray<string> = ["openai", "oss", "ollama", "lmstudio"]
/** Provider-table fields that carry no secret values (names, URLs, wire options). */
export const INHERITABLE_PROVIDER_FIELDS: ReadonlyArray<string> = [
  "name", "base_url", "env_key", "env_key_instructions", "wire_api", "requires_openai_auth",
  "env_http_headers", "request_max_retries", "stream_max_retries", "stream_idle_timeout_ms"
]
export const CODEX_PREFERENCE_KEYS = ["model", "model_provider", "model_reasoning_effort"] as const
type PreferenceKey = typeof CODEX_PREFERENCE_KEYS[number]

// ---------------------------------------------------------------------------
// Manifest fragments

export const CodexContextPolicy = Schema.Struct({
  identity: Schema.optionalKey(Schema.Literals(["shared", "isolated"]).annotate({ message: "Codex identity must be shared or isolated" })),
  /** The CODEX_HOME ordinary sessions use (default: CODEX_HOME, else ~/.codex). */
  codexHome: Schema.optionalKey(AbsolutePath("Codex codexHome"))
}).annotate({ message: "Codex native context: expected object" })
export type CodexContextPolicy = typeof CodexContextPolicy.Type

export const CodexPreferences = Schema.Struct({
  model: Schema.optionalKey(Text("Codex model")),
  model_provider: Schema.optionalKey(Text("Codex model_provider")),
  model_reasoning_effort: Schema.optionalKey(
    Schema.Literals(["none", "minimal", "low", "medium", "high", "xhigh"]).annotate({ message: "Codex model_reasoning_effort: unsupported level" })
  )
}).annotate({ message: "Codex preferences: expected object" })
export type CodexPreferences = typeof CodexPreferences.Type

export const CodexContextCode = Schema.Literals([
  "CODEX_BASE_UNRESOLVED",
  "CODEX_BASE_AUTH_MISSING",
  "CODEX_KEYRING_PER_HOME",
  "CODEX_CONFIG_UNREADABLE",
  "CODEX_PROVIDER_NOT_INHERITABLE",
  "CODEX_AUTH_REFERENCE_REPLACED",
  "CODEX_PROMPT_TOO_LARGE"
])
export class CodexContextError extends Schema.TaggedError<CodexContextError>()("CodexContextError", {
  code: CodexContextCode,
  message: Schema.String
}) {}

// ---------------------------------------------------------------------------
// Base selection and inspection

export interface CodexEdgeEnv {
  readonly CODEX_HOME?: string | undefined
  readonly HOME?: string | undefined
}
export type CodexBase =
  | { readonly home: string; readonly selectedBy: "manifest" | "env:CODEX_HOME" | "default:~/.codex" }
  | { readonly home: null; readonly selectedBy: "unresolved"; readonly reason: string }

export const selectCodexBase = (policy: CodexContextPolicy, env: CodexEdgeEnv): CodexBase => {
  if (policy.codexHome !== undefined) return { home: policy.codexHome, selectedBy: "manifest" }
  if (env.CODEX_HOME) {
    return isAbsoluteWithoutTraversal(env.CODEX_HOME)
      ? { home: env.CODEX_HOME, selectedBy: "env:CODEX_HOME" }
      : { home: null, selectedBy: "unresolved", reason: "CODEX_HOME is not an absolute path; bind native.codex.codexHome explicitly" }
  }
  return env.HOME && path.isAbsolute(env.HOME)
    ? { home: path.join(env.HOME, ".codex"), selectedBy: "default:~/.codex" }
    : { home: null, selectedBy: "unresolved", reason: "HOME is unavailable; bind native.codex.codexHome explicitly" }
}

type Scalar = string | number | boolean
export interface CodexConfigFacts {
  readonly state: "read" | "missing" | "invalid"
  /** `cli_auth_credentials_store` (absent = file). */
  readonly store: string | null
  readonly preferences: Readonly<Partial<Record<PreferenceKey, string>>>
  /** Table of the selected custom provider: allowlisted fields, and the NAMES of any other fields. */
  readonly provider: { readonly id: string; readonly fields: Readonly<Record<string, Scalar | Readonly<Record<string, string>>>>; readonly otherKeys: ReadonlyArray<string> } | null
}
export interface PrivateAuthFact {
  readonly kind: "missing" | "owned-link" | "other-link" | "regular-file" | "other"
}
export interface CodexContextFacts {
  readonly base: CodexBase | null
  readonly config: CodexConfigFacts
  readonly requirements: { readonly state: "read" | "missing" | "invalid"; readonly store: string | null }
  readonly auth: EntryKind | null
  readonly privateAuth: PrivateAuthFact
}

const parseToml = (text: string): Record<string, unknown> | null => {
  try {
    const value = Bun.TOML.parse(text) as unknown
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}
const singleLine = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !/[\x00-\x1f]/.test(value)

/** Allowlisted extraction of a config.toml; values outside the allowlist never leave this function. */
export const extractCodexConfig = (text: string | null): CodexConfigFacts => {
  if (text === null) return { state: "missing", store: null, preferences: {}, provider: null }
  const doc = parseToml(text)
  if (doc === null) return { state: "invalid", store: null, preferences: {}, provider: null }
  const preferences: Partial<Record<PreferenceKey, string>> = {}
  for (const key of CODEX_PREFERENCE_KEYS) if (singleLine(doc[key])) preferences[key] = doc[key] as string
  const store = singleLine(doc.cli_auth_credentials_store) ? (doc.cli_auth_credentials_store as string) : null
  let provider: CodexConfigFacts["provider"] = null
  const id = preferences.model_provider
  const tables = doc.model_providers
  if (id !== undefined && typeof tables === "object" && tables !== null && Object.hasOwn(tables, id)) {
    const table = (tables as Record<string, unknown>)[id]
    if (typeof table === "object" && table !== null && !Array.isArray(table)) {
      const fields: Record<string, Scalar | Record<string, string>> = {}
      const otherKeys: Array<string> = []
      for (const [key, value] of Object.entries(table)) {
        const headerNames = key === "env_http_headers" && typeof value === "object" && value !== null && !Array.isArray(value) &&
          Object.values(value).every((v) => typeof v === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(v))
        if (INHERITABLE_PROVIDER_FIELDS.includes(key) && (headerNames || (key !== "env_http_headers" && (singleLine(value) || typeof value === "number" || typeof value === "boolean")))) {
          fields[key] = value as Scalar | Record<string, string>
        } else otherKeys.push(key)
      }
      provider = { id, fields, otherKeys: otherKeys.sort() }
    }
  }
  return { state: "read", store, preferences, provider }
}

const readText = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)
  return text._tag === "None" ? null : text.value
})

const privateAuthFact = Effect.fnUntraced(function*(privateHome: string, baseAuth: string | null) {
  const fs = yield* FileSystem.FileSystem
  const file = path.join(privateHome, "auth.json")
  const link = yield* fs.readLink(file).pipe(Effect.option)
  if (link._tag === "Some") return { kind: baseAuth !== null && link.value === baseAuth ? "owned-link" : "other-link" } satisfies PrivateAuthFact
  const kind = yield* entryKind(file)
  return { kind: kind === "missing" ? "missing" : kind === "file" ? "regular-file" : "other" } satisfies PrivateAuthFact
})

export const inspectCodexContext = Effect.fnUntraced(function*(
  policy: CodexContextPolicy,
  env: CodexEdgeEnv,
  privateHome: string,
  options: { readonly requirementsFile?: string } = {}
) {
  const isolated = policy.identity === "isolated"
  const base = isolated ? null : selectCodexBase(policy, env)
  const home = base?.home ?? null
  const config = home ? extractCodexConfig(yield* readText(path.join(home, "config.toml"))) : extractCodexConfig(null)
  const requirementsText = isolated ? null : yield* readText(options.requirementsFile ?? CODEX_REQUIREMENTS_FILE)
  const requirements = requirementsText === null
    ? { state: "missing" as const, store: null }
    : (() => {
      const r = extractCodexConfig(requirementsText)
      return { state: r.state, store: r.store }
    })()
  const baseAuth = home ? path.join(home, "auth.json") : null
  const auth = baseAuth ? yield* entryKind(baseAuth) : null
  const privateAuth = yield* privateAuthFact(privateHome, isolated ? null : baseAuth)
  return { base, config, requirements, auth, privateAuth } satisfies CodexContextFacts
})

// ---------------------------------------------------------------------------
// Plan section (pure)

export type Readiness = "ready" | "missing" | "private" | `blocked:${string}`
export interface CodexContextDescription {
  readonly status: "resolved"
  readonly harness: "codex"
  readonly identity: "shared" | "isolated"
  readonly route: "private-home-file-link" | "isolated"
  readonly base: { readonly home: string | null; readonly selectedBy: string }
  readonly privateHome: string
  readonly auth: {
    readonly store: string
    readonly source: string | null
    readonly entry: EntryKind | "not-applicable"
    /** The owned per-file reference inside the private home. */
    readonly reference: { readonly path: string; readonly target: string | null; readonly state: PrivateAuthFact["kind"] } | null
    readonly sharing: "shared-file-link" | "private"
    readonly readiness: Readiness
  }
  readonly preferences: {
    readonly source: string | null
    readonly sourceState: CodexConfigFacts["state"] | "not-used"
    readonly values: Readonly<Record<PreferenceKey, { readonly value: string | null; readonly from: "profile" | "base" | "unset" }>>
    readonly provider: { readonly id: string; readonly inherited: boolean; readonly otherKeys: ReadonlyArray<string> } | null
  }
  readonly version: { readonly value: string | null; readonly tested: ReadonlyArray<string>; readonly status: VersionStatus }
  readonly selection: "degraded"
  readonly modelVisibleSkills: "profile-references"
  readonly projectInstructions: "not-injected"
  readonly readiness: Readiness
  readonly limitations: ReadonlyArray<string>
  readonly credentialContent: "not opened"
}

const LIMITS_SHARED = [
  "Shared sign-in through an owned auth.json link (file store only): login, logout and refresh started from a profile replace the shared base document for every sharer.",
  "Logout inside a profile unlinks only the reference; a later profile login writes a private auth.json. hprof detects that and refuses instead of deleting or relinking it.",
  "Concurrent refresh safety is source-verified (commit lock follows the link; refresh is compare-and-save); the per-home auth.lock is not shared and no concurrent-refresh execution test was run.",
  "Default model skill context is limited to operator-selected canonical references: automatic skill instructions and bundled skills are disabled, and project_doc_max_bytes=0 suppresses automatic AGENTS.md injection. Native discovery/explicit $skill invocations and trusted project MCP configuration are not an exact allowlist; this is not tool revocation.",
  "Model/provider preferences are a snapshot of allowlisted base config.toml keys taken at apply time and passed as -c overlays.",
  "Managed (MDM) requirements other than /etc/codex/requirements.toml are not checked."
]
const LIMITS_ISOLATED = [
  "Isolated identity: a private CODEX_HOME with no reference to the base auth.json (fresh sign-in inside the profile).",
  "Default skill context uses selected references only; automatic skill catalogs, bundled skills and project instructions are suppressed. Explicit native skill discovery/invocation remains available."
]
const blocked = (reason: string): Readiness => `blocked:${reason}`

export const describeCodexContext = (
  policy: CodexContextPolicy,
  facts: CodexContextFacts,
  profile: CodexPreferences,
  privateHome: string,
  version: string | null
): CodexContextDescription => {
  const isolated = policy.identity === "isolated"
  const home = facts.base?.home ?? null
  const store = facts.requirements.store ?? facts.config.store ?? "file"
  const values = Object.fromEntries(CODEX_PREFERENCE_KEYS.map((key) => {
    const own = profile[key]
    const inherited = isolated ? undefined : facts.config.preferences[key]
    return [key, own !== undefined ? { value: own, from: "profile" } : inherited !== undefined ? { value: inherited, from: "base" } : { value: null, from: "unset" }]
  })) as CodexContextDescription["preferences"]["values"]
  const providerId = values.model_provider.value
  const providerTable = !isolated && facts.config.provider !== null && facts.config.provider.id === providerId ? facts.config.provider : null
  const providerBlocked = !isolated && values.model_provider.from === "base" && providerTable !== null && providerTable.otherKeys.length > 0
  const baseAuth = home ? path.join(home, "auth.json") : null

  const authReadiness: Readiness = isolated
    ? "private"
    : facts.auth === "file" || facts.auth === "symlink"
    ? "ready"
    : facts.auth === "missing" || facts.auth === "dangling"
    ? "missing"
    : blocked("codex-base-auth-not-a-file")
  // The version is reported, never a gate (native/versions.ts).
  const versionNote = untestedVersionNote("Codex", version, TESTED_CODEX_VERSIONS)
  const gates: ReadonlyArray<Readiness> = isolated
    ? [facts.privateAuth.kind === "other-link" ? blocked("codex-auth-reference-replaced") : "ready"]
    : [
      home === null ? blocked("codex-base-unresolved") : "ready",
      facts.config.state === "invalid" || facts.requirements.state === "invalid" ? blocked("codex-config-unreadable") : "ready",
      store !== "file" ? blocked("codex-keyring-per-home") : "ready",
      facts.privateAuth.kind === "regular-file" || facts.privateAuth.kind === "other-link" || facts.privateAuth.kind === "other"
        ? blocked("codex-auth-reference-replaced")
        : "ready",
      authReadiness,
      providerBlocked ? blocked("codex-provider-not-inheritable") : "ready"
    ]
  const readiness = gates.find((g) => g.startsWith("blocked:") || g === "missing") ?? "ready"

  return {
    status: "resolved",
    harness: "codex",
    identity: isolated ? "isolated" : "shared",
    route: isolated ? "isolated" : "private-home-file-link",
    base: { home: isolated ? null : home, selectedBy: isolated ? "not-used" : facts.base?.selectedBy ?? "unresolved" },
    privateHome,
    auth: {
      store,
      source: isolated ? null : baseAuth,
      entry: facts.auth ?? "not-applicable",
      reference: isolated ? null : { path: path.join(privateHome, "auth.json"), target: baseAuth, state: facts.privateAuth.kind },
      sharing: isolated ? "private" : "shared-file-link",
      readiness: authReadiness
    },
    preferences: {
      source: isolated || home === null ? null : path.join(home, "config.toml"),
      sourceState: isolated ? "not-used" : facts.config.state,
      values,
      provider: providerId === null || BUILTIN_CODEX_PROVIDERS.includes(providerId) || isolated
        ? null
        : { id: providerId, inherited: providerTable !== null && !providerBlocked, otherKeys: providerTable?.otherKeys ?? [] }
    },
    version: { value: version, tested: TESTED_CODEX_VERSIONS, status: versionStatus(version, TESTED_CODEX_VERSIONS) },
    selection: "degraded",
    modelVisibleSkills: "profile-references",
    projectInstructions: "not-injected",
    readiness,
    limitations: [...(isolated ? LIMITS_ISOLATED : LIMITS_SHARED), ...(versionNote === null ? [] : [versionNote])],
    credentialContent: "not opened"
  }
}

// ---------------------------------------------------------------------------
// Launch contribution (pure data)

/** TOML basic string (JSON escapes are valid TOML escapes for these values). */
const tomlString = (value: string): string => JSON.stringify(value)
const tomlValue = (value: Scalar | Readonly<Record<string, string>>): string =>
  typeof value === "string"
    ? tomlString(value)
    : typeof value === "object"
    ? `{ ${Object.entries(value).map(([k, v]) => `${tomlString(k)} = ${tomlString(v)}`).join(", ")} }`
    : String(value)

export interface CodexMcpInput {
  /** `-c mcp_servers.<name>=<inline table>` pairs from the MCP renderer (no --ignore-user-config needed in a private home). */
  readonly overlays: ReadonlyArray<string>
  readonly envNames: ReadonlyArray<string>
}
export interface CodexLaunchContribution {
  readonly executable: string
  readonly args: ReadonlyArray<LaunchArg>
  readonly env: Readonly<Record<string, string>>
  readonly envNames: ReadonlyArray<string>
  /** CODEX_HOME for the child (always the private home). */
  readonly rootValue: string
  /** Owned native references inside the private home: views create/verify/unlink the link only. */
  readonly nativeLinks: ReadonlyArray<{ readonly relative: string; readonly target: string }>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
}

const refusal = (readiness: Readiness): CodexContextError | null => {
  switch (readiness) {
    case "ready":
      return null
    case "missing":
      return new CodexContextError({ code: "CODEX_BASE_AUTH_MISSING", message: "base Codex auth.json is missing; sign in with ordinary codex first (file store) or choose the isolated identity policy (hprof never creates identity files)" })
    case "blocked:codex-keyring-per-home":
      return new CodexContextError({ code: "CODEX_KEYRING_PER_HOME", message: "base Codex credentials store is keyring/auto/ephemeral; keyring entries are keyed per CODEX_HOME, so a profile cannot share them; use the file store or the isolated identity policy" })
    case "blocked:codex-auth-reference-replaced":
      return new CodexContextError({ code: "CODEX_AUTH_REFERENCE_REPLACED", message: "the profile's auth.json is no longer hprof's link to the base (a login/logout inside the profile replaced it); hprof will not delete it: move it away to rejoin the shared identity, or choose the isolated policy" })
    case "blocked:codex-provider-not-inheritable":
      return new CodexContextError({ code: "CODEX_PROVIDER_NOT_INHERITABLE", message: "the base model provider table has fields hprof does not copy (names in plan nativeContext.preferences.provider.otherKeys); set settings.codex.model_provider explicitly or remove those fields" })
    case "blocked:codex-config-unreadable":
      return new CodexContextError({ code: "CODEX_CONFIG_UNREADABLE", message: "base Codex config.toml or requirements.toml is not valid TOML (contents not logged)" })
    default:
      return new CodexContextError({ code: "CODEX_BASE_UNRESOLVED", message: `Codex base home not usable (${readiness})` })
  }
}

export const codexLaunchContribution = (
  description: CodexContextDescription,
  facts: Pick<CodexContextFacts, "config">,
  input: {
    readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
    /** Canonical SKILL.md directories of the selected skills (reference text; Codex has no skill allowlist). */
    readonly skills: ReadonlyArray<{ readonly id: string; readonly path: string }>
    readonly mcp?: CodexMcpInput
    /** Resolved profile prompt text: first in the developer_instructions overlay, before the skill references. */
    readonly prompt?: string
    /** Host the child runs on (injectable for tests). */
    readonly platform?: NodeJS.Platform
  }
): Result.Result<CodexLaunchContribution, CodexContextError | LaunchError> => {
  // Before readiness: a shim's `--version` read fails too, and "version unverified" would hide the cause.
  const shim = checkExecutable(input.target.executable, input.platform ?? process.platform)
  if (Result.isFailure(shim)) return Result.fail(shim.failure)
  const error = refusal(description.readiness)
  if (error) return Result.fail(error)
  const overlays: Array<string> = [
    "-c", "skills.include_instructions=false",
    "-c", "skills.bundled.enabled=false",
    "-c", "project_doc_max_bytes=0"
  ]
  const shared = description.route === "private-home-file-link"
  if (shared) overlays.push("-c", `cli_auth_credentials_store=${tomlString("file")}`)
  for (const key of CODEX_PREFERENCE_KEYS) {
    const value = description.preferences.values[key].value
    if (value !== null) overlays.push("-c", `${key}=${tomlString(value)}`)
  }
  const envNames: Array<string> = [...(input.mcp?.envNames ?? [])]
  const provider = description.preferences.provider
  if (shared && provider?.inherited && facts.config.provider !== null) {
    const fields = facts.config.provider.fields
    overlays.push("-c", `model_providers.${provider.id}={ ${Object.entries(fields).map(([k, v]) => `${k} = ${tomlValue(v)}`).join(", ")} }`)
    if (typeof fields.env_key === "string") envNames.push(fields.env_key)
    const headers = fields.env_http_headers
    if (typeof headers === "object") envNames.push(...Object.values(headers))
  }
  // One overlay: Codex applies -c overrides last-wins, so the profile prompt and the skill references
  // share it (prompt first), and a forwarded developer_instructions is merged after both at launch.
  const instructions = [
    ...(input.prompt === undefined ? [] : [input.prompt]),
    ...(input.skills.length === 0 ? [] : [
      `Operator-selected canonical skill references: ${input.skills.map((s) => JSON.stringify(path.join(s.path, "SKILL.md"))).join(", ")}. Read the selected SKILL.md when relevant and resolve its relative references from its directory. Automatic ambient skill catalogs and project instructions are disabled. Explicit native skill invocations remain available; this is not a security boundary or native discovery allowlist.`
    ])
  ]
  if (instructions.length > 0) {
    // Well-formed by construction: the prompt is validated at plan time and paths are JSON-escaped.
    const overlay = `developer_instructions=${tomlString(instructions.join("\n\n"))!}`
    if (Buffer.byteLength(overlay, "utf8") > PROMPT_ARGUMENT_MAX_BYTES) {
      return Result.fail(new CodexContextError({
        code: "CODEX_PROMPT_TOO_LARGE",
        message: `the developer_instructions overlay (profile prompt and skill references, TOML-escaped) exceeds ${PROMPT_ARGUMENT_MAX_BYTES} bytes, the limit for one Codex argument; shorten the profile prompt`
      }))
    }
    overlays.push("-c", overlay)
  }
  return Result.succeed({
    executable: input.target.executable,
    args: [...input.target.prefixArgs, ...overlays, ...(input.mcp?.overlays ?? [])],
    env: {},
    envNames: [...new Set(envNames)],
    rootValue: description.privateHome,
    nativeLinks: shared && description.auth.source !== null ? [{ relative: "auth.json", target: description.auth.source }] : [],
    generated: []
  })
}
