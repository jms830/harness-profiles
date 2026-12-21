/**
 * Read-only launch plan: adapter capability gates, isolated state locations,
 * resolved skills and (descriptive, not yet resolved) native context. Rule
 * order and output fields match v0.1 `plan` (src/plan.js) plus `nativeContext`.
 * Nothing here creates, opens or mutates state or credential files.
 */
import { Effect, FileSystem } from "effect"
import * as path from "node:path"
import { fromPlatformError, PlanError, SelectionError } from "./errors.ts"
import type { AgentId, Manifest } from "./manifest.ts"
import { digest, inside, isIdentifier } from "./paths.ts"
import { type PromptDescription, resolvePrompt } from "./prompt.ts"
import { resolveProfile, type SelectedSkill, type SkippedBundle } from "./skills.ts"
import type { ClaudeContextDescription } from "../native/claude/context.ts"
import { renderClaudeMcpConfig } from "../native/claude/mcp.ts"
import type { CodexContextDescription } from "../native/codex/context.ts"
import { toCodexServer } from "../native/codex/mcp.ts"
import { composeClaude, composeCodex, composeOmp, composePi, type NativeLaunch } from "../native/compose.ts"
import { OMP_OVERLAY_FILE, ompOverlay, type OmpContextDescription } from "../native/omp/context.ts"
import type { PiContextDescription } from "../native/pi/context.ts"
import { renderPiMcpConfig, requiredEnvNames, selectMcp, type PiMcpServerConfig } from "../native/pi/mcp.ts"

/**
 * Manifest v2 OMP (19.4.1): ordinary context with the native exact-name skill filter. v1 keeps
 * the v0.1 descriptor-only label (plan parity).
 */
export const ompV2Capability: Capability = {
  selection: "degraded",
  launch: true,
  rootControl: null,
  limitations: [
    "Native exact-name skill allowlist (--skills) on the ordinary OMP context, qualified at launch with omp skill list; extensions, MCP, rules and context files are not curated.",
    "Tested OMP 19.4.1, 19.4.8 and 19.4.9 only; no fresh profile, --alias or database links."
  ]
}

export const Modes = ["strict", "degraded", "describe"] as const
export type Mode = typeof Modes[number]

export interface Capability {
  readonly selection: "strict" | "degraded" | "unsupported"
  readonly launch: boolean
  readonly rootControl: string | null
  readonly limitations: ReadonlyArray<string>
}

export const capabilities: Readonly<Record<AgentId, Capability>> = Object.freeze({
  pi: { selection: "strict", launch: true, rootControl: "PI_CODING_AGENT_DIR", limitations: ["Exact skills only, not a security boundary or account isolation.", "Fresh sessions only; extensions, MCP, ambient context, prompts and themes disabled.", "Requires Pi supporting --no-skills/--skill and --no-approve (tested 1.4.0)."] },
  // v1 plan parity: these labels stay identical to v0.1; v2 identity/selection facts live in
  // plan.nativeContext (selection, limitations) and plan.limitations.
  claude: { selection: "degraded", launch: true, rootControl: "CLAUDE_CONFIG_DIR", limitations: ["Private config root and explicit settings/source controls; project/plugin skills may still load.", "Selected canonical link paths are appended instructions, NOT a native skill discovery allowlist.", "No strict skill allowlist or verified independent identity."] },
  codex: { selection: "degraded", launch: true, rootControl: "CODEX_HOME", limitations: ["Private CODEX_HOME for config/state, not HOME; home/project/system skills may still load.", "Selected canonical link paths are developer_instructions references, NOT a native discovery allowlist.", "No strict skill allowlist or verified independent identity."] },
  antigravity: { selection: "unsupported", launch: false, rootControl: null, limitations: ["No established native root/skill launch contract; descriptor only."] },
  hermes: { selection: "unsupported", launch: false, rootControl: null, limitations: ["Hide/default-visible behavior is not a strict allowlist; launch unsupported."] },
  omp: { selection: "unsupported", launch: false, rootControl: null, limitations: ["Native discovery/root guarantees not established; launch unsupported."] }
})

/**
 * Placeholder native-context section: intended auth/model references are not
 * resolved by this build. The native-context module replaces this value; no
 * credential, model or settings file is opened to produce it.
 */
export interface NativeContextDescription {
  readonly status: "not-yet-resolved"
  readonly policy: "shared"
  readonly auth: { readonly source: "unknown"; readonly readiness: "unknown" }
  readonly model: { readonly source: "unknown"; readonly readiness: "unknown" }
  readonly credentialContent: "not opened"
}
export const unresolvedNativeContext: NativeContextDescription = {
  status: "not-yet-resolved",
  policy: "shared",
  auth: { source: "unknown", readiness: "unknown" },
  model: { source: "unknown", readiness: "unknown" },
  credentialContent: "not opened"
}

export interface ViewContext {
  readonly manifest: string
  readonly profile: string
  readonly agent: AgentId
  readonly stateRoot: string
  readonly privateRoot: string
  readonly viewRoot: string
}

const planError = (code: PlanError["code"], message: string) => new PlanError({ code, message })

/** Absolute realpath of the deepest existing ancestor joined with the missing tail. */
export const canonicalPath = Effect.fnUntraced(function*(input: string) {
  const fs = yield* FileSystem.FileSystem
  let existing = path.resolve(input)
  const tail: Array<string> = []
  while (!(yield* fs.exists(existing).pipe(Effect.orElseSucceed(() => false)))) {
    tail.unshift(path.basename(existing))
    const parent = path.dirname(existing)
    if (parent === existing) return yield* planError("PLAN_STATE_OVERLAP", "no existing path ancestor")
    existing = parent
  }
  return path.join(yield* fs.realPath(existing), ...tail)
}, Effect.mapError((error) => error._tag === "PlatformError" ? fromPlatformError(error) : error))

/** Private root and generation locations for one profile/agent; never created here. */
export const viewContext = Effect.fnUntraced(function*(manifest: Manifest, profileId: string, agent: AgentId) {
  if (!isIdentifier(profileId)) return yield* new SelectionError({ code: "PROFILE_UNKNOWN", message: "unsafe profile identifier" })
  if (!Object.hasOwn(manifest.data.profiles, profileId)) {
    return yield* new SelectionError({ code: "PROFILE_UNKNOWN", message: `unknown profile: ${profileId}` })
  }
  const stateRoot = yield* canonicalPath(manifest.data.stateRoot)
  for (const source of Object.values(manifest.data.sources)) {
    for (const dir of [source.root, source.draftRoot]) {
      if (!dir) continue
      const real = yield* canonicalPath(dir)
      if (inside(real, stateRoot) || inside(stateRoot, real)) {
        return yield* planError("PLAN_STATE_OVERLAP", "state root must be disjoint from canonical sources/drafts")
      }
    }
  }
  const base = path.join(stateRoot, "profiles", profileId, agent)
  return {
    manifest: manifest.file,
    profile: profileId,
    agent,
    stateRoot,
    privateRoot: path.join(base, "native"),
    viewRoot: path.join(base, "generations")
  } satisfies ViewContext
})

/** Manifest v2 Pi: identity routes add declared extensions and selected MCP; v1 keeps `capabilities.pi`. */
export const piV2Capability: Capability = {
  selection: "strict",
  launch: true,
  rootControl: "PI_CODING_AGENT_DIR",
  limitations: [
    "Exact skills only, not a security boundary or account isolation.",
    "Sessions stay in the private root; extensions are limited to declared provider modules, the module for the selected MCP servers and any the launch adds (reported at launch); ambient context, prompts and themes disabled.",
    "Identity per native.pi route (sdk-host shares base auth/models; isolated is fresh; base-agent-dir is experimental); tested on Pi 1.4.0."
  ]
}

/** One capability decision for initialization, previews and named launches. */
export const capabilityFor = (version: 1 | 2, agent: AgentId): Capability =>
  version === 2 && agent === "omp" ? ompV2Capability
    : version === 2 && agent === "pi" ? piV2Capability : capabilities[agent]

const piV2Controls = (route: string | undefined, prompt: boolean): ReadonlyArray<string> =>
  route === "sdk-host"
    ? [
      "generated SDK host (node <generation>/hprof-pi-host.mjs) on the installed Pi package",
      "PI_CODING_AGENT_DIR = private root (immutable settings.json, mutable pi-runtime/settings.json, sessions, trust, MCP auth)",
      "ModelRuntime on base auth.json/models.json/models-store.json (lexical paths and Pi file locks)",
      "resource loader: noSkills + the generation's skills, noExtensions + declared provider modules and the selected-MCP module, noPromptTemplates, noThemes, noContextFiles",
      "project trust from the private trust store only",
      ...(prompt ? ["--append-system-prompt <generation>/hprof-profile-prompt.md (profile prompt)"] : [])
    ]
    : route === "base-agent-dir"
    ? [
      "PI_CODING_AGENT_DIR = base agent dir (EXPERIMENTAL)",
      "--no-skills + explicit --skill paths",
      "--no-extensions + -e declared provider modules / the selected-MCP module",
      "--no-mcp", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
      "--session-dir <private root>/sessions",
      ...(prompt
        ? ["--system-prompt <generated empty file>", "--append-system-prompt <generation>/hprof-profile-prompt.md (profile prompt)"]
        : ["--system-prompt/--append-system-prompt <generated empty file>"])
    ]
    : route === "isolated"
    ? [
      "PI_CODING_AGENT_DIR = private root (fresh identity)",
      "--no-skills + explicit --skill paths",
      "--no-extensions + -e declared provider modules / the selected-MCP module",
      "--no-mcp", "--no-prompt-templates", "--no-themes", "--no-context-files", "--no-approve",
      ...(prompt ? ["--append-system-prompt <generation>/hprof-profile-prompt.md (profile prompt)"] : [])
    ]
    : ["refused: per-file auth links (native lock identity)"]

const nativeControls = (agent: AgentId, v2: boolean, piRoute?: string, prompt = false): ReadonlyArray<string> =>
  v2 && agent === "pi"
    ? piV2Controls(piRoute, prompt)
    : v2 && agent === "claude"
    ? ["CLAUDE_CONFIG_DIR exactly as ordinary sessions (shared) or the private root (isolated)", "--setting-sources ''", "--settings <generation/settings.json>", "--plugin-dir <generation> (skills/<id> links, .claude-plugin/plugin.json)", ...(prompt ? ["--append-system-prompt <profile prompt>"] : []), "--mcp-config <generated> --strict-mcp-config"]
    : v2 && agent === "omp"
    ? ["ordinary OMP context (no --profile/--alias)", "--config <generation>/hprof-omp.yml (skills.customDirectories = the generation's granted links)", "--skills=<granted names> (or --no-skills when none)", ...(prompt ? ["--append-system-prompt <literal profile prompt; replaces APPEND_SYSTEM.md>"] : []), "launch-time qualification: omp skill list"]
    : v2 && agent === "codex"
    ? ["private CODEX_HOME", "owned auth.json link to the base (shared, file store only)", `-c overlays: cli_auth_credentials_store, model/provider preferences, developer_instructions ${prompt ? "profile prompt then skill references" : "skill references"}, mcp_servers`]
    : agent === "pi"
    ? ["explicit --skill paths", "--no-skills", "--no-extensions", "--no-mcp", "--no-approve", "--no-context-files", "--no-prompt-templates", "--no-themes"]
    : agent === "claude"
    ? ["--settings <generation/settings.json>", "--setting-sources user", "--append-system-prompt <selected-reference-text>"]
    : agent === "codex"
    ? ["-c developer_instructions=<selected-reference-text>; generated settings.json is hprof metadata, NOT Codex config.toml"]
    : []

export interface Plan {
  readonly version: 1
  readonly manifest: string
  readonly manifestFingerprint: string
  readonly profile: string
  readonly agent: AgentId
  readonly mode: Mode
  readonly capability: Capability
  readonly stateRoot: string
  readonly privateRoot: string
  readonly viewRoot: string
  readonly cwd: string
  readonly executable: string
  readonly prefixArgs: ReadonlyArray<string>
  readonly selected: ReadonlyArray<SelectedSkill>
  readonly settings: Readonly<Record<string, unknown>>
  readonly nativeControls: ReadonlyArray<string>
  readonly environment: Readonly<Record<string, unknown>>
  readonly observations: Readonly<Record<string, string>>
  /** Manifest v2 only: the explicitly selected MCP servers as native config (never started by planning). */
  readonly mcp?: McpPlan
  /** Manifest v2: generation files (Pi SDK host/MCP module, Claude plugin manifest/MCP document) owned by the view. */
  readonly generated?: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  /** Manifest v2 Codex shared identity: owned per-file references in the private root (by readlink, never content). */
  readonly nativeLinks?: ReadonlyArray<{ readonly relative: string; readonly target: string }>
  /** Manifest v2: composed native launch data, or the typed refusal when the context is not ready. */
  readonly launch?: NativeLaunch | { readonly refused: { readonly code: string; readonly message: string } }
  /** Manifest v2: identity/route and MCP limitations the operator must know. */
  readonly limitations?: ReadonlyArray<string>
  /** Manifest v2, only when a profile prompt applies to this harness: value-safe facts and how it is delivered (text is in `generated`/`launch`). */
  readonly prompt?: PlanPrompt
  /**
   * Only when local bindings were used: origin of every machine-local value
   * (JSON pointer → `manifest` or `bindings:<file>#<host>`). Absent otherwise,
   * so plans of fully machine-local manifests are unchanged.
   */
  readonly pathOrigins?: Readonly<Record<string, string>>
  readonly nativeContext: NativeContextDescription | PiContextDescription | ClaudeContextDescription | CodexContextDescription | OmpContextDescription
  /**
   * Only when non-empty: invalid, unselected bundles the selection's inventory
   * skipped. A diagnostic, not a generation input, so it is not part of `id`.
   */
  readonly skipped?: ReadonlyArray<SkippedBundle>
  /** Plan input digest. The OMP overlay path is derived from this id. */
  readonly id: string
}

export interface PlanPrompt extends PromptDescription {
  readonly delivery: string
}

const PROMPT_DELIVERY: Readonly<Partial<Record<AgentId, string>>> = {
  pi: "--append-system-prompt <generation>/hprof-profile-prompt.md, after Pi's default prompt",
  claude: "--append-system-prompt (inline argument), after Claude Code's default prompt",
  codex: "-c developer_instructions: the profile prompt, then the skill references",
  omp: "--append-system-prompt (literal argument), after OMP's default prompt, replacing APPEND_SYSTEM.md"
}

export interface McpPlan {
  readonly selected: ReadonlyArray<string>
  /** Native config per server: Pi mcp.json entries, Claude --mcp-config entries, or Codex mcp_servers tables. */
  readonly servers: Readonly<Record<string, PiMcpServerConfig | unknown>>
  readonly requiredEnv: ReadonlyArray<string>
  readonly policy: string
}

/** Build the read-only plan for one profile on one adapter. */
export const planProfile = Effect.fnUntraced(function*(manifest: Manifest, profileId: string, agent: AgentId = "pi", mode: Mode = "strict") {
  const fs = yield* FileSystem.FileSystem
  const context = yield* viewContext(manifest, profileId, agent)
  const capability = capabilityFor(manifest.data.version, agent)
  if (mode === "strict" && capability.selection !== "strict") {
    return yield* planError("PLAN_STRICT_UNSUPPORTED", `${agent}: strict selection unsupported; explicitly request degraded or describe`)
  }
  if (mode === "degraded" && !capability.launch) return yield* planError("PLAN_LAUNCH_UNSUPPORTED", `${agent}: launch unsupported; use describe`)
  const selection = yield* resolveProfile(manifest, profileId)
  const target = manifest.data.targets[agent]
  if (!target) return yield* planError("PLAN_TARGET_MISSING", `missing local target binding: ${agent}`)
  const mcpSelected = manifest.data.version === 2
    ? yield* Effect.fromResult(selectMcp(manifest.data.mcp, manifest.data.profiles[profileId]!.mcp))
    : undefined
  const cwdInfo = yield* fs.stat(selection.cwd).pipe(Effect.mapError(fromPlatformError))
  if (cwdInfo.type !== "Directory") return yield* planError("PLAN_CWD_INVALID", "profile cwd must be a local directory")
  const prompt = manifest.data.version === 2 && PROMPT_DELIVERY[agent] !== undefined
    ? yield* resolvePrompt(manifest.data.profiles[profileId]!.prompt, agent, context.stateRoot)
    : undefined
  const pi = manifest.data.version === 2 && agent === "pi"
    ? yield* composePi({
      profileId,
      ...(manifest.data.native?.pi ? { manifestPolicy: manifest.data.native.pi } : {}),
      ...(manifest.data.profiles[profileId]!.native?.pi ? { profilePolicy: manifest.data.profiles[profileId]!.native!.pi! } : {}),
      privateRoot: context.privateRoot,
      target: { executable: target.executable, prefixArgs: target.prefixArgs ?? [] },
      skills: selection.selected.map((skill) => skill.id),
      mcp: mcpSelected ?? [],
      preferences: manifest.data.profiles[profileId]!.settings?.pi ?? {},
      ...(prompt ? { prompt: prompt.text } : {})
    })
    : undefined
  const profile = manifest.data.profiles[profileId]!
  const claude = manifest.data.version === 2 && agent === "claude"
    ? yield* composeClaude({
      profileId,
      ...(manifest.data.native?.claude ? { manifestPolicy: manifest.data.native.claude } : {}),
      ...(profile.native?.claude ? { profilePolicy: profile.native.claude } : {}),
      privateRoot: context.privateRoot,
      target: { executable: target.executable, prefixArgs: target.prefixArgs ?? [] },
      preferences: profile.settings?.claude ?? {},
      mcp: mcpSelected ?? [],
      ...(prompt ? { prompt: prompt.text } : {})
    })
    : undefined
  const codex = manifest.data.version === 2 && agent === "codex"
    ? yield* composeCodex({
      ...(manifest.data.native?.codex ? { manifestPolicy: manifest.data.native.codex } : {}),
      ...(profile.native?.codex ? { profilePolicy: profile.native.codex } : {}),
      privateRoot: context.privateRoot,
      target: { executable: target.executable, prefixArgs: target.prefixArgs ?? [] },
      skills: selection.selected.map((skill) => ({ id: skill.id, path: skill.path })),
      preferences: profile.settings?.codex ?? {},
      mcp: mcpSelected ?? [],
      ...(prompt ? { prompt: prompt.text } : {})
    })
    : undefined
  const omp = manifest.data.version === 2 && agent === "omp" && mode !== "describe"
    ? yield* composeOmp({
      viewRoot: context.viewRoot,
      target: { executable: target.executable, prefixArgs: target.prefixArgs ?? [] },
      grants: selection.selected.map((skill) => ({ name: skill.name, id: skill.id, path: skill.path })),
      mcp: mcpSelected ?? [],
      ...(prompt ? { prompt: prompt.text } : {})
    })
    : undefined
  const composed = pi ?? claude ?? codex ?? omp
  const settings = composed
    ? composed.settings
    : agent === "pi"
    ? { packages: [], skills: [], extensions: [], prompts: [], themes: [], enableInstallTelemetry: false, enableAnalytics: false, defaultProjectTrust: "never", ...(manifest.data.profiles[profileId]!.settings?.pi ?? {}) }
    : agent === "claude"
    ? { permissions: { additionalDirectories: [] } }
    : {}
  const result: Omit<Plan, "id"> = {
    version: 1,
    manifest: manifest.file,
    manifestFingerprint: manifest.fingerprint,
    profile: profileId,
    agent,
    mode,
    capability,
    stateRoot: context.stateRoot,
    privateRoot: context.privateRoot,
    viewRoot: context.viewRoot,
    cwd: selection.cwd,
    executable: target.executable,
    prefixArgs: target.prefixArgs ?? [],
    selected: selection.selected,
    settings,
    nativeControls: nativeControls(agent, manifest.data.version === 2, pi?.nativeContext.route, prompt !== undefined),
    environment: {
      policy: "minimal-platform-plus-explicit-names",
      inheritedNames: target.env,
      rootVariable: capability.rootControl,
      credentialFiles: "never read or copied; native child may use its own root and explicitly inherited env",
      values: "not recorded"
    },
    observations: {
      source: "current on-disk SKILL.md and canonical realpaths",
      upstream: "unknown; not checked",
      nativePrecedence: agent === "pi" ? "documented explicit discovery controls; see native receipt for executed version" : "unverified; not strict",
      identity: "unverified",
      baseline: "no source revision baseline maintained"
    },
    ...(mcpSelected === undefined ? {} : {
      mcp: agent === "pi"
        ? {
          selected: mcpSelected.map((server) => server.name),
          servers: renderPiMcpConfig(mcpSelected).mcpServers,
          requiredEnv: requiredEnvNames(mcpSelected),
          policy: "explicit base/add/exclude selection; unselected definitions are never started or contacted; values resolve in the native child, never during planning"
        } satisfies McpPlan
        : agent === "claude"
        ? {
          selected: mcpSelected.map((server) => server.name),
          servers: yield* Effect.fromResult(renderClaudeMcpConfig(mcpSelected)).pipe(Effect.map((config) => config.mcpServers)),
          requiredEnv: requiredEnvNames(mcpSelected),
          policy: "explicit base/add/exclude selection rendered as a generated --mcp-config document with --strict-mcp-config; unselected definitions are never started or contacted"
        } satisfies McpPlan
        : agent === "codex"
        ? {
          selected: mcpSelected.map((server) => server.name),
          servers: Object.fromEntries(yield* Effect.forEach(mcpSelected, (server) => Effect.fromResult(toCodexServer(server)).pipe(Effect.map((table) => [server.name, table] as const)))),
          requiredEnv: requiredEnvNames(mcpSelected),
          policy: "explicit base/add/exclude selection rendered as -c mcp_servers overlays in a private CODEX_HOME (no user config.toml); unselected definitions are never started or contacted"
        } satisfies McpPlan
        : {
          selected: mcpSelected.map((server) => server.name),
          servers: {},
          requiredEnv: [],
          policy: `${agent}: MCP materialization not implemented for this adapter; selected servers are NOT configured`
        } satisfies McpPlan
    }),
    ...(composed ? { generated: composed.generated, launch: composed.launch, limitations: composed.limitations } : {}),
    ...(prompt ? { prompt: { ...prompt.description, delivery: PROMPT_DELIVERY[agent]! } } : {}),
    ...(codex && codex.nativeLinks.length > 0 ? { nativeLinks: codex.nativeLinks } : {}),
    ...(manifest.bindings !== undefined && manifest.origins !== undefined ? { pathOrigins: manifest.origins } : {}),
    nativeContext: composed ? composed.nativeContext : unresolvedNativeContext
  }
  // Creating the declared Codex reference is an apply result, not a new
  // generation input. Keep observations in the report; normalize just the
  // expected transition for the id. Apply still preflights receipt ownership.
  const contextForId = codex?.nativeContext
  const reference = contextForId?.auth.reference
  const codexNormalized = codex?.nativeLinks.length && contextForId && reference?.state === "owned-link"
    ? { ...result, nativeContext: { ...contextForId, auth: { ...contextForId.auth, reference: { ...reference, state: "missing" } } } }
    : result
  // Claude's inherited base model is a launch-time observation (passed as ANTHROPIC_MODEL), not a
  // generation input: keep it out of the id so `/model` in ordinary Claude never changes the plan.
  const claudeContext = claude?.nativeContext
  const identity = claudeContext && claudeContext.settings.model.from === "base"
    ? { ...codexNormalized, nativeContext: { ...claudeContext, settings: { ...claudeContext.settings, model: { value: null, from: "base" } } } }
    : codexNormalized
  const id = digest(identity)
  // The overlay names the final generation's skills directory. Both apply and run
  // materialize it from the same plan, and its path depends on the computed id.
  const ompGeneration = omp && !("refused" in omp.launch)
    ? { generated: [...omp.generated, { relative: OMP_OVERLAY_FILE, content: ompOverlay(path.join(context.viewRoot, id, "skills")) }] }
    : {}
  return { ...result, ...ompGeneration, ...(selection.skipped ? { skipped: selection.skipped } : {}), id } satisfies Plan
})
