/**
 * Claude Code native context: keep the user's own sign-in while curating a
 * profile per invocation.
 *
 * Evidence (docs/implementation/effect-rewrite/native-identity-phase7.md):
 * - The macOS Keychain service is `Claude Code-credentials`, plus
 *   `-<sha256(configDir)[0:8]>` whenever CLAUDE_CONFIG_DIR is set at all.
 *   configDir = (CLAUDE_CONFIG_DIR ?? ~/.claude).normalize("NFC"); OAuth refresh
 *   locks that config dir (2.1.74 cli.js:9, :2652, :6946; observed on
 *   2.1.74/2.1.178/2.1.333 through a fake `security`).
 * - `--setting-sources '' --settings <gen> --plugin-dir <generation>
 *   --strict-mcp-config` drops user/project CLAUDE.md, skills, agents, commands
 *   and settings, loads the generation's skills as plugin skills and keeps the
 *   ordinary Keychain item (same versions, observed).
 *
 * Routes:
 * - `shared-native-root` (default): CLAUDE_CONFIG_DIR is reproduced exactly as
 *   the ordinary environment has it, unset stays unset.
 * - `isolated`: a private CLAUDE_CONFIG_DIR, i.e. a fresh, hashed Keychain item.
 *
 * Nothing here reads the Keychain or `.credentials.json`; base settings.json
 * is read only for key NAMES (identity-bearing keys) and the `model` value.
 */
import { Effect, FileSystem, Result, Schema } from "effect"
import { createHash } from "node:crypto"
import * as path from "node:path"
import { isAbsoluteWithoutTraversal } from "../../domain/paths.ts"
import { PROMPT_ARGUMENT_MAX_BYTES } from "../../domain/prompt.ts"
import { AbsolutePath, type EntryKind, entryKind, type LaunchArg, Text } from "../pi/context.ts"
import { atLeast, untestedVersionNote, type VersionStatus, versionStatus } from "../versions.ts"

export const TESTED_CLAUDE_VERSIONS: ReadonlyArray<string> = ["2.1.74", "2.1.178", "2.1.333", "2.1.337", "2.1.339"]
/** Qualified against captured model requests, not merely the init command registry. */
export const PROFILE_SKILL_CONTEXT_VERSIONS: ReadonlyArray<string> = ["2.1.333", "2.1.337", "2.1.339"]
/** First version with the profile-only controls; newer and unreadable versions get them too. */
const PROFILE_SKILL_CONTEXT_SINCE = "2.1.333"
export const CLAUDE_BUILTIN_PLUGINS: ReadonlyArray<string> = ["cc-plugin-agents-md", "cc-plugin-privacy", "cc-plugin-plugin-authoring", "cc-plugin-verbs"]
/** Settings keys that select or produce credentials; `--setting-sources ''` would silently drop them. */
export const CLAUDE_IDENTITY_KEYS: ReadonlyArray<string> = [
  "apiKeyHelper",
  "awsAuthRefresh",
  "awsCredentialExport",
  "gcpAuthRefresh",
  "forceLoginMethod",
  "forceLoginOrgUUID"
]
/** `env` names in user settings that select a provider, endpoint or credential. */
export const CLAUDE_IDENTITY_ENV = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH|CLAUDE_CONFIG_DIR$|AWS_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX_|AZURE_|ANTHROPIC$)/

export const CLAUDE_PLUGIN_MANIFEST = ".claude-plugin/plugin.json"
export const CLAUDE_SETTINGS_FILE = "settings.json"

// ---------------------------------------------------------------------------
// Manifest fragments

export const ClaudeContextPolicy = Schema.Struct({
  /** Explicit user default; false preserves Claude's normal permission prompts. Profiles can override it. */
  dangerouslySkipPermissions: Schema.optionalKey(Schema.Boolean),
  identity: Schema.optionalKey(Schema.Literals(["shared", "isolated"]).annotate({ message: "Claude identity must be shared or isolated" })),
  /** The CLAUDE_CONFIG_DIR value ordinary sessions use, when they set one. */
  configDir: Schema.optionalKey(AbsolutePath("Claude configDir"))
}).annotate({ message: "Claude native context: expected object" })
export type ClaudeContextPolicy = typeof ClaudeContextPolicy.Type

export const ClaudePreferences = Schema.Struct({
  model: Schema.optionalKey(Text("Claude model"))
}).annotate({ message: "Claude preferences: expected object" })
export type ClaudePreferences = typeof ClaudePreferences.Type

export const ClaudeContextCode = Schema.Literals([
  "CLAUDE_BASE_UNRESOLVED",
  "CLAUDE_IDENTITY_IN_USER_SETTINGS",
  "CLAUDE_USER_SETTINGS_UNREADABLE",
  "CLAUDE_CONFIG_DIR_DIFFERS",
  "CLAUDE_PROMPT_TOO_LARGE"
])
export class ClaudeContextError extends Schema.TaggedError<ClaudeContextError>()("ClaudeContextError", {
  code: ClaudeContextCode,
  message: Schema.String
}) {}

// ---------------------------------------------------------------------------
// Base selection (pure) and inspection (effectful)

export interface ClaudeEdgeEnv {
  readonly CLAUDE_CONFIG_DIR?: string | undefined
  readonly HOME?: string | undefined
}
export type ClaudeBase =
  | { readonly configDir: string; readonly rootSetting: "unset" | "set"; readonly selectedBy: "manifest" | "env:CLAUDE_CONFIG_DIR" | "default:~/.claude" }
  | {
    readonly configDir: string
    /** The explicit binding would change the ordinary root decision (another Keychain item). */
    readonly rootSetting: "differs"
    readonly selectedBy: "manifest"
    readonly ordinary: { readonly configDir: string; readonly rootSetting: "unset" | "set" }
  }
  | { readonly configDir: null; readonly rootSetting: "unresolved"; readonly selectedBy: "unresolved"; readonly reason: string }

/** The ordinary sessions' decision: CLAUDE_CONFIG_DIR exactly as set, else unset with ~/.claude. */
const ordinaryClaudeRoot = (env: ClaudeEdgeEnv): { readonly configDir: string; readonly rootSetting: "unset" | "set" } | { readonly reason: string } => {
  if (env.CLAUDE_CONFIG_DIR !== undefined && env.CLAUDE_CONFIG_DIR !== "") {
    return isAbsoluteWithoutTraversal(env.CLAUDE_CONFIG_DIR)
      ? { configDir: env.CLAUDE_CONFIG_DIR, rootSetting: "set" }
      : { reason: "CLAUDE_CONFIG_DIR is not an absolute path; bind native.claude.configDir explicitly" }
  }
  return env.HOME && path.isAbsolute(env.HOME)
    ? { configDir: path.join(env.HOME, ".claude"), rootSetting: "unset" }
    : { reason: "HOME is unavailable; bind native.claude.configDir explicitly" }
}

/**
 * Shared identity keeps the ordinary root decision. An explicit binding is accepted only when it
 * reproduces it: ordinary unset + binding lexically equal (NFC) to ~/.claude → stays unset; ordinary
 * set to X + binding exactly X (NFC; Claude hashes the exact string) → set X. Anything else would
 * select another Keychain item and is reported as `differs`.
 */
export const selectClaudeBase = (policy: ClaudeContextPolicy, env: ClaudeEdgeEnv): ClaudeBase => {
  const ordinary = ordinaryClaudeRoot(env)
  if ("reason" in ordinary) return { configDir: null, rootSetting: "unresolved", selectedBy: "unresolved", reason: ordinary.reason }
  if (policy.configDir === undefined) {
    return { ...ordinary, selectedBy: ordinary.rootSetting === "set" ? "env:CLAUDE_CONFIG_DIR" : "default:~/.claude" }
  }
  const nfc = (value: string) => value.normalize("NFC")
  const reproduces = ordinary.rootSetting === "unset"
    ? nfc(path.normalize(policy.configDir)) === nfc(path.normalize(ordinary.configDir))
    : nfc(policy.configDir) === nfc(ordinary.configDir)
  return reproduces
    ? { configDir: ordinary.configDir, rootSetting: ordinary.rootSetting, selectedBy: "manifest" }
    : { configDir: policy.configDir, rootSetting: "differs", selectedBy: "manifest", ordinary }
}

/** Keychain service Claude derives for a config dir (a name, not a secret). */
export const claudeKeychainService = (configDir: string, rootSetting: "unset" | "set"): string =>
  rootSetting === "unset"
    ? "Claude Code-credentials"
    : `Claude Code-credentials-${createHash("sha256").update(configDir.normalize("NFC")).digest("hex").slice(0, 8)}`

export interface ClaudeContextFacts {
  readonly base: ClaudeBase | null
  readonly settings: {
    readonly state: "read" | "missing" | "invalid" | "not-used"
    readonly identityKeys: ReadonlyArray<string>
    readonly model: string | null
  }
  readonly credentialsFile: EntryKind | null
}

/** Base settings.json: identity-bearing key NAMES and the `model` string only. */
const readClaudeSettings = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(file).pipe(Effect.option)
  if (text._tag === "None") return { state: "missing" as const, identityKeys: [], model: null }
  let parsed: unknown
  try {
    parsed = JSON.parse(text.value.replace(/^\uFEFF/, ""))
  } catch {
    return { state: "invalid" as const, identityKeys: [], model: null }
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state: "invalid" as const, identityKeys: [], model: null }
  const record = parsed as Record<string, unknown>
  const keys = CLAUDE_IDENTITY_KEYS.filter((key) => Object.hasOwn(record, key))
  const env = record.env
  const envKeys = typeof env === "object" && env !== null && !Array.isArray(env)
    ? Object.keys(env).filter((name) => CLAUDE_IDENTITY_ENV.test(name)).map((name) => `env.${name}`)
    : []
  const model = typeof record.model === "string" && record.model.trim() !== "" && !/[\x00-\x1f]/.test(record.model) ? record.model : null
  return { state: "read" as const, identityKeys: [...keys, ...envKeys].sort(), model }
})

export const inspectClaudeContext = Effect.fnUntraced(function*(policy: ClaudeContextPolicy, env: ClaudeEdgeEnv) {
  if (policy.identity === "isolated") {
    return { base: null, settings: { state: "not-used", identityKeys: [], model: null }, credentialsFile: null } satisfies ClaudeContextFacts
  }
  const base = selectClaudeBase(policy, env)
  if (base.configDir === null) return { base, settings: { state: "not-used", identityKeys: [], model: null }, credentialsFile: null } satisfies ClaudeContextFacts
  const settings = yield* readClaudeSettings(path.join(base.configDir, "settings.json"))
  const credentialsFile = yield* entryKind(path.join(base.configDir, ".credentials.json"))
  return { base, settings, credentialsFile } satisfies ClaudeContextFacts
})

// ---------------------------------------------------------------------------
// Plan section (pure)

export type Readiness = "ready" | "not-checked" | "private" | `blocked:${string}`
export interface ClaudeContextDescription {
  readonly status: "resolved"
  readonly harness: "claude"
  readonly identity: "shared" | "isolated"
  readonly route: "shared-native-root" | "isolated"
  readonly dangerouslySkipPermissions: boolean
  readonly base: {
    readonly configDir: string | null
    /** How the launch sets CLAUDE_CONFIG_DIR: `unset` must stay unset; `set` passes the identical string. */
    readonly rootSetting: "unset" | "set" | "differs" | "private" | "unresolved"
    /** Present when an explicit binding differs: the ordinary sessions' Keychain item. */
    readonly ordinaryKeychainService?: string
    readonly selectedBy: string
  }
  readonly privateConfigDir: string
  readonly auth: {
    readonly backend: string
    readonly keychainService: string | null
    readonly credentialsFile: string | null
    readonly credentialsFileEntry: EntryKind | "not-applicable"
    readonly sharing: "shared-native" | "private"
    /** hprof never reads the Keychain or credential files, so shared sign-in is `not-checked`. */
    readonly readiness: Readiness
  }
  readonly settings: {
    readonly source: string | null
    readonly sourceState: ClaudeContextFacts["settings"]["state"]
    readonly identityKeys: ReadonlyArray<string>
    readonly model: { readonly value: string | null; readonly from: "profile" | "base" | "unset" }
  }
  readonly version: { readonly value: string | null; readonly tested: ReadonlyArray<string>; readonly status: VersionStatus }
  readonly selection: "degraded"
  /** Default model advertisement is distinct from explicitly invoked native CLI commands. */
  readonly modelVisibleSkills: "profile-only" | "native-defaults"
  readonly readiness: Readiness
  readonly limitations: ReadonlyArray<string>
  readonly credentialContent: "not opened"
}

const LIMITS_SHARED = [
  "Shared sign-in: hprof never sets CLAUDE_CONFIG_DIR differently from ordinary sessions (setting it at all selects another Keychain item). /login, /logout and token refresh in a profile affect every ordinary session.",
  "Native state is shared, not private: history, projects, todos, ~/.claude.json and transcripts stay under the base config dir.",
  "User, project and local settings files are not loaded (--setting-sources ''); profile settings come only from the generated settings.json. Managed policy settings still apply.",
  "Native command isolation is not provided: explicit built-in user commands remain available. Managed settings/hooks remain enforced; claude.ai connectors and --resume are not verified.",
  "Without a profile model, the base settings.json `model` is read at each launch and passed as ANTHROPIC_MODEL (a forwarded --model still wins); it is not stored in the profile's settings.",
  "Refresh locking is source-verified on 2.1.74 only; Keychain naming was observed identical on 2.1.178 and 2.1.333."
]
const LIMITS_ISOLATED = [
  "Isolated identity: a private CLAUDE_CONFIG_DIR selects its own Keychain item (fresh sign-in inside the profile); nothing from the base config is referenced.",
  "Native command isolation is not provided: explicit built-in user commands remain available."
]

const blocked = (reason: string): Readiness => `blocked:${reason}`

export const describeClaudeContext = (
  policy: ClaudeContextPolicy,
  facts: ClaudeContextFacts,
  profile: ClaudePreferences,
  privateConfigDir: string,
  version: string | null
): ClaudeContextDescription => {
  const isolated = policy.identity === "isolated"
  const base = facts.base
  const configDir = base?.configDir ?? null
  const model = profile.model !== undefined
    ? { value: profile.model, from: "profile" as const }
    : !isolated && facts.settings.model !== null
    ? { value: facts.settings.model, from: "base" as const }
    : { value: null, from: "unset" as const }
  // The version is reported, never a gate (native/versions.ts).
  const profileOnly = version === null || atLeast(version, PROFILE_SKILL_CONTEXT_SINCE)
  const versionNote = untestedVersionNote("Claude Code", version, TESTED_CLAUDE_VERSIONS)
  const gates: ReadonlyArray<Readiness> = isolated
    ? []
    : [
      configDir === null ? blocked("claude-base-unresolved") : "ready",
      base?.rootSetting === "differs" ? blocked("claude-config-dir-differs-from-ordinary") : "ready",
      facts.settings.state === "invalid" ? blocked("claude-user-settings-unreadable") : "ready",
      facts.settings.identityKeys.length > 0 ? blocked("claude-identity-in-user-settings") : "ready"
    ]
  const readiness = gates.find((g) => g.startsWith("blocked:")) ?? "ready"
  const rootSetting = isolated ? "private" : base?.rootSetting ?? "unresolved"
  return {
    status: "resolved",
    harness: "claude",
    identity: isolated ? "isolated" : "shared",
    route: isolated ? "isolated" : "shared-native-root",
    dangerouslySkipPermissions: policy.dangerouslySkipPermissions === true,
    base: {
      configDir: isolated ? null : configDir,
      rootSetting,
      selectedBy: isolated ? "not-used" : base?.selectedBy ?? "unresolved",
      ...(base?.rootSetting === "differs" ? { ordinaryKeychainService: claudeKeychainService(base.ordinary.configDir, base.ordinary.rootSetting) } : {})
    },
    privateConfigDir,
    auth: isolated
      ? {
        backend: "macOS Keychain (item keyed to the private config dir) or <private>/.credentials.json",
        keychainService: claudeKeychainService(privateConfigDir, "set"),
        credentialsFile: path.join(privateConfigDir, ".credentials.json"),
        credentialsFileEntry: "not-applicable",
        sharing: "private",
        readiness: "private"
      }
      : {
        backend: "macOS Keychain, else <config dir>/.credentials.json (Linux/Windows/macOS fallback)",
        // The item this launch would use; a differing binding would set CLAUDE_CONFIG_DIR (hashed item).
        keychainService: configDir === null || base === null || base.rootSetting === "unresolved"
          ? null
          : claudeKeychainService(configDir, base.rootSetting === "differs" ? "set" : base.rootSetting),
        credentialsFile: configDir !== null ? path.join(configDir, ".credentials.json") : null,
        credentialsFileEntry: facts.credentialsFile ?? "not-applicable",
        sharing: "shared-native",
        readiness: "not-checked"
      },
    settings: {
      source: isolated || configDir === null ? null : path.join(configDir, "settings.json"),
      sourceState: facts.settings.state,
      identityKeys: facts.settings.identityKeys,
      model
    },
    version: { value: version, tested: TESTED_CLAUDE_VERSIONS, status: versionStatus(version, TESTED_CLAUDE_VERSIONS) },
    selection: "degraded",
    modelVisibleSkills: profileOnly ? "profile-only" : "native-defaults",
    readiness,
    limitations: [
      ...(policy.dangerouslySkipPermissions === true ? ["User opted into --dangerously-skip-permissions by default: native tool permission prompts are bypassed. Use only for trusted work; managed policy is not disabled."] : []),
      ...(isolated ? LIMITS_ISOLATED : LIMITS_SHARED),
      profileOnly
        ? "Default model-visible skill catalog is profile-only: bundled skills and auto-memory disabled, known built-in plugins disabled, Skill(doctor) denied. Explicit user /doctor remains native; this is not an exact native command allowlist. No --bare or --safe-mode; native sign-in unchanged. Mandatory managed policy is not overridden."
        : "Default native skill catalog is not narrowed: built-in skills/plugins may be advertised; this version lacks the qualified profile-only model-context controls.",
      ...(versionNote === null ? [] : [versionNote])
    ],
    credentialContent: "not opened"
  }
}

// ---------------------------------------------------------------------------
// Launch contribution (pure data)

export interface ClaudeMcpInput {
  /** From the MCP renderer, e.g. ["--mcp-config", {generated}, "--strict-mcp-config"]. */
  readonly args: ReadonlyArray<LaunchArg>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  readonly envNames: ReadonlyArray<string>
}
export interface ClaudeLaunchContribution {
  readonly executable: string
  readonly args: ReadonlyArray<LaunchArg>
  readonly env: Readonly<Record<string, string>>
  readonly envNames: ReadonlyArray<string>
  /** CLAUDE_CONFIG_DIR for the child: a string sets it, null means it must NOT be set (ordinary default). */
  readonly rootValue: string | null
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  /** Body of the generation's settings.json (passed with --settings). */
  readonly settings: Readonly<Record<string, unknown>>
}

const refusal = (description: ClaudeContextDescription): ClaudeContextError | null => {
  const readiness = description.readiness
  switch (readiness) {
    case "ready":
      return null
    case "blocked:claude-config-dir-differs-from-ordinary":
      return new ClaudeContextError({
        code: "CLAUDE_CONFIG_DIR_DIFFERS",
        message: `native.claude.configDir would select Keychain item "${description.auth.keychainService}" but ordinary sessions use "${description.base.ordinaryKeychainService}"; bind exactly what ordinary sessions use (omit it, or the exact CLAUDE_CONFIG_DIR value) or choose the isolated identity policy`
      })
    case "blocked:claude-identity-in-user-settings":
      return new ClaudeContextError({
        code: "CLAUDE_IDENTITY_IN_USER_SETTINGS",
        message: "base Claude settings.json holds identity settings (see plan nativeContext.settings.identityKeys) that a curated launch would drop; move them to the environment/target env names or choose the isolated identity policy"
      })
    case "blocked:claude-user-settings-unreadable":
      return new ClaudeContextError({ code: "CLAUDE_USER_SETTINGS_UNREADABLE", message: "base Claude settings.json is not a JSON object (contents not logged); cannot verify identity settings" })
    default:
      return new ClaudeContextError({ code: "CLAUDE_BASE_UNRESOLVED", message: `Claude base config dir unresolved (${readiness})` })
  }
}

export const claudeLaunchContribution = (
  description: ClaudeContextDescription,
  input: {
    readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
    readonly profileId: string
    readonly mcp?: ClaudeMcpInput
    /** Resolved profile prompt text: one inline --append-system-prompt after Claude Code's default prompt. */
    readonly prompt?: string
  }
): Result.Result<ClaudeLaunchContribution, ClaudeContextError> => {
  const error = refusal(description)
  if (error) return Result.fail(error)
  if (input.prompt !== undefined && Buffer.byteLength(input.prompt, "utf8") > PROMPT_ARGUMENT_MAX_BYTES) {
    return Result.fail(new ClaudeContextError({
      code: "CLAUDE_PROMPT_TOO_LARGE",
      message: `the profile prompt exceeds ${PROMPT_ARGUMENT_MAX_BYTES} UTF-8 bytes, the limit for one Claude Code argument; shorten it`
    }))
  }
  const mcp = input.mcp ?? { args: ["--strict-mcp-config"], generated: [], envNames: [] }
  const profileOnly = description.modelVisibleSkills === "profile-only"
  const settings = {
    permissions: { additionalDirectories: [], ...(profileOnly ? { deny: ["Skill(doctor)"] } : {}) },
    ...(profileOnly ? { enabledPlugins: Object.fromEntries(CLAUDE_BUILTIN_PLUGINS.map((name) => [`${name}@builtin`, false])) } : {}),
    // Only a profile-declared model is part of the profile's settings. The base model is read at each
    // launch and supplied as ANTHROPIC_MODEL (launch/contributor.ts), so a base `/model` change never
    // alters the profile's owned settings or its plan id, and sessions with different models can share a view.
    ...(description.settings.model.from === "profile" && description.settings.model.value !== null ? { model: description.settings.model.value } : {})
  }
  return Result.succeed({
    executable: input.target.executable,
    args: [
      ...input.target.prefixArgs,
      "--setting-sources", "",
      "--settings", { generated: CLAUDE_SETTINGS_FILE },
      // The generation is the plugin: skills/<id> links + .claude-plugin/plugin.json.
      "--plugin-dir", { generated: "" },
      // Append-only: a forwarded --append-system-prompt is merged after this text (launch merge rule);
      // a forwarded --system-prompt[-file] replaces only Claude Code's default prompt, not this.
      ...(input.prompt === undefined ? [] : ["--append-system-prompt", input.prompt]),
      ...(description.dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []),
      ...mcp.args
    ],
    env: profileOnly ? { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {},
    envNames: mcp.envNames,
    rootValue: description.route === "isolated" ? description.privateConfigDir : description.base.rootSetting === "set" ? description.base.configDir : null,
    generated: [
      { relative: CLAUDE_PLUGIN_MANIFEST, content: `${JSON.stringify({ name: `hprof-${input.profileId}`, version: "0.0.0", description: "hprof-selected skills" }, null, 2)}\n` },
      ...mcp.generated
    ],
    settings
  })
}
