/**
 * Manifest v1: Effect Schema with exact rule parity to the accepted v0.1
 * `validate` (src/manifest.js), plus the Effect loader over FileSystem.
 * Manifest v2 adds the native-context fragments: `native.pi` identity policy
 * (manifest level and per profile, profile wins field by field), `mcp` server
 * definitions and base selection, per-profile `mcp` add/exclude. A v2 Pi
 * profile shares the base native identity by default; v1 files keep v0.1
 * semantics (private native root) and may not use v2 fields.
 *
 * Messages are value-safe: they name the rule and the JSON location
 * (identifier-like keys only), never the rejected value.
 */
import { Effect, FileSystem, Result, Schema } from "effect"
import * as path from "node:path"
import { ManifestError } from "./errors.ts"
import { describeIssue } from "./issues.ts"
import { applyBindings, type LoadedBindings, loadBindings, manifestOrigins, SelectedBindings, type ValueOrigin } from "./bindings.ts"
import { ClaudeContextPolicy, ClaudePreferences } from "../native/claude/context.ts"
import { CodexContextPolicy, CodexPreferences } from "../native/codex/context.ts"
import { PiContextPolicy } from "../native/pi/context.ts"
import { McpProfileSelection, McpSelection, type McpSelectionError, selectMcp, validateMcpSelection } from "../native/pi/mcp.ts"
import {
  decodeUtf8,
  digest,
  isAbsoluteWithoutTraversal,
  isIdentifier,
  isSafeBindingPath,
  isSingleLineText,
  promptTextIssue
} from "./paths.ts"

const filter = <T>(predicate: (value: T) => boolean, message: string) =>
  Schema.makeFilter<T>((value) => predicate(value) || message, { message })

const Text = (label: string) => {
  const message = `${label}: expected nonempty single-line string`
  return Schema.String.annotate({ message }).check(filter(isSingleLineText, message))
}

const AbsolutePath = (label: string) =>
  Text(label).check(filter(isAbsoluteWithoutTraversal, `${label}: expected machine-local absolute path without traversal`))

export const Identifier = Schema.String.annotate({ message: "unsafe identifier" }).check(filter(isIdentifier, "unsafe identifier"))

const IdentifierList = (label: string) =>
  Schema.Array(Identifier).annotate({ message: `${label}: expected explicit array` }).check(
    filter((ids: ReadonlyArray<string>) => new Set(ids).size === ids.length, `${label}: duplicate identifier`)
  )

/** Record keyed by safe identifiers; a bad key is reported at its own location. */
const IdentifierRecord = <S extends Schema.Top>(label: string, value: S) =>
  Schema.Record(Schema.String, value).annotate({ message: `${label}: expected object` }).check(
    Schema.makeFilter((record: Record<string, unknown>) =>
      Object.keys(record).filter((key) => !isIdentifier(key)).map((key) => ({ path: [key], issue: "unsafe identifier" }))
    )
  )

const object = <F extends Schema.Struct.Fields>(label: string, fields: F) =>
  Schema.Struct(fields).annotate({ message: `${label}: expected object` })

export const Origin = Schema.Literals(["authored", "manual", "managed"]).annotate({ message: "origin must be authored, manual or managed" })
export type Origin = typeof Origin.Type

export const Source = object("source", {
  root: AbsolutePath("source root"),
  draftRoot: Schema.optionalKey(AbsolutePath("draft root")),
  origin: Origin,
  owner: Text("update owner"),
  /** Portable hint for a user-owned source that lives inside the configuration repository. */
  repositoryPath: Schema.optionalKey(Text("repositoryPath").check(filter(isSafeBindingPath, "unsafe repository skill path")))
})
export type Source = typeof Source.Type

export const Binding = object("binding", {
  source: Schema.String.annotate({ message: "unknown source" }),
  path: Text("binding path").check(filter((value) => value === "." || isSafeBindingPath(value), "unsafe binding path"))
})
export type Binding = typeof Binding.Type

export const ThinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export const PiPreferences = object("Pi preferences", {
  defaultProvider: Schema.optionalKey(Text("Pi defaultProvider")),
  defaultModel: Schema.optionalKey(Text("Pi defaultModel")),
  defaultThinkingLevel: Schema.optionalKey(
    Schema.Literals(ThinkingLevels).annotate({ message: "Pi defaultThinkingLevel: unsupported level" })
  ),
  enabledModels: Schema.optionalKey(Schema.Array(Text("Pi enabled model")).annotate({ message: "Pi enabledModels: expected an array of model IDs" })),
  quietStartup: Schema.optionalKey(
    Schema.Union([Schema.Boolean, Schema.Literal("header")]).annotate({ message: "Pi quietStartup: expected boolean or header" })
  )
})
export type PiPreferences = typeof PiPreferences.Type

/** v2 `native` fragment: per-harness identity/context policy (manifest level and per profile). */
export const NativePolicy = object("native", {
  pi: Schema.optionalKey(PiContextPolicy),
  claude: Schema.optionalKey(ClaudeContextPolicy),
  codex: Schema.optionalKey(CodexContextPolicy)
})
export type NativePolicy = typeof NativePolicy.Type

const PromptText = (label: string) =>
  Schema.String.annotate({ message: `${label}: expected text` }).check(
    Schema.makeFilter((value: string) => {
      const issue = promptTextIssue(value)
      return issue === null || `${label}: ${issue}`
    })
  )

const exactlyOneSource = (label: string) =>
  Schema.makeFilter((leaf: { readonly text?: string; readonly file?: string }) =>
    (leaf.text === undefined) !== (leaf.file === undefined) || `${label}: set exactly one of text or file`
  )

/** An absolute prompt file path; `null` in a portable manifest means "bound in the bindings file". */
const PromptFile = (label: string) => {
  const message = `${label}: expected a machine-local absolute path (a null placeholder needs its bindings file)`
  return Schema.String.annotate({ message }).check(filter((value: string) => isSingleLineText(value) && isAbsoluteWithoutTraversal(value), message))
}

/** One prompt value: inline text or an absolute UTF-8 file read at plan time. */
export const PromptLeaf = (label: string) =>
  object(label, {
    text: Schema.optionalKey(PromptText(`${label}.text`)),
    file: Schema.optionalKey(PromptFile(`${label}.file`))
  }).check(exactlyOneSource(label))

/**
 * v2 `profiles.<id>.prompt`: a shared value and/or per-harness values. A harness value
 * replaces the shared one for that harness (no merging). Delivered append-only.
 */
export const PromptSpec = object("prompt", {
  text: Schema.optionalKey(PromptText("prompt.text")),
  file: Schema.optionalKey(PromptFile("prompt.file")),
  pi: Schema.optionalKey(PromptLeaf("prompt.pi")),
  claude: Schema.optionalKey(PromptLeaf("prompt.claude")),
  codex: Schema.optionalKey(PromptLeaf("prompt.codex")),
  omp: Schema.optionalKey(PromptLeaf("prompt.omp"))
}).check(Schema.makeFilter((spec) =>
  spec.text !== undefined && spec.file !== undefined
    ? "prompt: set at most one of text or file"
    : Object.keys(spec).length > 0 || "prompt: expected text, file or a harness value"
))
export type PromptSpec = typeof PromptSpec.Type

export const Profile = object("profile", {
  purpose: Text("purpose"),
  cwd: Schema.Union([AbsolutePath("cwd"), Schema.Literal(".")]),
  /** User-wide short names; CLI launch resolves aliases before planning. */
  aliases: Schema.optionalKey(IdentifierList("aliases")),
  /** Optional harness restriction/mode overrides. Omit to allow every configured supported harness. */
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literals(["strict", "degraded"])).check(filter(
    (agents) => Object.keys(agents).every((id) => ["pi", "claude", "codex", "antigravity", "hermes", "omp"].includes(id)), "unknown profile agent"
  ))),
  add: IdentifierList("add"),
  exclude: IdentifierList("exclude"),
  settings: Schema.optionalKey(object("profile settings (Pi preferences; Claude/Codex preferences need manifest version 2)", {
    pi: Schema.optionalKey(PiPreferences),
    claude: Schema.optionalKey(ClaudePreferences),
    codex: Schema.optionalKey(CodexPreferences)
  })),
  /** v2: profile MCP selection relative to the manifest `mcp.base`. */
  mcp: Schema.optionalKey(McpProfileSelection),
  /** v2: per-profile native-context policy overrides. */
  native: Schema.optionalKey(NativePolicy),
  /** v2: the profile's system prompt, appended to each harness's default context. */
  prompt: Schema.optionalKey(PromptSpec),
  /** v2: source whose draftRoot is this profile's (advisory) authoring destination. */
  authoring: Schema.optionalKey(object("authoring", { source: Schema.String.annotate({ message: "authoring.source: expected source id" }) }))
})
export type Profile = typeof Profile.Type

const RESERVED_ENV = /^(HOME|USERPROFILE|PI_.*|CLAUDE_CONFIG_DIR|CODEX_HOME|NODE_OPTIONS|NODE_PATH)$/i
const ENTRYPOINT_MESSAGE = "prefixArgs supports one absolute native JS entrypoint only, not discovery/root flags"

export const Target = object("target", {
  executable: Text("executable"),
  prefixArgs: Schema.optionalKey(
    Schema.Array(Schema.String.check(filter((arg: string) => !arg.includes("\0"), "prefixArgs must be literal strings")))
      .annotate({ message: "prefixArgs must be literal strings" })
  ),
  env: Schema.Array(
    Schema.String.annotate({ message: "env must list environment names, not values" }).check(
      filter((name: string) => /^[A-Z_][A-Z0-9_]*$/.test(name), "env must list environment names, not values")
    )
  ).annotate({ message: "env must list environment names, not values" })
}).check(Schema.makeFilter((target) => {
  const prefix = target.prefixArgs ?? []
  if (prefix.length && (prefix.length !== 1 || !path.isAbsolute(prefix[0]!) || !/\.(?:c|m)?js$/i.test(prefix[0]!))) {
    return { path: ["prefixArgs"], issue: ENTRYPOINT_MESSAGE }
  }
  return target.env.some((name) => RESERVED_ENV.test(name)) ? { path: ["env"], issue: "reserved environment name" } : undefined
}))
export type Target = typeof Target.Type

export const AgentIds = ["pi", "claude", "codex", "antigravity", "hermes", "omp"] as const
export type AgentId = typeof AgentIds[number]

export const Targets = object("targets", Object.fromEntries(AgentIds.map((id) => [id, Schema.optionalKey(Target)])) as {
  readonly [K in AgentId]: Schema.optionalKey<typeof Target>
})

export const ManifestData = object("manifest", {
  version: Schema.Literals([1, 2]).annotate({ message: "manifest version must be 1 or 2" }),
  stateRoot: AbsolutePath("stateRoot"),
  sources: IdentifierRecord("sources", Source),
  bindings: IdentifierRecord("bindings", Binding),
  base: IdentifierList("base"),
  profiles: IdentifierRecord("profiles", Profile),
  targets: Targets,
  /** v2: reviewed MCP server definitions and the base selection. */
  mcp: Schema.optionalKey(McpSelection),
  /** v2: manifest-level native-context policy. */
  native: Schema.optionalKey(NativePolicy)
}).check(Schema.makeFilter((data) => [
  ...Object.entries(data.profiles).flatMap(([id, profile]) => (profile.aliases ?? []).filter((alias) =>
    Object.hasOwn(data.profiles, alias) || Object.entries(data.profiles).some(([other, p]) => other !== id && p.aliases?.includes(alias))
  ).map(() => ({ path: ["profiles", id, "aliases"], issue: "profile aliases must be unique and may not shadow profile names" }))),
  ...Object.entries(data.bindings)
    .filter(([, binding]) => !Object.hasOwn(data.sources, binding.source))
    .map(([id]) => ({ path: ["bindings", id, "source"], issue: "unknown source" })),
  ...Object.entries(data.profiles).flatMap(([id, profile]) =>
    profile.authoring === undefined
      ? []
      : !Object.hasOwn(data.sources, profile.authoring.source)
      ? [{ path: ["profiles", id, "authoring", "source"], issue: "unknown source" }]
      : data.sources[profile.authoring.source]!.draftRoot === undefined
      ? [{ path: ["profiles", id, "authoring", "source"], issue: "authoring source has no draftRoot" }]
      : []
  ),
  ...(data.version === 1
    ? [
      ...(["mcp", "native"] as const).filter((key) => data[key] !== undefined).map((key) => ({ path: [key], issue: "requires manifest version 2" })),
      ...Object.entries(data.profiles).flatMap(([id, profile]) => [
        ...(["mcp", "native", "authoring", "prompt"] as const).filter((key) => profile[key] !== undefined)
          .map((key) => ({ path: ["profiles", id, key], issue: "requires manifest version 2" })),
        ...(["claude", "codex"] as const).filter((key) => profile.settings?.[key] !== undefined)
          .map((key) => ({ path: ["profiles", id, "settings", key], issue: "requires manifest version 2" }))
      ])
    ]
    : [])
]))
export type ManifestData = typeof ManifestData.Type

export interface Manifest {
  /** Absolute manifest path as given (resolved against the invocation cwd). */
  readonly file: string
  readonly data: ManifestData
  /** sha256 of the exact manifest text. */
  readonly fingerprint: string
  /** Origin of every machine-local value (JSON pointer → `manifest` or `bindings:<file>#<host>`). */
  readonly origins?: Readonly<Record<string, ValueOrigin>>
  /** The local bindings file resolved into `data`, when one was selected. */
  readonly bindings?: LoadedBindings
}

export { describeIssue, firstIssuePath } from "./issues.ts"

const decodeData = Schema.decodeUnknownResult(ManifestData)

/**
 * Pure: validate parsed JSON as a v1 or v2 manifest. Schema structure first,
 * then the MCP cross-field rules (name collisions, secret refusal for every
 * definition, known base/add/exclude names) so no profile can reference an
 * undefined server and the manifest never holds a literal secret.
 */
export const validateManifestData = (input: unknown): Result.Result<ManifestData, ManifestError | McpSelectionError> => {
  const decoded = Result.mapError(
    decodeData(input, { onExcessProperty: "error", errors: "first" }),
    (error) => new ManifestError({ code: "MANIFEST_INVALID", message: describeIssue(error.issue) })
  )
  if (Result.isFailure(decoded)) return decoded
  const data = decoded.success
  if (data.mcp !== undefined) {
    const mcp = validateMcpSelection(data.mcp)
    if (Result.isFailure(mcp)) return Result.fail(mcp.failure)
  }
  for (const id of Object.keys(data.profiles).sort()) {
    const selected = selectMcp(data.mcp, data.profiles[id]!.mcp)
    if (Result.isFailure(selected)) return Result.fail(selected.failure)
  }
  return decoded
}

/**
 * Read, parse and validate one manifest file. Contents never reach error
 * messages. When local bindings are selected (`SelectedBindings`), their
 * machine-local values are resolved into the manifest first, so every schema,
 * containment, draft and identity check runs on the resolved values.
 */
export const loadManifest = Effect.fnUntraced(function*(file: string) {
  const fs = yield* FileSystem.FileSystem
  const full = path.resolve(file)
  const bytes = yield* fs.readFile(full).pipe(
    Effect.mapError((error) =>
      new ManifestError({ code: "MANIFEST_UNREADABLE", message: `manifest unreadable: ${error.reason._tag} (${full})` })
    )
  )
  const raw = decodeUtf8(bytes)
  const parsed = yield* Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: () => new ManifestError({ code: "MANIFEST_NOT_JSON", message: "manifest must be valid JSON (contents not logged)" })
  })
  const choice = yield* SelectedBindings
  if (choice === undefined) {
    const data = yield* Effect.fromResult(validateManifestData(parsed))
    return { file: full, data, fingerprint: digest(raw), origins: manifestOrigins(parsed) } satisfies Manifest
  }
  const { bindings, loaded } = yield* loadBindings(choice)
  const resolved = yield* Effect.fromResult(applyBindings(parsed, bindings, `bindings:${loaded.file}#${loaded.host}`))
  const data = yield* Effect.fromResult(validateManifestData(resolved.data))
  return { file: full, data, fingerprint: digest(raw), origins: resolved.origins, bindings: loaded } satisfies Manifest
})
