/**
 * Native-context composition for a v2 Pi plan: one place that combines the
 * Pi identity/route module (native/pi/context.ts) and the MCP selection module
 * (native/pi/mcp.ts) into plan data — the plan section, the private settings
 * body, generation files and launch data. Everything here is data computed at
 * plan time, so the plan id covers it and the launch module only resolves
 * `{generated}` placeholders against the applied generation.
 *
 * The edge environment (PI_CODING_AGENT_DIR, HOME, or USERPROFILE on win32) is read
 * once from the process by default and can be replaced by tests through `EdgeEnvironment`.
 */
import { Context, Effect, Result } from "effect"
import { execFile } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import {
  describePiContext,
  inspectPiContext,
  type LaunchArg,
  piLaunchContribution,
  type PiContextDescription,
  type PiContextPolicy,
  type PiEdgeEnv,
  type PiProfilePreferences,
  resolvePiPolicy
} from "./pi/context.ts"
import { PI_MCP_MODULE, piMcpLaunchContribution, requiredEnvNames, type SelectedMcpServer } from "./pi/mcp.ts"
import { claudeMcpLaunchContribution } from "./claude/mcp.ts"
import { renderCodexMcpOverlays } from "./codex/mcp.ts"
import { describeOmpContext, type OmpContextDescription, type OmpGrant, OmpContextError, ompLaunchContribution, OMP_PROMPT_NOTICE, ompWindowsCommandLineIssue } from "./omp/context.ts"
import { untestedVersionNote } from "./versions.ts"
import {
  claudeLaunchContribution,
  type ClaudeContextDescription,
  type ClaudeContextPolicy,
  type ClaudeEdgeEnv,
  type ClaudePreferences,
  describeClaudeContext,
  inspectClaudeContext
} from "./claude/context.ts"
import {
  codexLaunchContribution,
  type CodexContextDescription,
  type CodexContextPolicy,
  type CodexEdgeEnv,
  type CodexPreferences,
  describeCodexContext,
  inspectCodexContext
} from "./codex/context.ts"

/**
 * The home directory at the edge: a nonempty HOME wins on every platform; on win32,
 * where a stock shell sets USERPROFILE and no HOME, USERPROFILE is the fallback.
 * Claude, Codex and Pi base selection all read this value as `HOME`.
 */
export const edgeHome = (env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string | undefined =>
  env.HOME || (platform === "win32" && env.USERPROFILE) || undefined

/** The native environment values hprof reads at its executable edge (root variables + HOME, or USERPROFILE on win32). */
export interface NativeEdgeEnv extends PiEdgeEnv, ClaudeEdgeEnv, CodexEdgeEnv {}
export const EdgeEnvironment: Context.Reference<NativeEdgeEnv> = Context.Reference<NativeEdgeEnv>("hprof/EdgeEnvironment", {
  defaultValue: () => ({
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    HOME: edgeHome(process.env, process.platform)
  })
})

/**
 * Reads a native CLI's version for the tested-version report (Claude Code, Codex, OMP).
 * Default: run `<executable> [...prefixArgs] --version` with PATH/TMPDIR and a
 * throwaway HOME (removed afterwards), no shell, 15 s timeout; the first x.y.z in
 * stdout, or null. The OMP probe requires a single version record, including
 * any prerelease or build suffix. Tests can provide another reader.
 */
export interface NativeVersionService {
  readonly read: (executable: string, prefixArgs: ReadonlyArray<string>, format?: "omp") => Effect.Effect<string | null>
}
/** Run with PATH/TMPDIR, a throwaway HOME and that HOME as cwd: reading a version never touches the user's native config or cwd. */
const execFileText = (file: string, args: ReadonlyArray<string>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "hprof-version-"))),
    (home) =>
      Effect.callback<string | null>((resume) => {
        const env: Record<string, string> = { HOME: home }
        for (const name of ["PATH", "TMPDIR"]) if (process.env[name] !== undefined) env[name] = process.env[name]!
        // cwd = the throwaway HOME: the invoking directory's .env/bunfig.toml (autoloaded by Bun-based
        // native CLIs such as OMP) must never run during a version read.
        const child = execFile(file, [...args], { env, cwd: home, timeout: 15_000, windowsHide: true, shell: false }, (error, stdout) => {
          resume(Effect.succeed(error ? null : String(stdout)))
        })
        child.stdin?.end()
      }),
    (home) => Effect.sync(() => rmSync(home, { recursive: true, force: true }))
  )
export const NativeVersion: Context.Reference<NativeVersionService> = Context.Reference<NativeVersionService>("hprof/NativeVersion", {
  defaultValue: () => ({
    read: (executable, prefixArgs, format) => {
      const version = format === "omp"
        ? /^(?:omp\/)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/
        : /\b(\d+\.\d+\.\d+)\b/
      return Effect.map(execFileText(executable, [...prefixArgs, "--version"]), (out) => out === null ? null : version.exec(out.trim())?.[1] ?? null)
    }
  })
})

export interface NativeLaunch {
  readonly executable: string
  /** Literal arguments placed before forwarded native arguments; `{generated}` = path inside the generation. */
  readonly args: ReadonlyArray<LaunchArg>
  /** Environment set for the child (in addition to the platform/env-name policy). */
  readonly env: Readonly<Record<string, string>>
  /** Extra inherited environment names (e.g. MCP `${VAR}` references). */
  readonly envNames: ReadonlyArray<string>
  /**
   * Root variable value when it is not carried in `env`: a string sets it, `null` means the
   * child must NOT have it set (Claude shared identity: setting CLAUDE_CONFIG_DIR at all selects
   * another Keychain item). Absent = existing behaviour.
   */
  readonly rootValue?: string | null
  /** Arguments placed after `args` unless forwarded arguments use `omitWhen` (Pi CLI route: `--no-mcp` drops MCP modules). */
  readonly conditionalArgs?: ReadonlyArray<{ readonly omitWhen: string; readonly args: ReadonlyArray<LaunchArg> }>
  /** Lines written to stderr before the child starts (an untested harness version). */
  readonly notices?: ReadonlyArray<string>
}

/** The launch notice for a version outside the tested set; versions never refuse a launch. */
const versionNotices = (name: string, version: { readonly value: string | null; readonly tested: ReadonlyArray<string> }): Pick<NativeLaunch, "notices"> => {
  const note = untestedVersionNote(name, version.value, version.tested)
  return note === null ? {} : { notices: [`hprof: ${note}`] }
}

/** Pi launch contributions may carry conditional arguments (CLI route MCP modules). */
const conditionalArgsOf = (launch: object): Pick<NativeLaunch, "conditionalArgs"> => {
  const value = (launch as Pick<NativeLaunch, "conditionalArgs">).conditionalArgs
  return value !== undefined && value.length > 0 ? { conditionalArgs: value } : {}
}

export interface PiComposition {
  readonly nativeContext: PiContextDescription
  /** Body of the private settings.json the view owns. */
  readonly settings: Readonly<Record<string, unknown>>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  /** Launch data, or the typed refusal (code + message) when the context is not ready. */
  readonly launch: NativeLaunch | { readonly refused: { readonly code: string; readonly message: string } }
  readonly limitations: ReadonlyArray<string>
}

export interface PiCompositionInput {
  readonly profileId: string
  readonly manifestPolicy?: PiContextPolicy
  readonly profilePolicy?: PiContextPolicy
  readonly privateRoot: string
  readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
  readonly skills: ReadonlyArray<string>
  readonly mcp: ReadonlyArray<SelectedMcpServer>
  readonly preferences: PiProfilePreferences & { readonly quietStartup?: boolean | "header" }
  /** `caller`: selected stdio MCP servers stay in the caller-owned process group (T3 session host only). */
  readonly mcpProcessGroup?: "caller"
  /** Resolved profile prompt text (domain/prompt.ts), appended to Pi's default prompt. */
  readonly prompt?: string
}

/** Inspect the native context (entry kinds and allowlisted keys only) and compose plan data. */
export const composePi = Effect.fnUntraced(function*(input: PiCompositionInput) {
  const env = yield* EdgeEnvironment
  const policy = resolvePiPolicy(input.manifestPolicy, input.profilePolicy)
  const facts = yield* inspectPiContext(policy, env)
  const nativeContext = describePiContext(policy, facts, input.preferences, input.privateRoot)
  const sdkHost = nativeContext.route === "sdk-host"
  const mcpAgentDir = nativeContext.route === "base-agent-dir" && nativeContext.base.agentDir !== null ? nativeContext.base.agentDir : input.privateRoot
  const mcp = piMcpLaunchContribution(input.mcp, {
    profileId: input.profileId,
    // The module text never embeds this path; launch resolves `{generated}` against the applied generation.
    generationDir: "",
    hosting: { agentDir: mcpAgentDir, auth: nativeContext.route === "base-agent-dir" ? "shared" : "private" },
    declaredExtensions: policy.providerModules.length,
    ...(input.mcpProcessGroup ? { processGroup: input.mcpProcessGroup } : {})
  })
  const mcpExtensions: ReadonlyArray<LaunchArg> = mcp.generated.length === 0
    ? []
    : sdkHost
    ? [{ generated: PI_MCP_MODULE }]
    : [{ generated: PI_MCP_MODULE }, ...mcp.builtins.map((name) => `builtin:${name}`)]
  const contribution = piLaunchContribution(nativeContext, {
    target: input.target,
    skills: input.skills,
    mcp: { extensions: mcpExtensions, builtins: mcp.builtins },
    profilePreferences: input.preferences,
    ...(input.prompt === undefined ? {} : { prompt: input.prompt })
  })
  const limitations = [...nativeContext.limitations, ...mcp.limitations, ...mcp.oauthServers.map((server) => server.readiness)]
  if (Result.isFailure(contribution)) {
    return {
      nativeContext,
      settings: {},
      generated: [],
      launch: { refused: { code: contribution.failure.code, message: contribution.failure.message } },
      limitations
    } satisfies PiComposition
  }
  const launch = contribution.success
  return {
    nativeContext,
    // base-agent-dir keeps no private Pi settings (Pi runs on the base dir); the view still owns an inert file.
    settings: launch.settings ?? {},
    generated: [...mcp.generated, ...launch.generated],
    launch: {
      executable: launch.executable,
      args: launch.args,
      env: launch.env,
      envNames: mcp.requiredEnv,
      ...conditionalArgsOf(launch),
      ...(nativeContext.runtime.versionStatus === null ? {} : versionNotices("Pi", { value: nativeContext.runtime.version, tested: nativeContext.runtime.testedVersions }))
    },
    limitations
  } satisfies PiComposition
})

// ---------------------------------------------------------------------------
// Claude Code and Codex (Phase 7). MCP is rendered by the MCP worker's modules
// (native/{claude,codex}/mcp.ts); the tested-version report reads `--version`
// through NativeVersion.

type Refused = { readonly refused: { readonly code: string; readonly message: string } }

export interface ClaudeComposition {
  readonly nativeContext: ClaudeContextDescription
  /** Body of the generation's settings.json (passed with --settings); the private copy is inert. */
  readonly settings: Readonly<Record<string, unknown>>
  /** Includes `.claude-plugin/plugin.json` (the generation is passed as --plugin-dir) and the MCP document. */
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  readonly launch: NativeLaunch | Refused
  readonly limitations: ReadonlyArray<string>
}

export interface ClaudeCompositionInput {
  readonly profileId: string
  readonly manifestPolicy?: ClaudeContextPolicy
  readonly profilePolicy?: ClaudeContextPolicy
  readonly privateRoot: string
  readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
  readonly preferences: ClaudePreferences
  readonly mcp: ReadonlyArray<SelectedMcpServer>
  /** Resolved profile prompt text (domain/prompt.ts), appended to Claude Code's default prompt. */
  readonly prompt?: string
}

export const composeClaude = Effect.fnUntraced(function*(input: ClaudeCompositionInput) {
  const env = yield* EdgeEnvironment
  const versions = yield* NativeVersion
  const policy: ClaudeContextPolicy = { ...input.manifestPolicy, ...input.profilePolicy }
  const facts = yield* inspectClaudeContext(policy, env)
  const version = yield* versions.read(input.target.executable, input.target.prefixArgs)
  const nativeContext = describeClaudeContext(policy, facts, input.preferences, input.privateRoot, version)
  const mcp = yield* Effect.fromResult(claudeMcpLaunchContribution(input.mcp))
  const limitations = [...nativeContext.limitations, ...mcp.limitations]
  const contribution = claudeLaunchContribution(nativeContext, {
    target: input.target,
    profileId: input.profileId,
    mcp: { args: mcp.args, generated: mcp.generated, envNames: mcp.requiredEnv },
    ...(input.prompt === undefined ? {} : { prompt: input.prompt })
  })
  if (Result.isFailure(contribution)) {
    return { nativeContext, settings: {}, generated: [], launch: { refused: { code: contribution.failure.code, message: contribution.failure.message } }, limitations } satisfies ClaudeComposition
  }
  const c = contribution.success
  return {
    nativeContext,
    settings: c.settings,
    generated: c.generated,
    launch: { executable: c.executable, args: c.args, env: c.env, envNames: c.envNames, rootValue: c.rootValue, ...versionNotices("Claude Code", nativeContext.version) },
    limitations
  } satisfies ClaudeComposition
})

export interface CodexComposition {
  readonly nativeContext: CodexContextDescription
  /** Inert hprof metadata in the private home (Codex is configured by -c overlays). */
  readonly settings: Readonly<Record<string, unknown>>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  /** Owned per-file references in the private root (views: create, verify by readlink, unlink only). */
  readonly nativeLinks: ReadonlyArray<{ readonly relative: string; readonly target: string }>
  readonly launch: NativeLaunch | Refused
  readonly limitations: ReadonlyArray<string>
}

export interface CodexCompositionInput {
  readonly manifestPolicy?: CodexContextPolicy
  readonly profilePolicy?: CodexContextPolicy
  readonly privateRoot: string
  readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
  readonly skills: ReadonlyArray<{ readonly id: string; readonly path: string }>
  readonly preferences: CodexPreferences
  readonly mcp: ReadonlyArray<SelectedMcpServer>
  /** Resolved profile prompt text (domain/prompt.ts), first in the developer_instructions overlay. */
  readonly prompt?: string
}

/** Codex MCP in a private CODEX_HOME: overlays only (no user config to ignore), interactive and exec. */
export const CODEX_PRIVATE_HOME_MCP =
  "Codex MCP: selected servers are -c mcp_servers overlays in a private CODEX_HOME (no user config.toml). A trusted project's .codex/config.toml servers still load; project trust persists in the private home if granted inside a profile session."

export const composeCodex = Effect.fnUntraced(function*(input: CodexCompositionInput) {
  const env = yield* EdgeEnvironment
  const versions = yield* NativeVersion
  const policy: CodexContextPolicy = { ...input.manifestPolicy, ...input.profilePolicy }
  const facts = yield* inspectCodexContext(policy, env, input.privateRoot)
  const version = yield* versions.read(input.target.executable, input.target.prefixArgs)
  const nativeContext = describeCodexContext(policy, facts, input.preferences, input.privateRoot, version)
  const overlays = yield* Effect.fromResult(renderCodexMcpOverlays(input.mcp))
  const limitations = [...nativeContext.limitations, CODEX_PRIVATE_HOME_MCP]
  const contribution = codexLaunchContribution(nativeContext, facts, {
    target: input.target,
    skills: input.skills,
    mcp: { overlays, envNames: requiredEnvNames(input.mcp) },
    ...(input.prompt === undefined ? {} : { prompt: input.prompt })
  })
  if (Result.isFailure(contribution)) {
    return { nativeContext, settings: {}, generated: [], nativeLinks: [], launch: { refused: { code: contribution.failure.code, message: contribution.failure.message } }, limitations } satisfies CodexComposition
  }
  const c = contribution.success
  return {
    nativeContext,
    settings: {},
    generated: c.generated,
    nativeLinks: c.nativeLinks,
    launch: { executable: c.executable, args: c.args, env: c.env, envNames: c.envNames, rootValue: c.rootValue, ...versionNotices("Codex", nativeContext.version) },
    limitations
  } satisfies CodexComposition
})

// ---------------------------------------------------------------------------
// OMP (Phase 12): ordinary context + native positive skill filter. The overlay with the
// generation path and the grant qualification are added at launch (launch/contributor.ts).

export interface OmpComposition {
  readonly nativeContext: OmpContextDescription
  readonly settings: Readonly<Record<string, unknown>>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  readonly launch: NativeLaunch | Refused
  readonly limitations: ReadonlyArray<string>
}

export const composeOmp = Effect.fnUntraced(function*(input: {
  readonly target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> }
  readonly viewRoot: string
  readonly platform?: NodeJS.Platform
  readonly grants: ReadonlyArray<OmpGrant>
  readonly mcp: ReadonlyArray<SelectedMcpServer>
  /** Resolved profile prompt text (domain/prompt.ts), appended to OMP's default prompt. */
  readonly prompt?: string
}) {
  const versions = yield* NativeVersion
  const version = yield* versions.read(input.target.executable, input.target.prefixArgs, "omp")
  const nativeContext = describeOmpContext({ grants: input.grants, mcpRequested: input.mcp.map((s) => s.name), version })
  const contribution = Result.flatMap(ompLaunchContribution(nativeContext, input.target, input.prompt), (launch) => {
    if ((input.platform ?? process.platform) !== "win32") return Result.succeed(launch)
    // The final generation id is a 64-character hexadecimal hash. A
    // placeholder of the same shape has the same Windows quoting cost.
    const generation = win32.join(input.viewRoot, "0".repeat(64))
    const args = launch.args.map((arg) => typeof arg === "string" ? arg : win32.join(generation, arg.generated))
    const message = ompWindowsCommandLineIssue(launch.executable, args)
    return message === null ? Result.succeed(launch) : Result.fail(new OmpContextError({ code: "LAUNCH_ARGUMENT_TOO_LARGE", message }))
  })
  if (Result.isFailure(contribution)) {
    const { code, message } = contribution.failure
    const limitations = [...nativeContext.limitations, message]
    return {
      nativeContext: { ...nativeContext, readiness: `blocked:${code.toLowerCase().replaceAll("_", "-")}`, limitations },
      settings: {}, generated: [], launch: { refused: { code, message } }, limitations
    } satisfies OmpComposition
  }
  const c = contribution.success
  const notices = versionNotices("OMP", nativeContext.version)
  return {
    nativeContext,
    // Inert hprof metadata in the private root: OMP runs on its ordinary context.
    settings: {},
    generated: c.generated,
    launch: {
      executable: c.executable, args: c.args, env: c.env, envNames: c.envNames,
      ...(input.prompt === undefined ? notices : { notices: [...(notices.notices ?? []), OMP_PROMPT_NOTICE] })
    },
    limitations: nativeContext.limitations
  } satisfies OmpComposition
})
