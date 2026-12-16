/**
 * The T3 Pi host: every admitted role runs stock Pi `runRpcMode` through the
 * guarded session host (`native/pi/session-host.ts`), composed from the
 * CURRENT registered profile on every launch:
 *
 * - selection: the ordinary resolver (`resolveProfile`), so membership and
 *   SKILL.md changes apply at the next launch without touching the facade;
 * - native context: the ordinary Pi composer (`composePi`) with the private
 *   agent dir moved into a disposable per-invocation root; base auth/models
 *   stay at their ordinary lexical paths and are never opened here;
 * - cwd: the caller's (T3's) cwd, never the manifest profile cwd;
 * - environment: the ordinary minimal child environment (`childEnvironment`),
 *   so stale T3 values are not inherited;
 * - stdio: inherited, so stdout carries only stock Pi RPC JSONL and every
 *   diagnostic goes to stderr;
 * - lifetime: the caller-owned process group (`launch/lifetime.ts` adapter
 *   branch): no forwarding, reap the host, clean up once, native status out.
 *
 * State: `STATE_ROOT/integrations/t3/profiles/PROFILE/VARIANT/`
 * - `invocations/ID/` (owner.json, host.json, host files, private agent dir):
 *   disposable, removed after the host is reaped; a root left by a KILL is
 *   removed by a later launch only once its hprof owner AND host are
 *   verifiably dead (`ownership.ts`);
 * - `sessions/` and `session-owners/`: persistent native transcripts and their
 *   owner records/leases (`ownership.ts`). Never removed here.
 *
 * - process group: tool shells (model bash and stock RPC bash) and selected
 *   stdio MCP servers stay in the caller's group (`processGroup: "caller"`),
 *   so T3's group TERM/KILL reaches every descendant.
 *
 * Role admission is an explicit seam (`T3RolePolicy`). The default admits the
 * two no-turn roles, the offline, extension- and tool-disabled CLI fork
 * (persistent, owned) and real sessions (fresh or owned `--session`) with
 * default or `--tools`-bounded tools, provider modules and selected profile
 * MCP, all under T3's hook prepared by `supervision.ts`. Tools and MCP are
 * refused without a supervision hook.
 */
import { Context, Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Manifest } from "../../domain/manifest.ts"
import { viewContext } from "../../domain/plan.ts"
import { resolveProfile } from "../../domain/skills.ts"
import { warnSkipped } from "../../reporting/skipped.ts"
import { pathToFileURL } from "node:url"
import { isAbsoluteWithoutTraversal } from "../../domain/paths.ts"
import { childEnvironment, defaultContribution } from "../../launch/invocation.ts"
import { type NativeOutcome, observeCallerGroupSignals, spawnCallerGroupChild } from "../../launch/lifetime.ts"
import { composePi } from "../../native/compose.ts"
import { TESTED_PI_HOST_VERSIONS } from "../../native/pi/context.ts"
import { PI_HOST_CONFIG_FILE } from "../../native/pi/context-host.ts"
import { callerGroupMcpRefusal, PI_MCP_MODULE, selectMcp } from "../../native/pi/mcp.ts"
import { PI_SESSION_HOST_FILE, type SessionHostConfig, sessionHostFiles, type SessionStartup } from "../../native/pi/session-host.ts"
import { processStartIdentity, T3_OWNERSHIP_MODULE, type T3OwnershipModule, type T3OwnershipOptions, t3OwnershipSource, t3StatePath, t3StateSegments } from "./ownership.ts"
import { type ModelFlags, t3Error, type T3Invocation } from "./roles.ts"
import { isT3EnvironmentKey, prepareT3Supervision } from "./supervision.ts"
import { bridgeBindingOptions, type BridgeModuleSource, bridgeSelection, bridgeWrapperSource, inspectBridgeModule, isBridgePackage, SUPPORTED_BRIDGE } from "./bridge.ts"
import { bridgeContextStamp } from "./bridge-context.ts"

/** The bound Bridge loading wrapper, written next to the session host. */
export const BRIDGE_WRAPPER_FILE = "hprof-claude-bridge.mjs"

/** Startup intent; the host maps persistent kinds into the owned profile/variant store. */
export type T3SessionStartup =
  | { readonly kind: "memory" }
  | { readonly kind: "fresh" }
  | { readonly kind: "file"; readonly file: string }
  | { readonly kind: "fork"; readonly source: string }

/** What an admitted role runs with. */
export interface T3HostRole {
  readonly sessions: T3SessionStartup
  /** `default` tools require `supervise`. */
  readonly tools: SessionHostConfig["tools"]
  /** Bounded `--tools` allowlist (with `default` tools only). */
  readonly toolNames?: ReadonlyArray<string>
  /** Load the profile's declared provider modules ("selected modules"). */
  readonly providerModules: boolean
  /** Load the profile's selected MCP servers (requires `supervise`). */
  readonly mcp?: boolean
  readonly selection: ModelFlags
  /** `none`: file-only (no model catalog or active model), for a CLI fork without model flags. */
  readonly models?: "none"
  /**
   * T3's literal `--extension` hook. The host prepares it (decision D05) once the private invocation
   * root exists and before the session host starts: verified reviewed bytes copied privately, mode,
   * thread and MCP values validated. Nothing tool-bearing starts without it.
   */
  readonly supervise?: { readonly hookPath: string }
}

export interface T3RolePolicyService {
  readonly admit: (invocation: T3Invocation) => Effect.Effect<T3HostRole, ReturnType<typeof t3Error>>
}

/**
 * Default admission. Inventory: selected skills and provider modules, no tools, no MCP, no T3 hook.
 * Capability/text helper: every provider/profile/builtin/T3 extension and every tool disabled;
 * selected skills retained. CLI fork: like the capability role, but persistent and owned (source
 * validated, distinct target in the caller cwd); without model flags it is file-only (no model). Real session: fresh or owned `--session FILE`,
 * default tools (or the bounded `--tools` selection), provider modules and selected profile MCP, all
 * under T3's prepared supervision hook.
 */
export const defaultRoleAdmission = (invocation: T3Invocation): Effect.Effect<T3HostRole, ReturnType<typeof t3Error>> => {
  const { role } = invocation
  if (role.role === "inventory") return Effect.succeed({ sessions: { kind: "memory" }, tools: "none", providerModules: true, selection: role.selection })
  if (role.role === "capability") return Effect.succeed({ sessions: { kind: "memory" }, tools: "none", providerModules: false, selection: role.selection })
  // T3's pinned fork argv has no model flags: a file operation, served without any provider or active model.
  if (role.role === "fork") return Effect.succeed({ sessions: { kind: "fork", source: role.source }, tools: "none", providerModules: false, selection: role.selection, ...(Object.keys(role.selection).length === 0 ? { models: "none" as const } : {}) })
  if (role.role === "real") {
    return Effect.succeed({
      sessions: role.startup.kind === "session" ? { kind: "file", file: role.startup.file } : { kind: "fresh" },
      tools: "default",
      ...(role.tools !== undefined ? { toolNames: role.tools.split(",") } : {}),
      providerModules: true,
      mcp: true,
      selection: role.selection,
      supervise: { hookPath: role.hook }
    })
  }
  return Effect.fail(t3Error("T3_ROLE_UNSUPPORTED", `the ${role.role} role is not hosted`))
}

export const T3RolePolicy = Context.Reference<T3RolePolicyService>("hprof/integrations/t3/RolePolicy", {
  defaultValue: () => ({ admit: defaultRoleAdmission })
})

export class T3HostExit extends Schema.TaggedError<T3HostExit>()("T3HostExit", { code: Schema.String, message: Schema.String }) {}

export const invocationsDirectory = (stateRoot: string, profile: string, variant: string) =>
  t3StatePath(stateRoot, t3StateSegments(profile, variant).invocations)

const unsafe = () => t3Error("T3_UNSAFE_PATH", "the T3 invocation directory and its parents under the state root must be real directories, not links")

/** Create `stateRoot/segments...` as real private directories, refusing any link on the way. */
const privateDirectory = (stateRoot: string, segments: ReadonlyArray<string>) =>
  Effect.try({
    try: () => {
      fs.mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
      if (!fs.lstatSync(stateRoot).isDirectory()) throw unsafe()
      let current = stateRoot
      for (const segment of segments) {
        current = path.join(current, segment)
        // Concurrent launches create the same parents: an existing entry is fine if it is a real directory.
        try {
          fs.mkdirSync(current, { mode: 0o700 })
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        }
        if (!fs.lstatSync(current).isDirectory()) throw unsafe()
      }
      return current
    },
    catch: (error) => (error instanceof Error && (error as any)._tag === "T3Error" ? error as ReturnType<typeof t3Error> : unsafe())
  })

/**
 * Compose and run one admitted role for a canonical profile/variant; resolves
 * with the host's native status once it has been reaped and the invocation
 * cleaned up. The ordinary `pi` variant never injects Bridge; the
 * claude-bridge variant replaces its one declared pi-claude-bridge module by
 * the bound wrapper (inventory only: real Bridge sessions are refused before
 * this, extension-disabled roles never load it, and a claude-bridge CLI fork
 * is gated by the Bridge context stamp).
 *
 * Order for a real session: resolve the CURRENT profile (skills, provider
 * modules, selected MCP, preferences) -> create the private invocation root
 * -> prepare T3 supervision inside it (verified hook copy, validated mode/
 * thread/MCP values, profile MCP collision checks) -> write the host files
 * (no secret in any of them) -> start the host with the minimal child
 * environment, every stale T3 value scrubbed and only the validated values
 * added in memory. Any refusal happens before a tool can activate.
 */
export const runT3Host = Effect.fnUntraced(function*(manifest: Manifest, invocation: T3Invocation, pi: { readonly root: string; readonly node: string; readonly version: string }, callerCwd: string = process.cwd()) {
  const admitted = yield* (yield* T3RolePolicy).admit(invocation)
  if ((admitted.tools !== "none" || admitted.mcp === true) && admitted.supervise === undefined) {
    return yield* t3Error("T3_HOST_UNAVAILABLE", "session tools and MCP need T3's supervision hook; no Pi session was started")
  }
  if (admitted.toolNames !== undefined && admitted.tools !== "default") {
    return yield* t3Error("T3_ROLE_UNSUPPORTED", "a tool selection needs a tool-bearing role")
  }
  if (admitted.supervise !== undefined && !isAbsoluteWithoutTraversal(admitted.supervise.hookPath)) {
    return yield* t3Error("T3_HOST_UNAVAILABLE", "the supervision hook must be an absolute path")
  }
  if (!fs.existsSync(path.join(pi.root, "dist", "index.js"))) {
    return yield* t3Error("T3_HOST_UNAVAILABLE", "the bound Pi package has no public SDK entry (dist/index.js); no Pi session was started")
  }
  const { profile, variant } = invocation
  const cwd = yield* Effect.try({
    try: () => fs.realpathSync(callerCwd),
    catch: () => t3Error("T3_HOST_UNAVAILABLE", "the caller working directory is not accessible")
  })
  const selection = yield* resolveProfile(manifest, profile)
  yield* warnSkipped(selection.skipped)
  const context = yield* viewContext(manifest, profile, "pi")
  const definition = manifest.data.profiles[profile]!
  // Explicitly selected profile MCP only (base ∪ add − exclude); no ambient discovery.
  const mcpSelected = admitted.mcp === true && manifest.data.version === 2
    ? yield* Effect.fromResult(selectMcp(manifest.data.mcp, definition.mcp)).pipe(
      Effect.mapError((error) => t3Error("T3_PI_UNQUALIFIED", `profile MCP selection: ${error.message}`))
    )
    : []
  const unhostable = callerGroupMcpRefusal(mcpSelected)
  if (unhostable !== undefined) return yield* t3Error("T3_PI_UNQUALIFIED", unhostable)
  const id = randomUUID()
  const segments = t3StateSegments(profile, variant)
  const root = path.join(t3StatePath(context.stateRoot, segments.invocations), id)
  const sessionsDir = t3StatePath(context.stateRoot, segments.sessions)
  const ownersDir = t3StatePath(context.stateRoot, segments.owners)
  const persistent = admitted.sessions.kind !== "memory"
  const agentDir = path.join(root, "agent")
  const hostDir = path.join(root, "host")
  const composition = yield* composePi({
    profileId: profile,
    ...(manifest.data.native?.pi ? { manifestPolicy: manifest.data.native.pi } : {}),
    ...(definition.native?.pi ? { profilePolicy: definition.native.pi } : {}),
    privateRoot: agentDir,
    target: { executable: manifest.data.targets.pi?.executable ?? "pi", prefixArgs: [] },
    skills: selection.selected.map((skill) => skill.id),
    // Probes and the CLI fork never start or authenticate MCP servers.
    mcp: mcpSelected,
    preferences: definition.settings?.pi ?? {},
    mcpProcessGroup: "caller"
  })
  if ("refused" in composition.launch) {
    return yield* t3Error("T3_PI_UNQUALIFIED", `Pi native context not ready (${composition.launch.refused.code}): ${composition.launch.refused.message}`)
  }
  if (composition.nativeContext.route !== "sdk-host") {
    return yield* t3Error("T3_HOST_UNAVAILABLE", `the T3 host supports the shared sdk-host Pi route only (profile route: ${composition.nativeContext.route})`)
  }
  const launch = composition.launch
  // The ordinary composer's own host config: package, base and declared module paths, MCP module, default origins.
  const ordinary = JSON.parse(composition.generated.find((file) => file.relative === PI_HOST_CONFIG_FILE)!.content)
  if (ordinary.piPackage !== pi.root) return yield* t3Error("T3_PI_UNQUALIFIED", "the composed Pi package differs from the bound package")
  const mcpModule = composition.generated.find((file) => file.relative === PI_MCP_MODULE)
  const declared: ReadonlyArray<string> = (ordinary.extensions as ReadonlyArray<string>).filter((entry) => entry !== PI_MCP_MODULE)
  // claude-bridge: exactly one declared pi-claude-bridge module, metadata-qualified here (no code runs);
  // it is replaced by the bound wrapper, never loaded alongside an unbound copy.
  const bridgeVariant = variant === "claude-bridge"
  const bridgeDeclared = bridgeVariant ? declared.filter(isBridgePackage) : []
  const providerPaths = declared.filter((entry) => !bridgeDeclared.includes(entry))
  let bridgeModule: BridgeModuleSource | undefined
  if (bridgeVariant && (admitted.providerModules || persistent)) {
    if (bridgeDeclared.length !== 1) {
      return yield* t3Error("T3_BRIDGE_UNQUALIFIED", `the claude-bridge variant needs exactly one declared pi-claude-bridge provider module (found ${bridgeDeclared.length}); nothing was installed, guessed or substituted`)
    }
    bridgeModule = yield* inspectBridgeModule(bridgeDeclared[0]!)
  }
  // Extension-disabled roles cannot serve an explicit claude-bridge selection: refused, never substituted.
  if (!admitted.providerModules) yield* Effect.fromResult(bridgeSelection(admitted.selection, { load: false, reason: "extensions-disabled" }))
  // Bridge-owned sessions carry the current nonsecret context stamp (D07); persistent claude-bridge starts compare it.
  const bridgeContext = bridgeVariant && persistent && bridgeModule
    ? bridgeContextStamp({ profile, variant, skills: selection.selected, module: bridgeModule.identity, policy: SUPPORTED_BRIDGE.policy })
    : undefined
  const bridgeWrapper = admitted.providerModules && bridgeModule ? path.join(hostDir, BRIDGE_WRAPPER_FILE) : undefined
  /** The session host config; the supervision hook path is known only once it has been prepared. */
  const hostConfig = (hookPath: string | undefined): SessionHostConfig => ({
    version: 1,
    mode: "rpc",
    namespace: `t3/${profile}/${variant}`,
    piPackage: ordinary.piPackage,
    testedPiVersions: TESTED_PI_HOST_VERSIONS,
    baseAgentDir: ordinary.baseAgentDir,
    privateAgentDir: agentDir,
    cwd,
    offline: true,
    sessions: hostStartup(admitted.sessions, sessionsDir, { sessionsDir, ownersDir, profile, variant, cwd, invocation: id, ...(bridgeContext ? { context: bridgeContext } : {}) }),
    resources: {
      skills: selection.selected.map((skill) => skill.path),
      // T3's hook first: it owns the T3 MCP namespace before any other registration.
      extensions: [
        ...(hookPath !== undefined ? [hookPath] : []),
        ...(admitted.providerModules ? providerPaths : []),
        ...(bridgeWrapper !== undefined ? [bridgeWrapper] : []),
        ...(mcpModule !== undefined ? [path.join(hostDir, PI_MCP_MODULE)] : [])
      ],
      // The ordinary host config keeps MCP builtins apart from provider extensions (skipped there under --no-mcp).
      builtins: mcpModule !== undefined ? (ordinary.mcpBuiltins ?? []) : []
    },
    tools: admitted.tools,
    ...(admitted.toolNames !== undefined ? { toolNames: admitted.toolNames } : {}),
    processGroup: "caller",
    ...(admitted.models !== undefined ? { models: admitted.models } : {}),
    settings: composition.settings,
    selection: admitted.selection,
    defaults: ordinary.defaults ?? {}
  })
  // Ordinary minimal child environment (platform + declared names + MCP references); every inherited
  // T3_*/T3CODE_* value is dropped for every role. A real session then adds ONLY validated values.
  // A file-only fork does no provider, MCP or extension work: platform and private-root names only,
  // so a declared provider key cannot make the SDK activate a model there.
  const fileOnly = admitted.models === "none"
  const baseEnv = Object.fromEntries(Object.entries(childEnvironment({
    agent: "pi",
    executable: pi.node,
    prefixArgs: [],
    cwd,
    privateRoot: agentDir,
    selected: [],
    environment: { inheritedNames: fileOnly ? [] : manifest.data.targets.pi?.env ?? [], rootVariable: "PI_CODING_AGENT_DIR" }
  }, process.env, { ...defaultContribution, envNames: fileOnly ? [] : launch.envNames })).filter(([name]) => !isT3EnvironmentKey(name)))

  let hostPid: number | undefined
  let ownership: T3OwnershipModule | undefined
  return yield* Effect.scoped(Effect.gen(function*() {
    // From here until cleanup is done, group signals are observed, never forwarded.
    const signals = yield* observeCallerGroupSignals
    return yield* Effect.acquireUseRelease(
      Effect.gen(function*() {
        const parent = yield* privateDirectory(context.stateRoot, segments.invocations)
        if (persistent) {
          yield* privateDirectory(context.stateRoot, segments.sessions)
          yield* privateDirectory(context.stateRoot, segments.owners)
        }
        return yield* Effect.try({
          try: () => {
            const dir = path.join(parent, id)
            fs.mkdirSync(dir, { mode: 0o700 })
            fs.writeFileSync(path.join(dir, "owner.json"), `${JSON.stringify({ version: 1, kind: "hprof-t3-invocation", token: randomUUID(), pid: process.pid, host: os.hostname(), started: processStartIdentity(process.pid), namespace: `t3/${profile}/${variant}`, role: invocation.role.role })}\n`, { flag: "wx", mode: 0o600 })
            fs.mkdirSync(path.join(dir, "agent"), { mode: 0o700 })
            fs.mkdirSync(path.join(dir, "host"), { mode: 0o700 })
            return dir
          },
          catch: () => t3Error("T3_HOST_UNAVAILABLE", "could not prepare the private invocation directory")
        })
      }),
      (dir) =>
        Effect.gen(function*() {
          // Supervision AFTER the private root exists and BEFORE any host file or tool: refusals start nothing.
          const supervision = admitted.supervise === undefined ? undefined : yield* prepareT3Supervision({
            hookPath: admitted.supervise.hookPath,
            invocationRoot: dir,
            callerCwd: cwd,
            environment: process.env,
            piVersion: pi.version,
            profileMcpServers: mcpSelected
          })
          const config = hostConfig(supervision?.extensionPath)
          // Bound Bridge: literal options with a private state dir under this invocation root.
          const bridgeFile = bridgeWrapper === undefined || bridgeModule === undefined ? undefined : yield* Effect.gen(function*() {
            const stateDir = path.join(dir, "bridge")
            yield* Effect.try({ try: () => fs.mkdirSync(stateDir, { mode: 0o700 }), catch: () => t3Error("T3_HOST_UNAVAILABLE", "could not create the private Bridge state directory") })
            const options = yield* Effect.fromResult(bridgeBindingOptions({ baseAgentDir: ordinary.baseAgentDir, stateDir }))
            return { relative: BRIDGE_WRAPPER_FILE, content: bridgeWrapperSource(bridgeModule, options) }
          })
          yield* Effect.try({
            try: () => {
              const extra = [
                { relative: T3_OWNERSHIP_MODULE, content: t3OwnershipSource },
                ...(mcpModule !== undefined ? [mcpModule] : []),
                ...(bridgeFile !== undefined ? [bridgeFile] : [])
              ]
              for (const file of sessionHostFiles(config, extra)) {
                fs.writeFileSync(path.join(dir, "host", file.relative), file.content, { flag: "wx", mode: 0o600 })
              }
            },
            catch: () => t3Error("T3_HOST_UNAVAILABLE", "could not write the session host files")
          })
          // Memory only: the validated T3 values never reach a file.
          const env: Record<string, string> = { ...baseEnv, ...Object.fromEntries(supervision?.environment ?? []) }
          ownership = yield* Effect.tryPromise({
            try: () => import(pathToFileURL(path.join(dir, "host", T3_OWNERSHIP_MODULE)).href) as Promise<T3OwnershipModule>,
            catch: () => t3Error("T3_HOST_UNAVAILABLE", "could not load the session ownership protocol")
          })
          // Disposable roots of verifiably dead invocations only; never sessions or live/unknown owners.
          yield* Effect.sync(() => {
            try {
              ownership!.recoverInvocations(path.dirname(dir), id)
            } catch {
              // recovery is opportunistic; a failure retains state
            }
          })
          const observed = signals.observed()
          // The group was signalled before the host existed: do not start one.
          if (observed.length > 0) return { code: null, signal: observed[0]! } satisfies NativeOutcome
          return yield* spawnCallerGroupChild(pi.node, [path.join(dir, "host", PI_SESSION_HOST_FILE)], {
            cwd,
            env,
            onSpawn: (pid) => {
              hostPid = pid
              fs.writeFileSync(path.join(dir, "host.json"), `${JSON.stringify({ version: 1, kind: "hprof-t3-session-host", pid, host: os.hostname(), started: ownership!.processIdentity(pid) })}\n`, { flag: "wx", mode: 0o600 })
            }
          }).pipe(Effect.mapError(() => t3Error("T3_LAUNCHER_UNQUALIFIED", "the bound Node could not start the Pi session host")))
        }),
      // Runs once, after the host was reaped (or after a refusal): its own leases (if a signal or crash
      // skipped its exit handler), then the disposable invocation state. Persistent transcripts never live here.
      (dir) =>
        Effect.sync(() => {
          if (persistent && hostPid !== undefined && ownership) {
            try {
              ownership.releaseInvocationLeases(ownersDir, id, hostPid)
            } catch {
              // a lease left behind is recovered later as a dead owner
            }
          }
          fs.rmSync(dir, { recursive: true, force: true })
        })
    )
  }))
})

/** Map a startup intent into the host config; persistent kinds bind the T3 ownership policy. */
const hostStartup = (startup: T3SessionStartup, dir: string, options: T3OwnershipOptions): SessionStartup => {
  const policy = { module: T3_OWNERSHIP_MODULE, options: { ...options } }
  switch (startup.kind) {
    case "memory": return { kind: "memory" }
    case "fresh": return { kind: "fresh", dir, policy }
    case "file": return { kind: "file", file: startup.file, dir, policy }
    case "fork": return { kind: "fork", source: startup.source, dir, policy }
  }
}
