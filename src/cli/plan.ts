/** `hprof plan <manifest> <profile> [agent] [mode] [--json]` — read-only. */
import { Console, Effect } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { AgentIds, Identifier, loadManifest } from "../domain/manifest.ts"
import { Modes, planProfile, type Plan } from "../domain/plan.ts"
import { renderFailures } from "./output.ts"

export const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print the result as JSON on stdout (errors as one JSON line on stderr)"),
  Flag.withDefault(false)
)

const nativeSummary = (plan: Plan): ReadonlyArray<string> => {
  const context = plan.nativeContext
  if (context.status !== "resolved") {
    return [`native context: ${context.status} (auth ${context.auth.source}, model ${context.model.source}; credential content ${context.credentialContent})`]
  }
  const refused = plan.launch && "refused" in plan.launch ? plan.launch.refused : undefined
  const tail = [
    ...(plan.mcp ? [`mcp servers  ${plan.mcp.selected.join(", ") || "(none)"}`] : []),
    `credential content ${context.credentialContent}; ${plan.limitations?.length ?? 0} limitation(s) in --json`
  ]
  const head = `identity     ${context.identity} via ${context.route}; readiness ${context.readiness}${refused ? ` -> launch refused [${refused.code}]` : ""}`
  if (context.harness === "claude") {
    return [
      head,
      `config dir   ${context.base.configDir ?? context.privateConfigDir} (${context.base.selectedBy}; CLAUDE_CONFIG_DIR ${context.base.rootSetting})`,
      `auth         ${context.auth.keychainService ?? "-"} [${context.auth.sharing}, ${context.auth.readiness}]`,
      `model        ${context.settings.model.value ?? "-"} (${context.settings.model.from}); version ${context.version.value ?? "unknown"}; selection ${context.selection}`,
      ...tail
    ]
  }
  if (context.harness === "omp") {
    return [
      head,
      `filter       ${context.filter} (selection ${context.selection}); version ${context.version.value ?? "unknown"}`,
      `overlay      ${context.overlay}`,
      `qualify      ${context.qualification}`,
      ...tail
    ]
  }
  if (context.harness === "codex") {
    return [
      head,
      `codex home   ${context.privateHome} (base ${context.base.home ?? "-"}, ${context.base.selectedBy})`,
      `auth         ${context.auth.reference?.path ?? "-"} -> ${context.auth.source ?? "-"} [${context.auth.store}, ${context.auth.sharing}, ${context.auth.readiness}]`,
      `preferences  ${Object.entries(context.preferences.values).map(([key, v]) => `${key}=${v.value ?? "-"} (${v.from})`).join(", ")}; version ${context.version.value ?? "unknown"}`,
      ...tail
    ]
  }
  return [
    `identity     ${context.identity} via ${context.route}${context.experimental ? " (EXPERIMENTAL)" : ""}; readiness ${context.readiness}${refused ? ` -> launch refused [${refused.code}]` : ""}`,
    `base         ${context.base.agentDir ?? "-"} (${context.base.selectedBy})`,
    `auth         ${context.auth.path ?? "-"} [${context.auth.sharing}, ${context.auth.readiness}]`,
    `models       ${context.models.path ?? "-"} [${context.models.sharing}, ${context.models.readiness}]`,
    `mcp auth     ${context.mcpAuth.path ?? "-"} [${context.mcpAuth.sharing}]`,
    `preferences  ${Object.entries(context.preferences.values).map(([key, v]) => `${key}=${v.value ?? "-"} (${v.from})`).join(", ")}`,
    ...(plan.mcp ? [`mcp servers  ${plan.mcp.selected.join(", ") || "(none)"}`] : []),
    `credential content ${context.credentialContent}; ${plan.limitations?.length ?? 0} limitation(s) in --json`
  ]
}

/** Concise human summary; `--json` carries the complete plan. */
export const summarizePlan = (plan: Plan): string => {
  const width = Math.max(0, ...plan.selected.map((skill) => skill.id.length))
  return [
    `profile ${plan.profile} · agent ${plan.agent} · mode ${plan.mode} (selection ${plan.capability.selection}, launch ${plan.capability.launch ? "supported" : "unsupported"})`,
    `cwd          ${plan.cwd}`,
    `state root   ${plan.stateRoot}`,
    `private root ${plan.privateRoot}`,
    `executable   ${[plan.executable, ...plan.prefixArgs].join(" ")}`,
    `skills (${plan.selected.length}):`,
    ...plan.selected.map((skill) => `  ${skill.id.padEnd(width)}  ${skill.origin.padEnd(8)}  ${skill.path}`),
    ...nativeSummary(plan),
    ...(plan.prompt
      ? [`prompt       ${plan.prompt.origin === "shared" ? "prompt" : `prompt.${plan.prompt.origin}`} (${plan.prompt.source}${plan.prompt.path ? ` ${plan.prompt.path}` : ""}): ${plan.prompt.characters} characters, sha256 ${plan.prompt.sha256.slice(0, 12)}; ${plan.prompt.delivery}`]
      : []),
    `plan id ${plan.id}`
  ].join("\n")
}

export const planCommand = Command.make(
  "plan",
  {
    manifest: Argument.String("manifest").pipe(Argument.withDescription("Path to the profiles manifest (JSON)")),
    profile: Argument.String("profile").pipe(Argument.withSchema(Identifier), Argument.withDescription("Profile identifier")),
    agent: Argument.Literals("agent", AgentIds).pipe(Argument.withDefault("pi"), Argument.withDescription(`Target harness: ${AgentIds.join("|")} (default pi)`)),
    mode: Argument.Literals("mode", Modes).pipe(Argument.withDefault("strict"), Argument.withDescription(`Selection mode: ${Modes.join("|")} (default strict)`)),
    json: jsonFlag
  },
  ({ agent, json, manifest, mode, profile }) =>
    Effect.gen(function*() {
      const loaded = yield* loadManifest(manifest)
      const plan = yield* planProfile(loaded, profile, agent, mode)
      yield* Console.log(json ? JSON.stringify(plan, null, 2) : summarizePlan(plan))
    }).pipe(renderFailures(json ? "json" : "human"))
).pipe(
  Command.withDescription("Show the read-only launch plan for a profile; creates and opens no state or credential files")
)
