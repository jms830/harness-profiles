/** Clone/setup resolves local paths only. Grants remain in the portable manifest;
 * absent or ambiguous skills are reported, never installed/substituted/dropped. */
import { Effect, FileSystem, Result } from "effect"
import { isPlatformError } from "effect/PlatformError"
import * as os from "node:os"
import * as path from "node:path"
import { applyBindings, PROMPT_SLOTS, validateBindings, type LocalBindings } from "../domain/bindings.ts"
import { fromPlatformError } from "../domain/errors.ts"
import { AgentIds, validateManifestData, type Manifest } from "../domain/manifest.ts"
import { inside, isAbsoluteWithoutTraversal, isIdentifier, isSafeBindingPath } from "../domain/paths.ts"
import { resolveProfile, selectedIds } from "../domain/skills.ts"
import { findExecutable, targetReport } from "./configure.ts"
import { PI_PACKAGE_NAME, resolvePiPolicy } from "../native/pi/context.ts"
import { defaultSkillRoots, discoverSkills } from "./discovery.ts"
import { approved, commitChanges, fail, jsonText, previewId, readJson } from "./files.ts"
import { validatePortable } from "./portable.ts"

export interface SetupOptions {
  readonly roots: ReadonlyArray<string>
  readonly includeDefaults?: boolean
  readonly sources: ReadonlyArray<string>
  readonly stateRoot: string
  readonly host: string
  readonly piPackage?: string | undefined
  readonly piNode?: string | undefined
  readonly piProviders?: ReadonlyArray<string>
}
const mappings = (values: ReadonlyArray<string>) => Effect.try({
  try: () => Object.fromEntries(values.map((value) => {
    const at = value.indexOf("=")
    const id = value.slice(0, at), root = value.slice(at + 1)
    if (at < 1 || !isIdentifier(id) || !path.isAbsolute(root)) throw new Error()
    return [id, root]
  })), catch: () => fail("SETUP_SOURCE_INVALID", "source maps must be source-id=/absolute/existing/directory")
})

// Follow the selected Pi launcher only: an npm bin symlink resolves to
// <package>/dist/cli.js; the managed shim is <agent>/bin/pi.
const discoverPiPackage = Effect.fnUntraced(function*(executable: string | undefined) {
  if (!executable) return undefined
  const fs = yield* FileSystem.FileSystem
  const actual = yield* fs.realPath(executable).pipe(Effect.orElseSucceed(() => executable))
  const parent = path.dirname(path.dirname(actual))
  const managed = path.join(parent, "install")
  const version = yield* fs.readFileString(path.join(managed, "current-version")).pipe(Effect.map((s) => s.trim()), Effect.orElseSucceed(() => ""))
  // Any installed version is bound; an untested one is reported at plan and launch, never refused.
  const candidate = /^\d+\.\d+\.\d+/.test(version) ? path.join(managed, "releases", version, "node_modules", PI_PACKAGE_NAME) : parent
  const metadata = yield* readJson(path.join(candidate, "package.json")).pipe(Effect.option)
  return metadata._tag === "Some" && metadata.value.data?.name === PI_PACKAGE_NAME && typeof metadata.value.data.version === "string"
    ? candidate : undefined
})

export const previewSetup = Effect.fnUntraced(function*(file: string, options: SetupOptions) {
  const fs = yield* FileSystem.FileSystem
  const full = path.resolve(file)
  const portable = yield* readJson(full)
  const spec = portable.data
  const intent = yield* validatePortable(spec)
  const manual = yield* mappings(options.sources)
  for (const id of Object.keys(manual)) if (!Object.hasOwn(spec.sources, id)) return yield* fail("SETUP_SOURCE_UNKNOWN", "source map names an undeclared source")
  const repo = path.dirname(full)
  const hints = Object.values(spec.sources).flatMap((s: any) => typeof s.repositoryPath === "string" && isSafeBindingPath(s.repositoryPath) ? [path.join(repo, s.repositoryPath)] : [])
  const discovery = yield* discoverSkills([...(options.includeDefaults === false ? [] : defaultSkillRoots()), ...options.roots, ...hints])
  const bindings: any = { version: 1, host: options.host, ...(spec.stateRoot === undefined ? { stateRoot: path.resolve(options.stateRoot) } : {}), sources: {}, profiles: {}, targets: {} }
  const problems: Array<{ location: string; reason: string; candidates?: string[] }> = []
  const allIds = [...new Set(Object.values(spec.profiles).flatMap((p: any) => selectedIds(spec.base ?? [], p.add ?? [], p.exclude ?? [])))]
  for (const [id, source] of Object.entries(spec.sources) as Array<[string, any]>) {
    if (source.root !== undefined) continue
    const hint = source.repositoryPath
    let root = manual[id] ?? (typeof hint === "string" && isSafeBindingPath(hint) && inside(repo, path.resolve(repo, hint)) ? path.resolve(repo, hint) : undefined)
    if (root) {
      const canonical = yield* fs.realPath(root).pipe(Effect.option)
      if (canonical._tag === "None" || (hint && !manual[id] && !inside(yield* fs.realPath(repo), canonical.value))) {
        problems.push({ location: `sources.${id}`, reason: "repository source is missing or escapes the repository; supply an explicit source map" }); continue
      }
      root = canonical.value
    } else {
      const bound = allIds.filter((name) => spec.bindings?.[name]?.source === id)
      const names = bound.length ? bound : allIds.filter((name) => !spec.bindings?.[name])
      const rootFor = (name: string, canonical: string) => spec.bindings?.[name]?.path === "." ? canonical : path.dirname(canonical)
      const candidates = [...new Set(discovery.skills.filter((s) => names.includes(s.name)).map((s) => rootFor(s.name, s.path)))].filter((candidate) =>
        names.length > 0 && names.every((name) => discovery.skills.some((s) => s.name === name && rootFor(name, s.path) === candidate)))
      if (candidates.length === 1 && names.every((name) => discovery.skills.filter((s) => s.name === name).length === 1)) root = candidates[0]
      else { problems.push({ location: `sources.${id}`, reason: "source needs an explicit local directory; no ambiguous or missing grant is substituted", candidates }); continue }
    }
    bindings.sources[id] = { root }
    if (source.draftRoot === undefined && Object.values(spec.profiles).some((p: any) => p.authoring?.source === id)) {
      problems.push({ location: `sources.${id}.draftRoot`, reason: "authoring needs an existing local draft root; configure it explicitly" })
    }
  }
  for (const [id, profile] of Object.entries(spec.profiles) as Array<[string, any]>) if (profile.cwd === undefined) bindings.profiles[id] = { cwd: "." }
  // A prompt file declared as bound elsewhere (null) has no discoverable local path: name it.
  for (const [id, profile] of Object.entries(spec.profiles) as Array<[string, any]>) {
    for (const slot of PROMPT_SLOTS) {
      if (slot.reduce<any>((node, key) => (node && typeof node === "object" ? node[key] : undefined), profile.prompt) === null) {
        problems.push({ location: `profiles.${id}.prompt.${slot.join(".")}`, reason: "declared prompt file needs a local absolute path in the bindings file" })
      }
    }
  }
  let piExecutable: string | undefined
  const sdkProfiles = Object.entries(intent.profiles).filter(([, profile]) =>
    intent.targets.pi && intent.version === 2 && (!profile.agents || profile.agents.pi) && resolvePiPolicy(intent.native?.pi, profile.native?.pi).route === "sdk-host")
  for (const agent of AgentIds) {
    if (!spec.targets[agent]) continue
    const executable = yield* findExecutable(spec.targets[agent].executable ?? agent)
    if (spec.targets[agent].executable === undefined) bindings.targets[agent] = { executable: executable ?? agent }
    if (agent === "pi") piExecutable = executable
    if (!executable && (agent !== "pi" || sdkProfiles.length === 0)) problems.push({ location: `targets.${agent}`, reason: "agent not found on PATH; no installation was attempted" })
  }
  type PiLocal = NonNullable<NonNullable<LocalBindings["native"]>["pi"]>
  const piLocal: PiLocal = {}
  const seen = new Set<string>()
  for (const option of options.piProviders ?? []) {
    const at = option.indexOf("=")
    const selector = option.slice(0, at), location = option.slice(at + 1)
    const parts = selector.split("/")
    if (at < 1 || parts.length > 2 || !parts.every(isIdentifier) || !isAbsoluteWithoutTraversal(location) || seen.has(selector)) {
      return yield* fail("SETUP_PI_PROVIDER_INVALID", "provider maps must be unique [profile/]module-id=/absolute/module-path")
    }
    seen.add(selector)
    const profile = parts.length === 2 ? parts[0] : undefined
    const id = parts.at(-1)!
    const pi = profile === undefined ? intent.native?.pi : intent.profiles[profile]?.native?.pi
    if (!pi?.providerModules?.some((module) => module.id === id)) return yield* fail("BINDINGS_UNKNOWN_ID", `setup provider map '${selector}' does not name a declared module at this scope`)
    const resolved = yield* fs.realPath(location).pipe(Effect.orElseSucceed(() => location))
    const scoped = profile === undefined ? piLocal : ((bindings.profiles[profile] ??= {}).native ??= {}).pi ??= {}
    // Use data properties even for names inherited from Object.prototype.
    Object.defineProperty(scoped.providerModules ??= {}, id, { value: resolved, enumerable: true })
  }
  const needsPackage = sdkProfiles.some(([, profile]) => !resolvePiPolicy(intent.native?.pi, profile.native?.pi).package)
  if (needsPackage) {
    for (const explicit of [options.piPackage, options.piNode]) {
      if (explicit !== undefined && !isAbsoluteWithoutTraversal(explicit)) return yield* fail("SETUP_PI_PACKAGE_INVALID", "--pi-package and --pi-node require absolute paths without traversal")
    }
    const root = options.piPackage ?? (yield* discoverPiPackage(piExecutable))
    const node = options.piNode ?? (yield* findExecutable("node"))
    if (root && node) Object.assign(piLocal, { package: { root, node } })
    else problems.push({ location: "native.pi.package", reason: "Pi SDK package or Node not found; supply --pi-package /installed/pi-package and --pi-node /path/to/node" })
  } else if (options.piPackage || options.piNode) return yield* fail("SETUP_PI_PACKAGE_INVALID", "no approved profile needs the Pi SDK host binding")
  if (Object.keys(piLocal).length) bindings.native = { pi: piLocal }
  const local = yield* Effect.fromResult(validateBindings(bindings))
  const resolved = applyBindings(spec, local, `bindings:setup#${options.host}`)
  let profiles: Array<{ id: string; targets: Effect.Success<ReturnType<typeof targetReport>> }> = []
  let valid = false
  if (Result.isSuccess(resolved)) {
    const validation = validateManifestData(resolved.success.data)
    if (Result.isSuccess(validation)) {
      const manifest: Manifest = { file: full, data: validation.success, fingerprint: previewId(portable.text) }
      const check = yield* Effect.gen(function*() {
        const reports = []
        for (const id of Object.keys(manifest.data.profiles)) reports.push({ id, selected: (yield* resolveProfile(manifest, id)).selected, targets: yield* targetReport(manifest, id) })
        return reports
      }).pipe(Effect.result)
      if (Result.isSuccess(check)) { profiles = check.success; valid = true }
      else problems.push({ location: "profiles", reason: check.failure.code })
    } else problems.push({ location: "manifest", reason: validation.failure.code })
  } else problems.push({ location: "bindings", reason: resolved.failure.code })
  for (const { id, targets } of profiles) {
    const pi = targets.find((target) => target.agent === "pi")
    if (pi?.status === "needs setup" && (!intent.profiles[id]?.agents || intent.profiles[id]?.agents?.pi)) {
      problems.push({ location: `profiles.${id}.pi`, reason: `${pi.explanation}${pi.code === "PI_PROVIDER_MODULE" ? " Supply --pi-provider [profile/]module-id=/installed/module (use the declaration's scope)." : ""}` })
    }
  }
  const report = { manifest: full, bindings, problems, profiles, valid, options,
    piPlanReady: valid && sdkProfiles.length > 0 && sdkProfiles.every(([id]) => profiles.find((p) => p.id === id)?.targets.some((t) => t.agent === "pi" && t.status === "ready")),
    preserved: "Grants, skill contents, native identities and defaults. Nothing acquired, installed, granted, applied or registered." }
  return { ...report, previewId: previewId({ ...report, portable: portable.text, inventory: discovery.inventoryId }) }
}, Effect.mapError((e) => isPlatformError(e) ? fromPlatformError(e) : e))

export const writeSetup = Effect.fnUntraced(function*(preview: Effect.Success<ReturnType<typeof previewSetup>>, expected: string, output: string) {
  yield* approved(preview.previewId, expected)
  const fresh = yield* previewSetup(preview.manifest, preview.options)
  yield* approved(fresh.previewId, expected)
  if (!fresh.valid) return yield* fail("SETUP_UNRESOLVED", "resolve missing/ambiguous sources before writing local bindings; no grants were changed")
  const full = path.resolve(output)
  if (!full.endsWith(".local.json")) return yield* fail("SETUP_LOCAL_FILE", "write machine-local bindings to a .local.json file (excluded from repository checkpoints)")
  yield* commitChanges(full, [{ file: full, before: null, after: jsonText(fresh.bindings) }])
  return { written: full, manifest: fresh.manifest, piPlanReady: fresh.piPlanReady, problems: fresh.problems, profiles: fresh.profiles,
    next: "Resolve reported gaps and review target readiness before registering with --bindings pointing to the local file. No model execution, launches or downloads occurred." }
})
