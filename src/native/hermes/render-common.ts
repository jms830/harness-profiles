/**
 * Shared types for read-only native render/diff (Phase 13, E20): explicit host/target context,
 * granted skills by canonical path, typed refusals and the Option A independence label.
 *
 * Nothing here writes, executes a native binary, evaluates helpers or connects MCP.
 */
import { Schema } from "effect"
import * as os from "node:os"
import * as path from "node:path"

export const RenderCode = Schema.Literals([
  "RENDER_TARGET_NOT_ABSOLUTE",
  "RENDER_TARGET_MISSING",
  "RENDER_TARGET_UNRECOGNIZED",
  "RENDER_TARGET_CONFIG_INVALID",
  "RENDER_WRONG_HOST",
  "RENDER_STRICT_UNSUPPORTED",
  "RENDER_UNREPRESENTABLE",
  "RENDER_RUNTIME_UNKNOWN"
])
/** Expected render refusal. Messages name rules, keys and paths, never configuration values. */
export class RenderError extends Schema.TaggedError<RenderError>()("RenderError", {
  code: RenderCode,
  message: Schema.String
}) {}
export const renderError = (code: RenderError["code"], message: string) => new RenderError({ code, message })

/** A granted skill as the renderer sees it: id, native name and canonical (real) bundle path. */
export interface GrantedSkill {
  readonly id: string
  readonly name: string
  readonly path: string
}

export type RenderMode = "degraded" | "describe"

export interface HostContext {
  readonly hostname: string
  readonly platform: NodeJS.Platform
  readonly arch: string
}
export const currentHost = (): HostContext => ({ hostname: os.hostname(), platform: process.platform, arch: process.arch })

/** Version facts read from installed version metadata; native binaries are never executed to learn them. */
export interface RuntimeFacts {
  readonly path: string | null
  readonly version: string | null
  readonly exactRelease?: boolean
  readonly source: "install-stamp" | "package-metadata" | "not-provided" | "unrecognized"
}

/**
 * Option A: an export is independent when every native reference is a canonical source path,
 * not inside hprof state. Anything that needs hprof/state is labelled dependent instead.
 */
export const independence = (paths: ReadonlyArray<string>, stateRoot: string) => {
  const dependent = paths.filter((p) => p === stateRoot || p.startsWith(`${stateRoot}${path.sep}`))
  return dependent.length === 0
    ? { kind: "independent" as const, note: "native-usable without hprof or its state: canonical absolute skill paths only" }
    : { kind: "dependent" as const, note: "references hprof state; deleting hprof state breaks it", paths: dependent }
}

/** Value-safe display of a configuration key: identifier-like keys only. */
export const safeKey = (key: string) => (/^[A-Za-z0-9_.-]{1,64}$/.test(key) ? key : "*")

export const LIVE_RELOAD_NOTE = "A different configured file does not mean a running gateway/bot has reloaded it; live state is unknown."
