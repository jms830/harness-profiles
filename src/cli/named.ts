/** User-wide launch registration. This changes only hprof's own configuration,
 * never shell startup files or a native harness's configuration. */
import { Console, Effect, FileSystem, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import * as path from "node:path"
import { SelectedBindings } from "../domain/bindings.ts"
import { AgentIds, Identifier, loadManifest } from "../domain/manifest.ts"
import { isSingleLineText } from "../domain/paths.ts"
import { resolveProfile, scanInventory } from "../domain/skills.ts"
import { capabilityFor, planProfile, type Mode } from "../domain/plan.ts"
import { LaunchContributor } from "../launch/contributor.ts"
import { launchProfile } from "../launch/lifetime.ts"
import { ViewHost } from "../views/host.ts"
import { approved, commitChanges, fail } from "../workspace/files.ts"
import { previewRegistration } from "../workspace/registration.ts"
import { approvalFlags, show } from "./workspace.ts"
import { registeredSelection } from "./registered-selection.ts"
import { exitWith, nativeTail } from "./run.ts"
import { renderFailures, warnSkippedBundles } from "./output.ts"
import { Stdio } from "effect"

export { registrationFile } from "../workspace/registration.ts"
export const defaultLaunchAgents = AgentIds.filter((agent) => capabilityFor(2, agent).launch)

export const registerCommand = Command.make("register", {
  manifest: Argument.String("manifest"), ...approvalFlags
}, ({ manifest, apply, expect, json }) => Effect.gen(function*() {
  const fs = yield* FileSystem.FileSystem
  const loaded = yield* loadManifest(manifest)
  for (const id of Object.keys(loaded.data.profiles)) yield* resolveProfile(loaded, id)
  const { change, ...registration } = yield* previewRegistration(loaded)
  const { previewId: id, file, configuration, unchanged } = registration
  if (apply) {
    yield* approved(id, Option.getOrUndefined(expect))
    if (!unchanged) {
      yield* fs.makeDirectory(path.dirname(file), { recursive: true })
      yield* commitChanges(file, [change])
    }
  }
  yield* show(json, { previewId: id, registered: apply || unchanged, applied: apply && !unchanged, unchanged, file, configuration, profiles: Object.entries(loaded.data.profiles).map(([name, p]) => ({ name, aliases: p.aliases ?? [] })),
    next: "Launch with hprof <profile> <agent> [--model <literal model id>]. This registration affects hprof only." })
}).pipe(Effect.mapError((e) => e._tag === "PlatformError" ? fail("CONFIG_ACCESS", "cannot access hprof registration") : e), renderFailures(json ? "json" : "human")))
  .pipe(Command.withDescription("Preview/register a configuration for named launches from any directory; no shell or native defaults are changed"))

export const launchCommand = Command.make("launch", {
  profile: Argument.String("profile").pipe(Argument.withSchema(Identifier)),
  agent: Argument.Literals("agent", AgentIds),
  model: Flag.String("model").pipe(Flag.optional, Flag.withDescription("One-launch literal model override (slashes preserved)")),
  dangerouslySkipPermissions: Flag.Boolean("dangerously-skip-permissions").pipe(Flag.withDefault(false), Flag.withDescription("Claude only: bypass native tool permission prompts for this launch")),
  allowDegraded: Flag.Boolean("allow-degraded").pipe(Flag.withDefault(false), Flag.withDescription("Compatibility flag: limited curation is already allowed by default")),
  native: Argument.String("native").pipe(Argument.variadic())
}, ({ profile, agent, model, dangerouslySkipPermissions, native }) => Effect.gen(function*() {
  if (dangerouslySkipPermissions && agent !== "claude") return yield* fail("LAUNCH_FLAG_REFUSED", "--dangerously-skip-permissions is a Claude-only launch flag")
  const registration = yield* registeredSelection()
  if (!registration) return yield* fail("CONFIG_REGISTRATION_INVALID", "register a valid hprof configuration before named launches")
  const choice = registration.bindings
  const outcome = yield* Effect.gen(function*() {
    const manifest = yield* loadManifest(registration.manifest)
    const id = Object.hasOwn(manifest.data.profiles, profile) ? profile : Object.keys(manifest.data.profiles).find((id) => manifest.data.profiles[id]!.aliases?.includes(profile))
    if (!id) return yield* fail("PROFILE_UNKNOWN", "profile or alias is not registered")
    const configured = manifest.data.profiles[id]!.agents
    const mode: Mode = configured?.[agent] ?? (capabilityFor(manifest.data.version, agent).selection === "strict" ? "strict" : "degraded")
    if (configured && configured[agent] === undefined) return yield* fail("PROFILE_AGENT_DISABLED", "profile has an explicit agents restriction; remove it to use every configured harness")
    const raw = yield* (yield* Stdio.Stdio).args
    if (native.length && nativeTail(raw, native) === undefined) return yield* fail("LAUNCH_ARGS_INVALID", "native arguments must follow --")
    if (Option.isSome(model) && (!isSingleLineText(model.value) || model.value.startsWith("-") || model.value.includes("\0"))) return yield* fail("LAUNCH_ARGS_INVALID", "model must be one nonempty literal identifier")
    if (Option.isSome(model) && native.some((v) => v === "--model" || v === "-m")) return yield* fail("LAUNCH_ARGS_INVALID", "choose one model override, not both hprof and native flags")
    const forwarded = [...(Option.isSome(model) ? ["--model", model.value] : []), ...(dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []), ...native]
    const replan = Effect.flatMap(loadManifest(registration.manifest), (loaded) => planProfile(loaded, id, agent, mode))
    const plan = yield* replan
    // The plan resolved, so no skipped bundle is selected: report each once, then launch.
    yield* warnSkippedBundles((yield* scanInventory(manifest)).invalid)
    if (mode === "degraded") {
      const context = plan.nativeContext
      if ("harness" in context && context.harness === "claude" && context.modelVisibleSkills === "profile-only") {
        const machineOutput = forwarded.some((arg) => ["--print", "-p", "--output-format", "--input-format"].includes(arg))
        if (process.stdout.isTTY && !machineOutput && plan.launch && !("refused" in plan.launch)) {
          yield* Console.log(`✓ ${id} · Claude\nAvailable skills (${plan.selected.length}): ${plan.selected.map((skill) => skill.name).join(", ") || "none"}`)
        }
      } else if ("harness" in context && context.harness === "codex" && context.modelVisibleSkills === "profile-references") {
        yield* Console.error("hprof: note[CODEX_SKILL_SCOPE]: only profile skill references are supplied automatically; explicit native skills and trusted project MCP configuration remain available.")
      } else yield* Console.error(`hprof: warning[CURATION_LIMITED]: ${agent} uses limited curation; native resources may remain available. Inspect plan for this harness's limitations.`)
    }
    const contributor = yield* LaunchContributor
    const contribution = yield* contributor.contribute(plan, path.join(plan.viewRoot, plan.id))
    return yield* launchProfile(plan, replan, forwarded, contribution)
  }).pipe(Effect.provideService(SelectedBindings, choice))
  yield* exitWith(outcome)
}).pipe(Effect.catch((e) => e._tag === "CliExit" ? Effect.fail(e) : Effect.fail(e).pipe(renderFailures("human"))))).pipe(
  Command.withDescription("Launch a registered profile/alias using the chosen agent and optional model override"),
  Command.provide(ViewHost.layer)
)
