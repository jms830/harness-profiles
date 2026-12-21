/**
 * T3 supervision compatibility for real Pi sessions (adapter decision D05, acceptance A19-A23).
 *
 * T3 Code's generated permission hook stays the authority for every real session tool call, with
 * or without MCP. hprof only decides whether the hook it was handed is one it has reviewed, and
 * prepares a private copy plus the minimal environment the hook reads. One call does it all:
 * {@link prepareT3Supervision}. The T3 host (`host.ts`) calls it for every real session, inside the
 * private invocation root and before the session host (and so any tool) starts.
 *
 * What is checked, all before anything is written or any tool can activate:
 * - runtime mode: `T3_PI_RUNTIME_MODE` must be one of the hook's four literals. The hook itself
 *   treats a missing/invalid value as full-access; that fallback is never taken here.
 * - hook provenance: the `--extension` path T3 passed must equal `T3_PI_MCP_EXTENSION_PATH` and the
 *   path T3 derives from its own config (`resolveBaseDir` -> `<baseDir>/caches/pi-t3-mcp-extension.ts`,
 *   apps/server/src/os-jank.ts and config.ts at the pinned commit). It must be a canonical regular
 *   file (no link anywhere on the path). A basename or a loopback endpoint is not trust.
 * - hook version: the file's sha256 must be a reviewed rendering in {@link REVIEWED_T3_HOOKS} for
 *   the bound Pi version. Unknown, tampered or truncated bytes refuse readiness.
 * - thread and MCP: `T3CODE_THREAD_ID` is required; `T3_MCP_URL`/`T3_MCP_BEARER_TOKEN` come as a
 *   pair or not at all. `T3_MCP_BROWSER_TOOLS` (`0`/`1`, prompt text only) is kept with the pair. Selected profile MCP servers are kept unless their Pi namespace collides
 *   with T3's (`mcp__t3_code__`, normalized) or they claim T3's endpoint/credential.
 *
 * Then the REVIEWED public bytes (not the incoming file) are written read-only into the private
 * invocation root, outside the caller's workspace, and that one canonical path is both the path to
 * load and the `T3_PI_MCP_EXTENSION_PATH` the hook uses to attribute its own read-only MCP tools.
 *
 * Secrets: the endpoint and token live only in the returned `environment` Map (JSON-serializes as
 * `{}`); nothing here writes, logs or puts them in an error message. The caller merges the Map into
 * the existing minimal child environment at the final host boundary. Probes (inventory, capability)
 * must not call this and must drop every {@link isT3EnvironmentKey} name.
 *
 * Trust boundary: these are tool-call supervision guarantees through T3's hook. Extensions are
 * trusted code and are not sandboxed. The stock RPC `bash` command is a controller (T3) command,
 * not a model tool call; pinned T3 never sends it.
 */
import { Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { inside, isSingleLineText } from "../../domain/paths.ts"
import { configValueParts, type SelectedMcpServer } from "../../native/pi/mcp.ts"
import { T3_PI_HOOK_886F8E20 } from "./supervision-hook-886f8e20.ts"
import { T3_PI_HOOK_99D6D45F } from "./supervision-hook-99d6d45f.ts"

export const T3_HOOK_FILENAME = "pi-t3-mcp-extension.ts"
/** Private subdirectory of the invocation root holding the verified hook copy. */
export const T3_SUPERVISION_DIRECTORY = "t3-supervision"

export const T3_ENV = {
  runtimeMode: "T3_PI_RUNTIME_MODE",
  hookPath: "T3_PI_MCP_EXTENSION_PATH",
  mcpUrl: "T3_MCP_URL",
  mcpToken: "T3_MCP_BEARER_TOKEN",
  /** Hook-read prompt toggle (`0`/`1`) that T3 sets alongside its MCP endpoint; it only adds browser guidance text. */
  browserTools: "T3_MCP_BROWSER_TOOLS",
  threadId: "T3CODE_THREAD_ID"
} as const

/** Every T3-originated environment name (`T3_*`, `T3CODE_*`): never inherited, only set from a prepared result. */
export const isT3EnvironmentKey = (name: string): boolean => /^T3(?:CODE)?_/.test(name)

export const T3_RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const
export type T3RuntimeMode = typeof T3_RUNTIME_MODES[number]

/** A reviewed rendering of T3's public hook: the only bytes hprof will load as supervision authority. */
export interface T3HookCompatibility {
  readonly id: string
  readonly t3Commit: string
  /** sha256 of mcpExtensionSource.ts (the template), for review traceability only. */
  readonly templateSourceSha256: string
  /** sha256 of the rendered UTF-8 hook: the value matched against T3's materialized file. */
  readonly renderedSha256: string
  readonly piVersions: ReadonlyArray<string>
  readonly source: string
}

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

export const REVIEWED_T3_HOOKS: ReadonlyArray<T3HookCompatibility> = [{
  id: "t3-886f8e20/pi-1.4.0",
  t3Commit: "886f8e20d2c706867ec29f0a7a21ccdd1f0765f8",
  templateSourceSha256: "afe66df4f99f24c0ef1a1a8a80732a594e451a51f78d47aadbaa53a0eff628a4",
  renderedSha256: "0c8652b3bb5bb88c368ff7736c5dd06b7cdba74d42e82ebb598080412eb6bf0e",
  piVersions: ["1.4.0"],
  source: T3_PI_HOOK_886F8E20
}, {
  id: "t3-99d6d45f/pi-1.4.0",
  t3Commit: "99d6d45f770c4c3a0be349919c6be9fa1b1523df",
  templateSourceSha256: "1abbb113fa64ca13d7634b3181d71eb8f4e4e045bb9a3852ad71cc282dfadf43",
  renderedSha256: "78e6f8c2b891b4679a713f6285dff62ab959baa83acf619c857fb17b45e1467b",
  piVersions: ["1.4.0"],
  source: T3_PI_HOOK_99D6D45F
}]

export const T3SupervisionCode = Schema.Literals([
  "T3_SUPERVISION_MODE_MISSING",
  "T3_SUPERVISION_MODE_INVALID",
  "T3_SUPERVISION_THREAD_INVALID",
  "T3_SUPERVISION_HOOK_MISSING",
  "T3_SUPERVISION_HOOK_PATH_MISMATCH",
  "T3_SUPERVISION_HOOK_PROVENANCE",
  "T3_SUPERVISION_HOOK_UNKNOWN",
  "T3_SUPERVISION_PI_UNQUALIFIED",
  "T3_SUPERVISION_MCP_INVALID",
  "T3_SUPERVISION_MCP_RESERVED",
  "T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL",
  "T3_SUPERVISION_PRIVATE_ROOT_UNSAFE"
])
export type T3SupervisionCode = typeof T3SupervisionCode.Type
/** Messages name variables, flags and servers only, never a value received from the environment. */
export class T3SupervisionError extends Schema.TaggedError<T3SupervisionError>()("T3SupervisionError", {
  code: T3SupervisionCode,
  message: Schema.String
}) {}
const refuse = (code: T3SupervisionCode, message: string) => new T3SupervisionError({ code, message })

export interface T3SupervisionInput {
  /** The literal `--extension` value from T3's real-session argv. */
  readonly hookPath: string
  /** This invocation's private root (a real directory hprof created); the hook copy goes beneath it. */
  readonly invocationRoot: string
  /** T3's caller cwd: the workspace the hook auto-accepts edits in. The hook copy must be outside it. */
  readonly callerCwd: string
  /** The incoming environment T3 started the facade with. Only T3 names and HOME are read. */
  readonly environment: Readonly<Record<string, string | undefined>>
  /** Bound Pi package version; the hook rendering must be reviewed for it. */
  readonly piVersion: string
  /** Profile MCP servers already selected by the ordinary resolver. */
  readonly profileMcpServers: ReadonlyArray<SelectedMcpServer>
  /**
   * T3 data directory when T3 was started with `--base-dir` (not visible in the child environment).
   * Default: T3's own rule, `T3CODE_HOME` or `HOME/.t3`.
   */
  readonly t3BaseDir?: string
}

export interface T3Supervision {
  /** Canonical path of the verified private hook: pass it as the only T3 extension path. */
  readonly extensionPath: string
  readonly runtimeMode: T3RuntimeMode
  /**
   * The ONLY T3 additions for the child: mode, hook path (= extensionPath), thread id and, when T3
   * supplied them, MCP endpoint/token and the browser-guidance toggle. In memory only; never serialize.
   */
  readonly environment: ReadonlyMap<string, string>
  readonly mcp: "t3-endpoint" | "none"
  /** Profile MCP servers, unchanged, after the collision/credential-owner checks. */
  readonly profileMcpServers: ReadonlyArray<SelectedMcpServer>
  readonly compatibility: Omit<T3HookCompatibility, "source">
}

const MAX_HOOK_BYTES = 1024 * 1024
/**
 * A T3 thread id. Delegated-task threads embed percent-encoded command ids
 * (`thread:delegated-task:command%3Amcp%3A<uuid>%3Adelegate-task%3A<uuid>`), and nested
 * delegation encodes again (`%253A`), so well-formed `%XX` escapes are allowed and the bound is generous.
 */
const THREAD_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._:~-]|%[0-9A-Fa-f]{2}){0,1023}$/
const TOKEN = /^[\x21-\x7e]{1,4096}$/
const T3_ALIAS_NAMESPACE = "mcp__t3_code__"

const present = (env: T3SupervisionInput["environment"], name: string): string | undefined => {
  const value = env[name]
  return value !== undefined && value.length > 0 ? value : undefined
}

/** T3's `resolveBaseDir` (pinned os-jank.ts): trimmed raw value with `~` expansion, else `HOME/.t3`. */
const t3BaseDirectory = (raw: string | undefined, home: string): string => {
  if (raw === undefined || raw.trim() === "") return path.join(home, ".t3")
  const value = raw.trim()
  if (value === "~") return path.resolve(home)
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.resolve(path.join(home, value.slice(2)))
  return path.resolve(value)
}

const normalizedUrl = (value: string): string | undefined => {
  if (!URL.canParse(value)) return undefined
  const url = new URL(value)
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`
}

/** Pi's MCP tool prefix for a server (`mcp__<server>__`, `[^A-Za-z0-9_]` -> `_`), lowercased for lookalikes. */
const piNamespace = (server: string) => `mcp__${server}__`.replace(/[^A-Za-z0-9_]/g, "_").toLowerCase()

const strings = (value: unknown): ReadonlyArray<string> =>
  typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(strings)
    : value !== null && typeof value === "object" ? Object.values(value).flatMap(strings)
    : []

const checkProfileMcp = (servers: ReadonlyArray<SelectedMcpServer>, t3Endpoint: string | undefined): T3SupervisionError | undefined => {
  const endpoint = t3Endpoint === undefined ? undefined : normalizedUrl(t3Endpoint)
  for (const server of servers) {
    if (piNamespace(server.name).startsWith(T3_ALIAS_NAMESPACE)) {
      return refuse("T3_SUPERVISION_MCP_RESERVED", `profile MCP server ${server.name} collides with the reserved T3 namespace mcp__t3_code__/mcp__t3-code__; rename or exclude it`)
    }
    for (const text of strings(server.config)) {
      const refs = (configValueParts(text) ?? []).flatMap((part) => ("env" in part ? [part.env] : []))
      if (refs.some(isT3EnvironmentKey)) {
        return refuse("T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL", `profile MCP server ${server.name} references a T3 environment variable; T3's hook is the only owner of T3 MCP credentials`)
      }
      if (endpoint !== undefined && normalizedUrl(text) === endpoint) {
        return refuse("T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL", `profile MCP server ${server.name} targets the T3 MCP endpoint; T3's hook is the only owner of T3 MCP credentials`)
      }
    }
  }
  return undefined
}

interface Validated {
  readonly mode: T3RuntimeMode
  readonly threadId: string
  readonly mcp: { readonly url: string; readonly token: string; readonly browserTools: "0" | "1" | undefined } | undefined
  readonly hook: T3HookCompatibility
  readonly root: string
}

/** Every check that needs no write. Reads only the incoming hook file and path metadata. */
const validate = (input: T3SupervisionInput): T3SupervisionError | Validated => {
  const env = input.environment
  const rawMode = env[T3_ENV.runtimeMode]
  if (rawMode === undefined || rawMode === "") return refuse("T3_SUPERVISION_MODE_MISSING", `${T3_ENV.runtimeMode} is not set; refusing rather than letting the hook default to full-access`)
  if (!(T3_RUNTIME_MODES as ReadonlyArray<string>).includes(rawMode)) return refuse("T3_SUPERVISION_MODE_INVALID", `${T3_ENV.runtimeMode} is not one of ${T3_RUNTIME_MODES.join(", ")}`)
  const mode = rawMode as T3RuntimeMode

  const threadId = present(env, T3_ENV.threadId)
  if (threadId === undefined || !THREAD_ID.test(threadId)) return refuse("T3_SUPERVISION_THREAD_INVALID", `${T3_ENV.threadId} is missing or not a T3 thread id`)

  const url = present(env, T3_ENV.mcpUrl)
  const token = present(env, T3_ENV.mcpToken)
  if ((url === undefined) !== (token === undefined)) return refuse("T3_SUPERVISION_MCP_INVALID", `${T3_ENV.mcpUrl} and ${T3_ENV.mcpToken} must be set together or not at all`)
  if (url !== undefined) {
    const parsed = isSingleLineText(url) && URL.canParse(url) ? new URL(url) : undefined
    if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username !== "" || parsed.password !== "") {
      return refuse("T3_SUPERVISION_MCP_INVALID", `${T3_ENV.mcpUrl} is not an http(s) URL without embedded credentials`)
    }
    if (!TOKEN.test(token!)) return refuse("T3_SUPERVISION_MCP_INVALID", `${T3_ENV.mcpToken} is not a bearer token`)
  }
  const browserTools = present(env, T3_ENV.browserTools)
  if (browserTools !== undefined && browserTools !== "0" && browserTools !== "1") return refuse("T3_SUPERVISION_MCP_INVALID", `${T3_ENV.browserTools} must be 0 or 1`)
  const collision = checkProfileMcp(input.profileMcpServers, url)
  if (collision) return collision

  const envHook = present(env, T3_ENV.hookPath)
  if (!input.hookPath || envHook === undefined) return refuse("T3_SUPERVISION_HOOK_MISSING", `a real session needs T3's --extension hook and ${T3_ENV.hookPath}`)
  if (input.hookPath !== envHook) return refuse("T3_SUPERVISION_HOOK_PATH_MISMATCH", `--extension and ${T3_ENV.hookPath} name different hooks`)
  const home = present(env, "HOME")
  if (home === undefined || !path.isAbsolute(home)) return refuse("T3_SUPERVISION_HOOK_PROVENANCE", "HOME is needed to derive T3's hook location")
  const expected = path.join(t3BaseDirectory(input.t3BaseDir ?? present(env, "T3CODE_HOME"), home), "caches", T3_HOOK_FILENAME)
  if (input.hookPath !== expected) return refuse("T3_SUPERVISION_HOOK_PROVENANCE", "the hook is not at the location T3 materializes it (<T3 base dir>/caches/pi-t3-mcp-extension.ts)")

  let bytes: Buffer
  try {
    const stat = fs.lstatSync(expected)
    if (!stat.isFile() || stat.size > MAX_HOOK_BYTES) return refuse("T3_SUPERVISION_HOOK_PROVENANCE", "the T3 hook is not a regular file")
    if (fs.realpathSync(expected) !== expected) return refuse("T3_SUPERVISION_HOOK_PROVENANCE", "the T3 hook path passes through a link; only a canonical path is accepted")
    bytes = fs.readFileSync(expected)
  } catch {
    return refuse("T3_SUPERVISION_HOOK_MISSING", "the T3 hook file is not readable")
  }
  const hash = sha256(bytes)
  const hook = REVIEWED_T3_HOOKS.find((entry) => entry.renderedSha256 === hash)
  if (hook === undefined) return refuse("T3_SUPERVISION_HOOK_UNKNOWN", "the T3 hook is not a reviewed version (unknown, edited or tampered bytes); update hprof's compatibility mapping after review")
  if (!isSingleLineText(input.piVersion) || input.piVersion.trim() === "") return refuse("T3_SUPERVISION_PI_UNQUALIFIED", "Pi version is missing or unreadable")

  let root: string
  try {
    const stat = fs.lstatSync(input.invocationRoot)
    if (!stat.isDirectory()) return refuse("T3_SUPERVISION_PRIVATE_ROOT_UNSAFE", "the invocation root is not a real directory")
    root = fs.realpathSync(input.invocationRoot)
    if (inside(fs.realpathSync(input.callerCwd), root)) return refuse("T3_SUPERVISION_PRIVATE_ROOT_UNSAFE", "the invocation root is inside the caller workspace, where the hook auto-accepts edits")
  } catch {
    return refuse("T3_SUPERVISION_PRIVATE_ROOT_UNSAFE", "the invocation root or caller cwd is not accessible")
  }
  return { mode, threadId, mcp: url === undefined ? undefined : { url, token: token!, browserTools }, hook, root }
}

/** Write the reviewed bytes read-only beneath the root; an existing identical copy is reused (repeat-safe). */
const materialize = (root: string, hook: T3HookCompatibility): string => {
  const dir = path.join(root, T3_SUPERVISION_DIRECTORY)
  const file = path.join(dir, T3_HOOK_FILENAME)
  try {
    fs.mkdirSync(dir, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("not a directory")
  if (!fs.existsSync(file)) {
    const staging = path.join(dir, `.${T3_HOOK_FILENAME}.${process.pid}.tmp`)
    fs.writeFileSync(staging, hook.source, { flag: "wx", mode: 0o400 })
    fs.renameSync(staging, file)
  }
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || fs.realpathSync(file) !== file || sha256(fs.readFileSync(file)) !== hook.renderedSha256) throw new Error("copy mismatch")
  return file
}

/**
 * Validate T3's supervision inputs and prepare the verified private hook. Refuses (no writes) on a
 * missing/invalid mode, missing/mismatched/unprovenanced/unknown hook, unqualified Pi, invalid
 * thread/MCP values or a reserved/duplicate-credential profile MCP server.
 */
export const prepareT3Supervision = (input: T3SupervisionInput): Effect.Effect<T3Supervision, T3SupervisionError> =>
  Effect.suspend(() => {
    const checked = validate(input)
    if (checked instanceof T3SupervisionError) return Effect.fail(checked)
    return Effect.try({
      try: () => materialize(checked.root, checked.hook),
      catch: () => refuse("T3_SUPERVISION_PRIVATE_ROOT_UNSAFE", "could not place the verified hook copy in the invocation root")
    }).pipe(Effect.map((extensionPath): T3Supervision => {
      const environment = new Map<string, string>([
        [T3_ENV.runtimeMode, checked.mode],
        [T3_ENV.hookPath, extensionPath],
        [T3_ENV.threadId, checked.threadId]
      ])
      if (checked.mcp) {
        environment.set(T3_ENV.mcpUrl, checked.mcp.url)
        environment.set(T3_ENV.mcpToken, checked.mcp.token)
        if (checked.mcp.browserTools !== undefined) environment.set(T3_ENV.browserTools, checked.mcp.browserTools)
      }
      const { source: _bytes, ...compatibility } = checked.hook
      return {
        extensionPath,
        runtimeMode: checked.mode,
        environment,
        mcp: checked.mcp ? "t3-endpoint" : "none",
        profileMcpServers: input.profileMcpServers,
        compatibility
      }
    }))
  })
