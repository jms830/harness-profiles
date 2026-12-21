/**
 * `hprof render <manifest> <profile> <hermes|orca> [mode] --target <dir> [--diff] [--json]`
 *
 * Stateless, read-only desired native configuration for an EXISTING Hermes profile or Orca bot
 * (Phase 13, E20): the fragment an operator may apply, and a semantic diff against the target's
 * current native configuration. Writes nothing, creates no state, executes no native binary,
 * evaluates no helper, connects no MCP server and never reads .env/persona/memory files.
 */
import { Console, Effect, Option, Result } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Identifier, loadManifest } from "../domain/manifest.ts"
import { resolveProfile } from "../domain/skills.ts"
import { hermesRuntime, type HermesRender, inspectHermesGrants, inspectHermesTarget, renderHermes } from "../native/hermes/render.ts"
import { currentHost, type GrantedSkill, RenderError, renderError, type RuntimeFacts } from "../native/hermes/render-common.ts"
import { inspectOrcaBot, OrcaBotRuntimes, type OrcaRender, renderOrca } from "../native/orca/render.ts"
import { selectMcp } from "../native/pi/mcp.ts"
import { jsonFlag } from "./plan.ts"
import { renderFailures } from "./output.ts"

export const RenderHarnesses = ["hermes", "orca"] as const
export const RenderModes = ["degraded", "describe", "strict"] as const

const runtimeFacts = (runtime: string | undefined): RuntimeFacts =>
  runtime === undefined ? { path: null, version: null, source: "not-provided" } : { path: runtime, version: null, source: "unrecognized" }

const hermesText = (r: HermesRender, diff: boolean): string => [
  `hermes profile ${r.target.path} · host ${r.host.hostname} (${r.host.platform}-${r.host.arch}) · runtime ${r.runtime.version ?? "unknown"} [${r.runtime.source}${r.runtime.qualified ? "" : ", unqualified"}] · mode ${r.mode}`,
  `export: ${r.export.kind} — ${r.export.note}`,
  "desired fragment (not written):",
  ...r.fragment.text.trimEnd().split("\n").map((line) => `  ${line}`),
  `apply: ${r.fragment.apply}`,
  "grants:",
  ...r.grants.map((g) => `  ${g.id}  ${g.afterApply}${g.mountedNow === null ? " (current mount unresolved)" : g.mountedNow ? " (mounted now)" : ""}${g.detail ? ` — ${g.detail}` : ""}`),
  ...(diff
    ? [
      `diff (skills.external_dirs, semantic): ${r.diff.changed === null ? "unresolved" : r.diff.changed ? "changes" : "no change"}`,
      ...r.diff.externalDirs.add.map((p) => `  + ${p}`),
      ...r.diff.externalDirs.remove.map((d) => `  - ${d.raw} [${d.kind}${d.names.length ? `: ${d.names.length} skill(s)` : ""}]`),
      ...r.diff.externalDirs.keep.map((p) => `  = ${p}`)
    ]
    : []),
  ...r.negativeControls.map((n) => `negative control: ${n.raw} — ${n.finding}`),
  `not strict: ${r.strictness.reasons.join("; ")}`,
  `omitted: top-level keys [${r.omitted.topLevelKeys.join(", ")}]; files not read [${r.omitted.filesNotRead.join(", ")}]; ${r.omitted.mcp}`,
  ...r.notes.map((n) => `note: ${n}`)
].join("\n")

const orcaText = (r: OrcaRender, diff: boolean): string => [
  `orca bot ${r.target.path} · runtime ${r.target.botRuntime} · host ${r.host.hostname} (${r.host.platform}-${r.host.arch}) · mode ${r.mode}`,
  `evidence: ${r.evidence}`,
  ...(r.fragment
    ? [
      `export: ${r.export!.kind} — ${r.export!.note}`,
      "desired links (not created):",
      ...r.fragment.links.map((l) => `  ${l.link} -> ${l.target}`),
      `apply: ${r.fragment.apply}`
    ]
    : ["no fragment rendered"]),
  ...(diff && r.diff
    ? [
      `diff: ${r.diff.changed ? "changes" : "no change"}`,
      ...r.diff.create.map((n) => `  + ${n}`),
      ...r.diff.retarget.map((n) => `  ~ ${n.name} (points elsewhere)`),
      ...r.diff.blocked.map((n) => `  ! ${n.name}: ${n.finding}`),
      ...r.diff.ungranted.map((n) => `  ? ${n.name} [${n.kind}, ungranted]`),
      ...r.diff.correct.map((n) => `  = ${n}`)
    ]
    : []),
  `skills/ real folders (load regardless of grants): [${r.scannedSkills.realFolders.join(", ")}]`,
  `not strict: ${r.strictness.reasons.join("; ")}`,
  ...r.unknown.map((u) => `unknown: ${u}`),
  `omitted: files not read [${r.omitted.filesNotRead.join(", ")}]; ${r.omitted.persona}; ${r.omitted.mcp}`,
  ...r.notes.map((n) => `note: ${n}`)
].join("\n")

export const renderCommand = Command.make(
  "render",
  {
    manifest: Argument.String("manifest").pipe(Argument.withDescription("Path to the profiles manifest (JSON)")),
    profile: Argument.String("profile").pipe(Argument.withSchema(Identifier), Argument.withDescription("Profile identifier")),
    harness: Argument.Literals("harness", RenderHarnesses).pipe(Argument.withDescription("Existing native target kind: hermes|orca")),
    mode: Argument.Literals("mode", RenderModes).pipe(Argument.withDefault("degraded"), Argument.withDescription("degraded (default) | describe; strict is refused for these targets")),
    target: Flag.String("target").pipe(Flag.withDescription("Absolute path of the EXISTING Hermes profile dir or Orca bot dir (read only)")),
    runtime: Flag.String("runtime").pipe(Flag.optional, Flag.withDescription("Hermes executable or install dir; version is read from package metadata, never by running it")),
    botRuntime: Flag.Literals("bot-runtime", OrcaBotRuntimes).pipe(Flag.optional, Flag.withDescription("Orca bot agent runtime: claude|omp|hermes (required for orca; never guessed)")),
    host: Flag.String("host").pipe(Flag.optional, Flag.withDescription("Expected hostname of the target; refused when this machine differs")),
    diff: Flag.Boolean("diff").pipe(Flag.withDefault(false), Flag.withDescription("Also print the semantic diff (always included in --json)")),
    json: jsonFlag
  },
  ({ botRuntime, diff, harness, host, json, manifest, mode, profile, runtime, target }) =>
    Effect.gen(function*() {
      if (mode === "strict") {
        return yield* renderError(
          "RENDER_STRICT_UNSUPPORTED",
          `${harness}: strict grants cannot be honoured (profile-local/scanned skills always load); use degraded or describe`
        )
      }
      const here = currentHost()
      if (Option.isSome(host) && host.value !== here.hostname) {
        return yield* renderError("RENDER_WRONG_HOST", `target belongs to host ${host.value}; this machine is ${here.hostname}. Run render on that host`)
      }
      const loaded = yield* loadManifest(manifest)
      const resolution = yield* resolveProfile(loaded, profile)
      const granted: Array<GrantedSkill> = resolution.selected.map((s) => ({ id: s.id, name: s.name, path: s.path }))
      const mcp = selectMcp(loaded.data.mcp, loaded.data.profiles[profile]?.mcp)
      const mcpSelected = Result.isSuccess(mcp) ? mcp.success.map((s) => s.name) : []
      const common = { granted, host: here, mode, stateRoot: loaded.data.stateRoot, mcpSelected }
      const result = harness === "hermes"
        ? renderHermes({ ...common, facts: yield* inspectHermesTarget(target), granted: yield* inspectHermesGrants(granted), runtime: yield* hermesRuntime(Option.getOrUndefined(runtime)) })
        : renderOrca({ ...common, facts: yield* inspectOrcaBot(target), botRuntime: Option.getOrUndefined(botRuntime), runtime: runtimeFacts(Option.getOrUndefined(runtime)) })
      if (result instanceof RenderError) return yield* result
      // With a local bindings file, name where every canonical path came from (E22). The bindings
      // host label is distinct from the independent --host target check; both are shown.
      const bound = loaded.bindings === undefined
        ? undefined
        : {
          bindings: { file: loaded.bindings.file, host: loaded.bindings.host, selectedBy: loaded.bindings.selectedBy },
          targetHostCheck: Option.isSome(host) ? { expected: host.value, actual: here.hostname } : "not requested",
          pathOrigins: loaded.origins ?? {}
        }
      const text = result.harness === "hermes" ? hermesText(result, diff) : orcaText(result, diff)
      yield* Console.log(
        json
          ? JSON.stringify(bound ? { ...result, ...bound } : result, null, 2)
          : bound
          ? `${text}\nbindings: ${bound.bindings.file} (bindings host ${bound.bindings.host}, ${bound.bindings.selectedBy}); target host check: ${Option.isSome(host) ? `--host ${host.value} = ${here.hostname}` : "not requested"}`
          : text
      )
    }).pipe(renderFailures(json ? "json" : "human"))
).pipe(
  Command.withDescription("Read-only desired native config and semantic diff for an existing Hermes profile or Orca bot; writes nothing")
)
