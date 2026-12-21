/** Preview-first full configuration proposals: the assistant authors JSON; hprof
 * resolves every grant and owns only generated references, never canonical skills. */
import { Effect, FileSystem } from "effect"
import { isPlatformError } from "effect/PlatformError"
import * as path from "node:path"
import { fromPlatformError } from "../domain/errors.ts"
import { applyBindings, PROMPT_SLOTS, validateBindings } from "../domain/bindings.ts"
import { AgentIds, loadManifest, validateManifestData, type AgentId, type Manifest } from "../domain/manifest.ts"
import { capabilityFor, planProfile, viewContext, type Plan } from "../domain/plan.ts"
import { resolveProfile } from "../domain/skills.ts"
import { removeView } from "../views/transactions.ts"
import { approved, commitChanges, fail, jsonText, previewId, readJson, verifyChanges, type Change } from "./files.ts"
import { digest } from "../domain/paths.ts"
import { validatePortable } from "./portable.ts"
import { OMP_OVERLAY_FILE, ompOverlay } from "../native/omp/context.ts"
import { resolvePiPolicy } from "../native/pi/context.ts"
import { previewRegistration } from "./registration.ts"

export const findExecutable = Effect.fnUntraced(function*(executable: string) {
  const fs = yield* FileSystem.FileSystem
  const paths = path.isAbsolute(executable) ? [executable] : (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute).flatMap((dir) =>
    (process.platform === "win32" ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")] : [""]).map((suffix) => path.join(dir, executable + suffix)))
  for (const candidate of paths) {
    const usable = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (process.platform === "win32" || (info.mode & 0o111) !== 0)),
      Effect.orElseSucceed(() => false)
    )
    if (usable) return candidate
  }
  return undefined
})

export const targetReport = Effect.fnUntraced(function*(manifest: Manifest, profile: string) {
  const rows = []
  for (const agent of AgentIds) {
    const capability = capabilityFor(manifest.data.version, agent)
    const target = manifest.data.targets[agent]
    const consent = manifest.data.profiles[profile]!.agents?.[agent]
    if (!target) {
      rows.push({ agent, status: "not configured", explanation: "No target declared in this manifest; installation not checked.", enabled: false }); continue
    }
    // The shared Pi SDK host launches the bound Node, not targets.pi.executable.
    const sdkHost = manifest.data.version === 2 && agent === "pi" && resolvePiPolicy(manifest.data.native?.pi, manifest.data.profiles[profile]!.native?.pi).route === "sdk-host"
    if (!sdkHost && !(yield* findExecutable(target.executable))) {
      rows.push({ agent, status: "not installed", explanation: "Configured executable is unavailable at that path or on PATH.", enabled: false }); continue
    }
    if (!capability.launch || consent === "strict" && capability.selection !== "strict") {
      rows.push({ agent, status: "not supported yet", explanation: `${consent === "strict" ? "The requested strict selection cannot be provided. A limited setup requires a separately approved edit. " : ""}${capability.limitations.join(" ")}`, enabled: false }); continue
    }
    const result = yield* planProfile(manifest, profile, agent, capability.selection === "strict" ? "strict" : "degraded").pipe(
      Effect.map((plan) => ({ plan })), Effect.catch((e) => Effect.succeed({ error: e.code })))
    if ("error" in result || result.plan.launch && "refused" in result.plan.launch) {
      const refusal = "error" in result ? { code: result.error, message: result.error } : result.plan.launch && "refused" in result.plan.launch ? result.plan.launch.refused : undefined
      rows.push({ agent, status: "needs setup", code: refusal?.code, explanation: refusal?.message ?? "Inspect native plan.", enabled: false }); continue
    }
    rows.push({ agent, status: capability.selection === "strict" ? "ready" : "works with limitations",
      explanation: [...(result.plan.limitations ?? capability.limitations), "Planning checks only; model execution has not been tested."].join(" "),
      enabled: manifest.data.profiles[profile]!.agents === undefined || consent !== undefined,
      consentRequired: false })
  }
  return rows
})

export const previewConfiguration = Effect.fnUntraced(function*(file: string, proposalFile: string, register = false) {
  const fs = yield* FileSystem.FileSystem
  const original = yield* loadManifest(file)
  const before = yield* readJson(original.file)
  if (digest(before.text) !== original.fingerprint) return yield* fail("CONFIG_STALE", "configuration changed during preview; retry")
  const proposed = yield* readJson(path.resolve(proposalFile))
  yield* validatePortable(proposed.data)
  let bindingsChange: Change | undefined
  let input = proposed.data
  if (original.bindings) {
    const local = yield* readJson(original.bindings.file)
    // Removing a declaration also removes its local-only slots; never leave dangling bindings.
    const next = structuredClone(local.data)
    for (const id of Object.keys(next.profiles ?? {})) if (!Object.hasOwn(input.profiles ?? {}, id)) delete next.profiles[id]
    // A prompt file stays bound only while the proposal still declares it bound elsewhere (null).
    for (const [id, profile] of Object.entries(next.profiles ?? {}) as Array<[string, any]>) {
      if (profile?.prompt === undefined) continue
      const declared = (input.profiles as any)[id]?.prompt
      for (const slot of PROMPT_SLOTS) {
        const holder = slot.slice(0, -1).reduce<any>((node, key) => node?.[key], profile.prompt)
        const wanted = slot.reduce<any>((node, key) => (node && typeof node === "object" ? node[key] : undefined), declared)
        if (holder && typeof holder === "object" && holder.file !== undefined && wanted !== null) delete holder.file
      }
      for (const harness of ["pi", "claude", "codex", "omp"]) if (profile.prompt[harness] && Object.keys(profile.prompt[harness]).length === 0) delete profile.prompt[harness]
      if (Object.keys(profile.prompt).length === 0) delete profile.prompt
    }
    const binding = yield* Effect.fromResult(validateBindings(next))
    const resolved = yield* Effect.fromResult(applyBindings(input, binding, `bindings:${original.bindings.file}#${original.bindings.host}`))
    input = resolved.data
    if (jsonText(next) !== jsonText(local.data)) bindingsChange = { file: original.bindings.file, before: local.text, after: jsonText(next) }
  }
  const data = yield* Effect.fromResult(validateManifestData(input))
  // Rehoming mutable state is a migration, not an ordinary profile edit.
  if (data.stateRoot !== original.data.stateRoot) return yield* fail("CONFIG_STATE_MIGRATION", "profile edits cannot move stateRoot; keep the existing state root")
  const candidate: Manifest = { ...original, data, fingerprint: previewId(proposed.text) }
  const profiles = []
  for (const id of [...new Set([...Object.keys(original.data.profiles), ...Object.keys(data.profiles)])].sort()) {
    const old = original.data.profiles[id]
    const next = data.profiles[id]
    const selection = next ? yield* resolveProfile(candidate, id) : undefined
    // A missing old grant must not prevent an edit that removes/fixes it.
    const oldSelection = old ? yield* resolveProfile(original, id).pipe(Effect.map((value) => ({ value })), Effect.catch((error) => Effect.succeed({ error: error.code }))) : undefined
    const oldSelected = oldSelection && "value" in oldSelection ? oldSelection.value.selected : undefined
    const action = !old ? "create" : !next ? "delete" : JSON.stringify(old) === JSON.stringify(next) && JSON.stringify(selection?.selected) === JSON.stringify(oldSelected) ? "unchanged" : "edit"
    profiles.push({ id, action, selected: selection?.selected ?? [], previous: oldSelected?.map((s) => s.id) ?? [],
      ...(oldSelection && "error" in oldSelection ? { previousIssue: oldSelection.error } : {}),
      targets: next ? yield* targetReport(candidate, id) : [],
      preserved: "Canonical skills, other profiles and native auth/session state. Existing native sessions are never reconfigured." })
  }
  // Changes to shared base/native/MCP policy also invalidate previously generated views.
  const sharedChanged = JSON.stringify({ ...original.data, profiles: {} }) !== JSON.stringify({ ...data, profiles: {} })
  const changed = profiles.filter((p) => p.action !== "unchanged" || sharedChanged).map((p) => p.id)
  const changes: Array<Change> = [{ file: original.file, before: before.text, after: jsonText(proposed.data) }, ...(bindingsChange ? [bindingsChange] : [])]
  const launchDefault = register && Object.keys(data.profiles).length ? yield* previewRegistration(candidate) : undefined
  const registration = launchDefault ? {
    file: launchDefault.file,
    action: launchDefault.unchanged ? "unchanged" : launchDefault.change.before === null ? "register" : "preserved",
    registered: launchDefault.registered,
    previewId: launchDefault.previewId
  } : undefined
  if (launchDefault && registration?.action === "register") changes.push(launchDefault.change)
  const result = { manifest: original.file, profiles, sharedChanged, changes, changed, register, registration,
    original, candidate,
    proposal: path.resolve(proposalFile),
    readOnly: true,
    commitOffer: "Review the portable configuration diff, then use repo-checkpoint to create a scoped local Git commit. Nothing is pushed." }
  // Skill fingerprints and per-target readiness are in the approval token, not just the JSON proposal.
  return { ...result, previewId: previewId({ changes, profiles, sharedChanged, registration, register }) }
}, Effect.mapError((e) => isPlatformError(e) ? fromPlatformError(e) : e))

/** Ignore routing identity and the generation path derived from it. */
const nativePlanInputs = ({ id, manifestFingerprint: _fingerprint, ...plan }: Plan) => {
  if (plan.agent !== "omp" || plan.generated === undefined) return plan
  const generationOverlay = ompOverlay(path.join(plan.viewRoot, id, "skills"))
  const generated = plan.generated.map((file) => file.relative === OMP_OVERLAY_FILE && file.content === generationOverlay
    ? { ...file, content: ompOverlay(path.join(plan.viewRoot, "<generation>", "skills")) }
    : file)
  return { ...plan, generated }
}

/** Routing metadata and unrelated targets do not change an existing native view. Never touch it. */
const sameNativePlan = Effect.fnUntraced(function*(original: Manifest, candidate: Manifest, profile: string, agent: AgentId) {
  if (!candidate.data.profiles[profile] || !candidate.data.targets[agent]) return false
  const mode = capabilityFor(original.data.version, agent).selection === "strict" ? "strict" : "degraded"
  const before = yield* planProfile(original, profile, agent, mode)
  const after = yield* planProfile(candidate, profile, agent, mode)
  return JSON.stringify(nativePlanInputs(before)) === JSON.stringify(nativePlanInputs(after))
}, Effect.orElseSucceed(() => false))

export const applyConfiguration = Effect.fnUntraced(function*(preview: Effect.Success<ReturnType<typeof previewConfiguration>>, expected: string) {
  const fs = yield* FileSystem.FileSystem
  yield* approved(preview.previewId, expected)
  const fresh = yield* previewConfiguration(preview.manifest, preview.proposal, preview.register)
  yield* approved(fresh.previewId, expected)
  if (fresh.registration?.action === "register") yield* fs.makeDirectory(path.dirname(fresh.registration.file), { recursive: true })
  yield* verifyChanges(fresh.changes)
  // The existing owner-aware lifecycle refuses drift/active launches and preserves native state.
  for (const id of fresh.changed) {
    if (!fresh.original.data.profiles[id]) continue
    for (const agent of AgentIds) {
      const context = yield* viewContext(fresh.original, id, agent)
      if (yield* fs.exists(path.join(path.dirname(context.privateRoot), "owner.json"))) {
        if (yield* sameNativePlan(fresh.original, fresh.candidate, id, agent)) continue
        yield* removeView(context)
      }
    }
  }
  const result = yield* commitChanges(fresh.manifest, fresh.changes)
  return { ...result, previewId: expected, saved: fresh.manifest, profiles: fresh.profiles.map(({ id, action }) => ({ id, action })),
    registration: fresh.registration ? { ...fresh.registration, registered: fresh.registration.action === "register" || fresh.registration.registered } : undefined,
    next: fresh.registration?.action === "preserved"
      ? "Existing launch default preserved. Use hprof register <manifest> to review switching it, or hprof run <manifest> <profile> <agent> <mode>."
      : fresh.registration
        ? "Launch with hprof <profile> <agent> from your project directory. No shell aliases, native-default changes or agent launches were performed."
        : "Future launches apply the approved configuration. Canonical skills and native state were not removed; no default cleanup or Git commit was performed." }
}, Effect.mapError((e) => isPlatformError(e) ? fromPlatformError(e) : e))
