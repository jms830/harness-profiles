/**
 * Where a launch gets its native contribution. The default derives it from the
 * plan: v2 Pi plans carry composed launch data (native/compose.ts) whose
 * `{generated}` arguments resolve against the applied generation; plans
 * without launch data (v1 plans) keep the v0.1 behaviour. OMP adds its overlay
 * and launch-time qualification (ompContribution). Tests or a
 * composition root may provide another contributor.
 */
import { Context, Effect, Result } from "effect"
import * as path from "node:path"
import type { Plan } from "../domain/plan.ts"
import type { LaunchArg } from "../native/pi/context.ts"
import { OMP_OVERLAY_FILE, ompOverlay, qualifyOmpGrants } from "../native/omp/context.ts"
import { childEnvironment, defaultContribution, type LaunchContribution } from "./invocation.ts"

/**
 * Claude's inherited base model, observed when this launch planned (not part of the plan id; see
 * domain/plan.ts). Claude Code ranks ANTHROPIC_MODEL below --model and above settings `model`.
 */
export const claudeBaseModel = (plan: Plan): string | null => {
  const context = plan.nativeContext as { readonly harness?: unknown; readonly settings?: { readonly model?: { readonly value: string | null; readonly from: string } } } | undefined
  const model = context?.harness === "claude" ? context.settings?.model : undefined
  return model?.from === "base" ? model.value : null
}

/** Pure: the launch contribution a plan's composed native data describes. */
export const planContribution = (plan: Plan, generation: string): LaunchContribution => {
  const launch = plan.launch
  if (launch === undefined) return defaultContribution
  if ("refused" in launch) return { ...defaultContribution, readiness: { ok: false, code: launch.refused.code, message: launch.refused.message } }
  const root = typeof plan.environment.rootVariable === "string" ? plan.environment.rootVariable : undefined
  const { [root ?? ""]: envRoot, ...env } = launch.env
  // An explicit composed rootValue (string or null = must not be set) wins over an env-carried one.
  const rootValue = launch.rootValue !== undefined ? launch.rootValue : envRoot
  const resolve = (arg: LaunchArg) => (typeof arg === "string" ? arg : path.join(generation, arg.generated))
  const baseModel = claudeBaseModel(plan)
  return {
    env: baseModel === null ? env : { ...env, ANTHROPIC_MODEL: baseModel },
    envNames: launch.envNames,
    args: [],
    replaceBaseArgs: {
      executable: launch.executable,
      prefixArgs: [],
      args: launch.args.map(resolve)
    },
    ...(launch.conditionalArgs ? { conditionalArgs: launch.conditionalArgs.map((c) => ({ omitWhen: c.omitWhen, args: c.args.map(resolve) })) } : {}),
    // Generated files are already part of the plan (and its id).
    generated: [],
    readiness: { ok: true },
    ...(rootValue !== undefined ? { rootValue } : {}),
    ...(launch.notices !== undefined && launch.notices.length > 0 ? { notices: launch.notices } : {})
  }
}

export interface LaunchContributorService {
  /** Unready contexts are reported through `readiness`, not by failing. */
  readonly contribute: (plan: Plan, generation: string) => Effect.Effect<LaunchContribution>
}

/**
 * OMP (launch time): the per-invocation overlay naming this generation's skills directory, and
 * qualification of the grants by OMP itself (`omp skill list`) in the launch environment. A grant
 * OMP would not load, or would resolve to a non-canonical copy, makes the launch not ready.
 */
export const ompContribution = (plan: Plan, generation: string, base: LaunchContribution, source: Readonly<Record<string, string | undefined>> = process.env) =>
  Effect.gen(function*() {
    if (!base.readiness.ok || !base.replaceBaseArgs) return base
    const overlay = { relative: OMP_OVERLAY_FILE, content: ompOverlay(path.join(generation, "skills")) }
    const grants = plan.selected.map((skill) => ({ name: skill.name, id: skill.id, path: skill.path }))
    // No grants: the launch passes --no-skills (an empty include list would mean "no filter").
    if (grants.length === 0) return { ...base, generated: [...base.generated, overlay] }
    const env = childEnvironment(plan, source, base)
    const qualified = yield* qualifyOmpGrants({ executable: base.replaceBaseArgs.executable, prefixArgs: plan.prefixArgs, cwd: plan.cwd, env, grants })
    if (Result.isFailure(qualified)) return { ...base, readiness: { ok: false, code: qualified.failure.code, message: qualified.failure.message } }
    return { ...base, generated: [...base.generated, overlay] }
  })

export const LaunchContributor = Context.Reference<LaunchContributorService>("hprof/launch/LaunchContributor", {
  defaultValue: () => ({
    contribute: (plan, generation) => {
      const base = planContribution(plan, generation)
      return plan.agent === "omp" && plan.launch !== undefined ? ompContribution(plan, generation, base) : Effect.succeed(base)
    }
  })
})
