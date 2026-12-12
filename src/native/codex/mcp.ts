/**
 * Codex CLI MCP rendering for the hprof MCP selection (same catalog, secret refusal and
 * base/add/exclude semantics as src/native/pi/mcp.ts).
 *
 * Strict routes (docs/implementation/effect-rewrite/mcp-phase7-research.md, Codex 0.171.0):
 * `-c` overlays are additive (`mcp_servers={}` does not clear the table). The v2 Codex identity
 * route runs Codex in a private CODEX_HOME with no user config.toml, so the
 * `-c mcp_servers.<name>=<TOML inline table>` overlays (renderCodexMcpOverlays) are strict for
 * interactive and `exec` launches alike (native/compose.ts composeCodex; a trusted project's
 * .codex/config.toml servers still load). On the user's own CODEX_HOME, only
 * `codex exec --ignore-user-config` plus the overlays is strict (codexMcpLaunchContribution);
 * the interactive root command has no `--ignore-user-config`.
 *
 * Every value is encoded as an exact TOML literal (one argv element, never shell text). Codex treats
 * a `-c` value that fails to parse as TOML as a raw string, so anything that cannot be encoded
 * exactly is refused rather than passed through.
 *
 * Pure: no environment reads, no reference resolution, no command evaluation.
 */
import { Result } from "effect"
import * as path from "node:path"
import { configValueParts, McpSelectionError, requiredEnvNames, type SelectedMcpServer } from "../pi/mcp.ts"

export interface CodexMcpLaunchContribution {
  /** `codex exec` arguments placed before forwarded arguments (literal argv, no generated files). */
  readonly exec: { readonly args: ReadonlyArray<string> }
  readonly interactive: { readonly supported: false; readonly reason: string }
  /** Env names Codex must pass to servers (`env_vars`, `env_http_headers`, `bearer_token_env_var`). */
  readonly requiredEnv: ReadonlyArray<string>
  readonly servers: ReadonlyArray<string>
  readonly limitations: ReadonlyArray<string>
}

export const CODEX_INTERACTIVE_UNSUPPORTED =
  "interactive Codex has no --ignore-user-config and -c mcp_servers overlays are additive; strict MCP needs a private CODEX_HOME (pending the native identity decision)"
export const CODEX_EXEC_IGNORES_USER_CONFIG =
  "codex exec --ignore-user-config also drops user model/provider settings; the identity contribution must supply them as -c overlays"

const notPortable = (server: string, rule: string) =>
  Result.fail(new McpSelectionError({ code: "MCP_NOT_PORTABLE", message: `mcp server ${server}: ${rule}` }))

// --- TOML encoding (TOML 1.0 basic strings, arrays, inline tables) ---------------------------

const ESCAPES: Record<string, string> = { "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" }

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/** Exact TOML basic string, or undefined when the text is not well-formed Unicode. */
export const tomlString = (value: string): string | undefined => {
  if (new RegExp(LONE_SURROGATE.source).test(value)) return undefined
  let out = '"'
  for (const ch of value) {
    const code = ch.codePointAt(0)!
    out += ESCAPES[ch] ?? (code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : ch)
  }
  return `${out}"`
}

/** TOML basic string of text that may hold lone surrogates (e.g. caller argv): each becomes U+FFFD. */
export const tomlStringLossy = (value: string): string => tomlString(value.replace(LONE_SURROGATE, "\uFFFD"))!

const tomlKey = (key: string): string | undefined => (/^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key))

export type TomlValue = string | number | ReadonlyArray<string> | { readonly [key: string]: TomlValue }

/** Exact TOML inline value, or undefined when it cannot be encoded literally. */
export const tomlInline = (value: TomlValue): string | undefined => {
  if (typeof value === "string") return tomlString(value)
  if (typeof value === "number") {
    // JS number text for finite values is a valid TOML integer or float ("60", "0.5", "1e-7").
    return Number.isFinite(value) ? String(value) : undefined
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => tomlString(item))
    return items.some((item) => item === undefined) ? undefined : `[${items.join(", ")}]`
  }
  const entries: Array<string> = []
  for (const [key, inner] of Object.entries(value as Record<string, TomlValue>)) {
    const k = tomlKey(key)
    const v = tomlInline(inner)
    if (k === undefined || v === undefined) return undefined
    entries.push(`${k} = ${v}`)
  }
  return `{${entries.join(", ")}}`
}

// --- Server mapping ----------------------------------------------------------------------------

const showKey = (key: string) => (/^[A-Za-z0-9_.-]{1,64}$/.test(key) ? key : "*")

const literalField = (server: string, field: string, value: string): Result.Result<string, McpSelectionError> =>
  value.startsWith("~/") || value === "~"
    ? notPortable(server, `${field}: ~ is expanded by Pi but not by Codex; use an absolute path`)
    : Result.succeed(value)

/**
 * Pure: whether `cwd` is absolute for a Codex running on `platform`. On win32 only fully
 * qualified paths count (`C:\x`, `C:/x`, `\\server\share`); drive-relative (`C:x`) and
 * root-relative (`\x`, `/x`) forms depend on the child's current drive, so they are refused.
 */
export const isHostAbsoluteCwd = (cwd: string, platform: NodeJS.Platform = process.platform): boolean =>
  platform === "win32" ? path.win32.isAbsolute(cwd) && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(cwd) : path.posix.isAbsolute(cwd)

/** Pure: one selected server as a Codex `mcp_servers.<name>` table; `platform` is the host Codex runs on. */
export const toCodexServer = (
  server: SelectedMcpServer,
  platform: NodeJS.Platform = process.platform
): Result.Result<Record<string, TomlValue>, McpSelectionError> => {
  const { name, config } = server
  const exposures = [config.exposure, ...Object.values((config.toolExposure as Record<string, string> | undefined) ?? {})]
  if (exposures.includes("hidden")) return notPortable(name, "hidden exposure cannot be enforced by the Codex launch; exclude the server for this profile instead")
  if (config.oauth !== undefined) return notPortable(name, "oauth settings are Pi-specific; Codex uses its own MCP sign-in")
  if (config.auth !== undefined) return notPortable(name, "auth.provider is Pi-specific")
  const table: Record<string, TomlValue> = {}
  if (typeof config.timeout === "number") table.tool_timeout_sec = config.timeout

  if (typeof config.command === "string") {
    const command = literalField(name, "command", config.command)
    if (Result.isFailure(command)) return Result.fail(command.failure)
    table.command = command.success
    if (config.args !== undefined) {
      const args: Array<string> = []
      for (const [i, arg] of (config.args as ReadonlyArray<string>).entries()) {
        const r = literalField(name, `args[${i}]`, arg)
        if (Result.isFailure(r)) return Result.fail(r.failure)
        args.push(r.success)
      }
      table.args = args
    }
    if (typeof config.cwd === "string") {
      if (!isHostAbsoluteCwd(config.cwd, platform)) return notPortable(name, "cwd: Codex needs an absolute path (Pi resolves relative cwd against the session)")
      table.cwd = config.cwd
    }
    const env: Record<string, string> = {}
    const envVars: Array<string> = []
    for (const [key, value] of Object.entries((config.env as Record<string, string> | undefined) ?? {})) {
      const parts = configValueParts(value)
      if (parts === undefined) return notPortable(name, `env.${showKey(key)}: !command values have no Codex equivalent`)
      const refs = parts.filter((p) => "env" in p)
      if (refs.length === 0) env[key] = parts.map((p) => ("literal" in p ? p.literal : "")).join("")
      else if (parts.length === 1 && "env" in parts[0]! && parts[0].env === key) envVars.push(key)
      else return notPortable(name, `env.${showKey(key)}: Codex passes environment variables by name only (use "\${${showKey(key)}}" for the same name)`)
    }
    if (Object.keys(env).length > 0) table.env = env
    if (envVars.length > 0) table.env_vars = envVars
    return Result.succeed(table)
  }

  table.url = config.url as string
  const httpHeaders: Record<string, string> = {}
  const envHeaders: Record<string, string> = {}
  for (const [header, value] of Object.entries((config.headers as Record<string, string> | undefined) ?? {})) {
    const parts = configValueParts(value)
    if (parts === undefined) return notPortable(name, `headers.${showKey(header)}: !command values have no Codex equivalent`)
    const refs = parts.filter((p) => "env" in p)
    const [first, second] = parts
    if (refs.length === 0) httpHeaders[header] = parts.map((p) => ("literal" in p ? p.literal : "")).join("")
    else if (parts.length === 1 && first !== undefined && "env" in first) envHeaders[header] = first.env
    else if (
      header.toLowerCase() === "authorization" && parts.length === 2 && first !== undefined && "literal" in first &&
      first.literal === "Bearer " && second !== undefined && "env" in second
    ) table.bearer_token_env_var = second.env
    else return notPortable(name, `headers.${showKey(header)}: Codex supports a whole-value \${NAME}, "Bearer \${NAME}" for Authorization, or a literal`)
  }
  if (Object.keys(httpHeaders).length > 0) table.http_headers = httpHeaders
  if (Object.keys(envHeaders).length > 0) table.env_http_headers = envHeaders
  return Result.succeed(table)
}

/** Pure: `-c mcp_servers.<name>=<inline table>` argv pairs for the selected servers. */
export const renderCodexMcpOverlays = (
  selected: ReadonlyArray<SelectedMcpServer>,
  platform: NodeJS.Platform = process.platform
): Result.Result<ReadonlyArray<string>, McpSelectionError> => {
  const args: Array<string> = []
  for (const server of selected) {
    const table = toCodexServer(server, platform)
    if (Result.isFailure(table)) return Result.fail(table.failure)
    const inline = tomlInline(table.success)
    if (inline === undefined) return notPortable(server.name, "a value cannot be encoded as an exact TOML literal")
    args.push("-c", `mcp_servers.${server.name}=${inline}`)
  }
  return Result.succeed(args)
}

/** Pure: Codex launch data; strict MCP only for `codex exec`. */
export const codexMcpLaunchContribution = (
  selected: ReadonlyArray<SelectedMcpServer>,
  platform: NodeJS.Platform = process.platform
): Result.Result<CodexMcpLaunchContribution, McpSelectionError> => {
  const overlays = renderCodexMcpOverlays(selected, platform)
  if (Result.isFailure(overlays)) return Result.fail(overlays.failure)
  return Result.succeed({
    exec: { args: ["--ignore-user-config", ...overlays.success] },
    interactive: { supported: false, reason: CODEX_INTERACTIVE_UNSUPPORTED },
    requiredEnv: requiredEnvNames(selected),
    servers: selected.map((server) => server.name),
    limitations: [CODEX_EXEC_IGNORES_USER_CONFIG]
  })
}
