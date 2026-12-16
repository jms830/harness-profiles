/**
 * Read-only and export subcommands: validate, list, resolve, guidance,
 * instructions, harness, inspect-pi, plus the create-only `init` and the
 * preview-first `migrate` (writes only a new file after an explicit preview id). Each command
 * loads the explicit manifest, runs domain Effects and prints a concise human
 * result or, with `--json`, the complete JSON value. None opens credential
 * files or starts native processes.
 */
import { Console, Effect, FileSystem, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { editGuidance, inspectPi, type PiInventory } from "../adoption/inspect.ts"
import { previewMigration, previewSplit, writeMigration, writeSplit } from "../adoption/migrate.ts"
import { AdoptionError, fromPlatformError } from "../domain/errors.ts"
import { AgentIds, Identifier, loadManifest, validateManifestData, type ManifestData } from "../domain/manifest.ts"
import { canonicalPath, Modes, planProfile } from "../domain/plan.ts"
import { resolveProfile, scanInventory, skippedBundle } from "../domain/skills.ts"
import { warnSkipped } from "../reporting/skipped.ts"
import { harnessDescriptor, instructions, Protocols, Surfaces } from "../exports/descriptors.ts"
import { fail } from "../workspace/files.ts"
import { registerInitialManifest, registrationFile } from "../workspace/registration.ts"
import { defaultLaunchAgents } from "./named.ts"
import { renderFailures } from "./output.ts"
import { jsonFlag } from "./plan.ts"
import { selfInvocation } from "./selfInvocation.ts"

const manifestArg = Argument.String("manifest").pipe(Argument.withDescription("Path to the profiles manifest (JSON)"))
const profileArg = Argument.String("profile").pipe(Argument.withSchema(Identifier), Argument.withDescription("Profile identifier"))
const agentArg = Argument.Literals("agent", AgentIds).pipe(Argument.withDescription(`Target harness: ${AgentIds.join("|")}`))
const modeArg = Argument.Literals("mode", Modes).pipe(Argument.withDescription(`Selection mode: ${Modes.join("|")}`))

const print = (json: boolean, value: unknown, human: () => string) => Console.log(json ? JSON.stringify(value, null, 2) : human())

export const validateCommand = Command.make("validate", { manifest: manifestArg, json: jsonFlag }, ({ json, manifest }) =>
  Effect.gen(function*() {
    const loaded = yield* loadManifest(manifest)
    const ids = Object.keys(loaded.data.profiles)
    // Every profile resolves, so no invalid bundle is selected; report the ones its inventory skipped.
    const resolutions = yield* Effect.forEach(ids, (id) => resolveProfile(loaded, id))
    const skipped = ids.length ? resolutions[0]!.skipped ?? [] : (yield* scanInventory(loaded)).invalid.map(skippedBundle)
    yield* warnSkipped(skipped, json ? "json" : "human")
    yield* print(json, skipped.length ? { valid: true, skipped } : { valid: true }, () =>
      `valid: ${ids.length} profile(s) resolve${skipped.length ? `; ${skipped.length} invalid skill bundle(s) skipped (not selected)` : ""}`)
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Validate the manifest and resolve every profile's skills; list invalid, unselected bundles (read-only)"))

export const listCommand = Command.make("list", { manifest: manifestArg, json: jsonFlag }, ({ json, manifest }) =>
  Effect.gen(function*() {
    const { candidates: all, invalid } = yield* scanInventory(yield* loadManifest(manifest))
    yield* warnSkipped(invalid.map(skippedBundle), json ? "json" : "human")
    yield* print(json, all, () => all.map((skill) => `${skill.name}\t${skill.source}\t${skill.origin}\t${skill.path}`).join("\n"))
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("List canonical skills discovered in every approved source (read-only)"))

export const resolveCommand = Command.make("resolve", { manifest: manifestArg, profile: profileArg, json: jsonFlag }, ({ json, manifest, profile }) =>
  Effect.gen(function*() {
    const resolution = yield* resolveProfile(yield* loadManifest(manifest), profile)
    yield* print(json, resolution, () => resolution.selected.map((skill) => `${skill.id}\t${skill.origin}\t${skill.path}`).join("\n"))
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Resolve one profile's selected skills (read-only)"))

export const guidanceCommand = Command.make("guidance", { manifest: manifestArg, profile: profileArg, json: jsonFlag }, ({ json, manifest, profile }) =>
  Effect.gen(function*() {
    const guidance = yield* editGuidance(yield* loadManifest(manifest), profile)
    yield* print(json, guidance, () => [`baseline: ${guidance.baseline}`, ...guidance.skills.map((s) => `${s.id}\t${s.origin}\towner ${s.updateOwner}\t${s.path}`), "", ...guidance.choices.map((c) => `- ${c}`)].join("\n"))
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Explain how to replace or vary a selected skill without editing installer-owned bytes"))

export const instructionsCommand = Command.make("instructions", { manifest: manifestArg }, ({ manifest }) =>
  Effect.gen(function*() {
    yield* Console.log(instructions(selfInvocation(), yield* loadManifest(manifest)))
  }).pipe(renderFailures("human"))).pipe(Command.withDescription("Print the ordinary-session launch reference to stdout only; never writes instruction files"))

export const harnessCommand = Command.make("harness", {
  manifest: manifestArg,
  profile: profileArg,
  agent: agentArg,
  mode: modeArg,
  surface: Argument.Literals("surface", Surfaces).pipe(Argument.withDescription(`Harness surface: ${Surfaces.join("|")}`)),
  protocol: Argument.Literals("protocol", Protocols).pipe(Argument.withDefault("interactive"), Argument.withDescription(`Native protocol: ${Protocols.join("|")} (default interactive)`)),
  json: jsonFlag
}, ({ agent, json, manifest, mode, profile, protocol, surface }) =>
  Effect.gen(function*() {
    const loaded = yield* loadManifest(manifest)
    yield* planProfile(loaded, profile, agent, mode)
    const descriptor = yield* Effect.fromResult(harnessDescriptor(selfInvocation(), loaded, profile, agent, mode, surface, protocol))
    yield* print(json, descriptor, () => [`${surface} ${protocol} descriptor (shell: false)`, `executable ${descriptor.executable}`, `argv       ${JSON.stringify(descriptor.argv)}`, `cwd        ${descriptor.cwd}`, ...descriptor.constraints.map((c) => `- ${c}`)].join("\n"))
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Print a literal executable/argv/cwd descriptor for Orca, Herdr or T3; modifies no harness records"))

export const inspectPiCommand = Command.make("inspect-pi", {
  manifest: manifestArg,
  path: Argument.String("profile-path").pipe(Argument.withDescription("Explicit absolute path of an existing Pi profile directory")),
  json: jsonFlag
}, ({ json, manifest, path }) =>
  Effect.gen(function*() {
    const report: PiInventory = yield* inspectPi(yield* loadManifest(manifest), path)
    yield* print(json, report, () => [`${report.profile} (dry run; ${report.forbidden})`, `settings: ${report.settings}`, ...(report.wholeDirectoryLink ? [`skills: whole-directory link -> ${report.wholeDirectoryLink.originalTarget} (${report.wholeDirectoryLink.action})`] : report.skills.map((s) => `${s.name}\t${s.kind}\t${s.conflict ?? "known canonical reference"}`))].join("\n"))
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Describe an existing Pi profile's skills entries without opening any file inside it"))

const initialManifest = (stateRoot: string, cwd: string, shared = false): unknown => ({
  version: shared ? 2 : 1,
  stateRoot,
  sources: {},
  bindings: {},
  base: [],
  profiles: { default: { purpose: "Explicit curated profile", cwd, add: [], exclude: [] } },
  targets: Object.fromEntries((shared ? defaultLaunchAgents : ["pi"])
    .map((agent) => [agent, { executable: agent, env: [] }]))
})

export const initCommand = Command.make("init", {
  manifest: manifestArg,
  stateRoot: Argument.String("state-root").pipe(Argument.withDescription("Absolute state root for generated views")),
  cwd: Argument.String("cwd").pipe(Argument.withDescription("Absolute working directory, or . for the invoking directory")),
  shared: Flag.Boolean("shared").pipe(Flag.withDefault(false), Flag.withDescription("Create a v2 configuration using shared native identity (native package/context setup still required)")),
  noRegister: Flag.Boolean("no-register").pipe(Flag.withDefault(false), Flag.withDescription("Create the shared manifest without registering it for short launches")),
  json: jsonFlag
}, ({ cwd, json, manifest, noRegister, stateRoot, shared }) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const data: ManifestData = yield* Effect.fromResult(validateManifestData(initialManifest(stateRoot, cwd, shared)))
    const launchManifest = shared && !noRegister ? yield* canonicalPath(manifest) : undefined
    if (launchManifest && launchManifest === (yield* canonicalPath(registrationFile()))) {
      return yield* fail("INIT_REGISTRATION_PATH", "the manifest and HPROF_CONFIG must be separate files")
    }
    const body = new TextEncoder().encode(`${JSON.stringify(data, null, 2)}\n`)
    yield* fs.writeFile(manifest, body, { flag: "wx", mode: 0o600 }).pipe(
      Effect.mapError((error) =>
        error.reason._tag === "AlreadyExists" ? new AdoptionError({ code: "INIT_EXISTS", message: "manifest already exists; init never overwrites" }) : fromPlatformError(error)
      )
    )
    const registered = launchManifest ? yield* registerInitialManifest(launchManifest) : false
    yield* print(json, data, () => `created ${manifest}${registered
      ? `\nRegistered the default profile. After native setup, launch with ${defaultLaunchAgents.map((agent) => `hprof ${agent}`).join(", ")}.`
      : launchManifest ? "\nExisting launch registration preserved." : ""}`)
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Create a minimal manifest and register a first shared configuration for short launches"))

export const migrateCommand = Command.make("migrate", {
  manifest: manifestArg,
  adoptShared: Flag.String("adopt-shared").pipe(Flag.atLeast(0), Flag.withDescription("Profile to switch to shared base identity (repeatable); every other profile stays isolated")),
  write: Flag.String("write").pipe(Flag.optional, Flag.withDescription("Write the previewed v2 (or portable) manifest to this NEW file (never the original)")),
  expect: Flag.String("expect").pipe(Flag.optional, Flag.withDescription("Preview id the written migration must match")),
  splitBindings: Flag.String("split-bindings").pipe(Flag.optional, Flag.withDescription("Instead: split this machine-local manifest into a portable manifest + a local bindings file for this host label")),
  writeBindings: Flag.String("write-bindings").pipe(Flag.optional, Flag.withDescription("With --split-bindings: write the bindings to this NEW file")),
  json: jsonFlag
}, ({ adoptShared, expect, json, manifest, splitBindings, write, writeBindings }) =>
  Effect.gen(function*() {
    if (Option.isSome(splitBindings)) {
      const split = yield* previewSplit(yield* loadManifest(manifest), splitBindings.value)
      if (Option.isNone(write) && Option.isNone(writeBindings)) {
        yield* print(json, split, () => [
          `split preview ${split.previewId} (host ${split.host}; nothing written)`,
          ...split.moved.map((pointer) => `moves to bindings: ${pointer}`),
          ...split.preserved.map((line) => `preserved: ${line}`),
          `apply: hprof migrate ${manifest} --split-bindings ${split.host} --write <portable.json> --write-bindings <bindings.json> --expect ${split.previewId}`
        ].join("\n"))
        return
      }
      if (Option.isNone(write) || Option.isNone(writeBindings) || Option.isNone(expect)) {
        return yield* new AdoptionError({ code: "MIGRATE_STALE_PREVIEW", message: "a split write needs --write, --write-bindings and --expect <preview id> from a reviewed preview" })
      }
      const written = yield* writeSplit(split, expect.value, write.value, writeBindings.value)
      yield* print(json, written, () => `wrote ${written.written.portable} and ${written.written.bindings}; use: ${written.use}; ${written.cutback}`)
      return
    }
    const preview = yield* previewMigration(yield* loadManifest(manifest), adoptShared)
    if (Option.isNone(write)) {
      yield* print(json, preview, () => [
        `migration preview ${preview.previewId} (v1 -> v2; nothing written)`,
        ...preview.profiles.map((p) => `${p.id}\t${p.identity}\tprivate auth.json ${p.existingPrivateState["auth.json"]}\t${p.reason}`),
        ...preview.preserved.map((line) => `preserved: ${line}`),
        `apply: hprof migrate ${manifest} ${adoptShared.map((id) => `--adopt-shared ${id} `).join("")}--write <new-manifest.json> --expect ${preview.previewId}`
      ].join("\n"))
      return
    }
    if (Option.isNone(expect)) return yield* new AdoptionError({ code: "MIGRATE_STALE_PREVIEW", message: "--write requires --expect <preview id> from a reviewed preview" })
    const result = yield* writeMigration(preview, expect.value, write.value)
    yield* print(json, result, () => `wrote ${result.written}; ${result.cutback}`)
  }).pipe(renderFailures(json ? "json" : "human"))).pipe(Command.withDescription("Preview (default) or write an explicit v1 -> v2 manifest migration; private identities are preserved"))
