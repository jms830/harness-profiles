/**
 * Library surface of Harness Profiles. Every domain operation is an Effect;
 * this module creates no runtime. A library caller owns execution and
 * disposal: provide the platform services (e.g. `BunServices.layer` from
 * `@effect/platform-bun`) and run the Effect with its own runtime
 * (`Effect.runPromise`, a `ManagedRuntime` it disposes, or its own
 * `runMain`). Launch descriptors need an explicit `SelfInvocation`: a library
 * caller's interpreter is never assumed to be the hprof program.
 *
 * The executable edge is `src/main.ts` (one runtime composition root).
 */
export * from "./domain/errors.ts"
export * from "./domain/manifest.ts"
export { canonicalPath, capabilities, Modes, planProfile, viewContext } from "./domain/plan.ts"
export type { Capability, McpPlan, Mode, NativeContextDescription, Plan, PlanPrompt, ViewContext } from "./domain/plan.ts"
export { PROMPT_ARGUMENT_MAX_BYTES, resolvePrompt, selectPrompt } from "./domain/prompt.ts"
export type { PromptDescription, ResolvedPrompt } from "./domain/prompt.ts"
export { inventory, parseFrontmatter, readSkill, resolveProfile, scanInventory } from "./domain/skills.ts"
export type { Candidate, InvalidBundle, Inventory, Resolution, SelectedSkill, SkillBundle } from "./domain/skills.ts"
export { EdgeEnvironment, composePi } from "./native/compose.ts"
export type { NativeLaunch, PiComposition } from "./native/compose.ts"
export { PiContextError, PiContextPolicy } from "./native/pi/context.ts"
export type { PiContextDescription } from "./native/pi/context.ts"
export { McpProfileSelection, McpSelection, McpSelectionError, selectMcp } from "./native/pi/mcp.ts"
export { applyView, recoverView, removeView, rollbackView } from "./views/transactions.ts"
export type { ViewPlan, ViewTarget } from "./views/transactions.ts"
export { ViewHost } from "./views/host.ts"
export { ViewError } from "./views/errors.ts"
export { launchProfile } from "./launch/lifetime.ts"
export { LaunchContributor, planContribution } from "./launch/contributor.ts"
export { commandDescriptor, harnessDescriptor, instructions } from "./exports/descriptors.ts"
export type { SelfInvocation } from "./cli/selfInvocation.ts"
export { inspectPi, editGuidance } from "./adoption/inspect.ts"
export { previewMigration, writeMigration } from "./adoption/migrate.ts"
export { defaultSkillRoots, discoverSkills } from "./workspace/discovery.ts"
export { previewConfiguration, applyConfiguration, targetReport } from "./workspace/configure.ts"
export { previewCleanup, applyCleanup } from "./workspace/cleanup.ts"
export { previewRepository, applyRepository, previewCheckpoint, applyCheckpoint } from "./workspace/repository.ts"
export { previewSetup, writeSetup } from "./workspace/setup.ts"
export { WorkspaceError } from "./workspace/files.ts"
