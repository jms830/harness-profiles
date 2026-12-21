/**
 * One deliberately scoped draft trial (v0.1 src/adoption.js `trial`).
 *
 * A disposable manifest under `<stateRoot>/trials/<token>/` grants exactly one
 * draft bundle (by explicit binding) next to the profile's current skills for
 * one Pi session (`--no-session` forced). The original manifest, approval
 * boundaries and draft bytes are never edited; nothing is promoted. For v2
 * manifests the profile's native/MCP policy is carried through unchanged.
 *
 * Cleanup runs exactly once after the session — also on failure or
 * interruption — and removes only owned resources: the owned view (journaled
 * remove), its metadata, empty directories and the unchanged trial manifest.
 * Unexpected native state is preserved and reported; nothing is deleted
 * recursively.
 */
import { Effect, Exit, FileSystem, Option, Schema } from "effect"
import { isPlatformError } from "effect/PlatformError"
import { randomUUID } from "node:crypto"
import * as path from "node:path"
import { fromPlatformError } from "../domain/errors.ts"
import { type Manifest, validateManifestData } from "../domain/manifest.ts"
import { decodeUtf8, digest } from "../domain/paths.ts"
import { canonicalPath, planProfile } from "../domain/plan.ts"
import { readSkill, resolveProfile, resource } from "../domain/skills.ts"
import { LaunchContributor } from "../launch/contributor.ts"
import { LaunchError } from "../launch/errors.ts"
import { validateForwarded } from "../launch/invocation.ts"
import { launchProfile, type NativeOutcome } from "../launch/lifetime.ts"
import { ViewHost } from "../views/host.ts"
import { files, lstat, safeDirectory } from "../views/metadata.ts"
import { removeView, viewLocation } from "../views/transactions.ts"
import { warnSkipped } from "../reporting/skipped.ts"

export class TrialError extends Schema.TaggedError<TrialError>()("TrialError", {
  code: Schema.Literals(["TRIAL_NO_DRAFT_ROOT", "TRIAL_NAME_COLLISION", "TRIAL_MANIFEST_DRIFT"]),
  message: Schema.String
}) {}

export const CLEANED = "owned resources removed"

export interface TrialOutcome extends NativeOutcome {
  /** `owned resources removed`, or where unexpected native/unowned state was preserved. */
  readonly cleanup: string
}

const fsOp = <A>(effect: Effect.Effect<A, import("effect/PlatformError").PlatformError>) => Effect.mapError(effect, fromPlatformError)

/** rmdir only: true when gone (or never created), false when non-empty and therefore preserved. */
const removeIfEmpty = (directory: string) =>
  ViewHost.use((host) => host.removeEmptyDirectory(directory)).pipe(
    Effect.as(true),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound" || error.reason._tag === "Busy" || error.reason._tag === "AlreadyExists",
      (error) => Effect.succeed(error.reason._tag === "NotFound")
    )
  )

/**
 * Non-creating check: `directory` and every existing ancestor is a real directory (never a link).
 * Missing components are ignored, but their existing ancestors are still checked. Cleanup runs
 * only below a link-free chain, so a session that changes a trial link redirects nothing.
 */
const linkFree = Effect.fnUntraced(function*(directory: string) {
  for (let at = path.resolve(directory); ; at = path.dirname(at)) {
    const info = yield* lstat(at)
    if (Option.isSome(info) && info.value.type !== "Directory") return false
    if (path.dirname(at) === at) return true
  }
})

/** Run one trial session of `relative` (inside source `sourceId`'s draftRoot) with `profile`'s skills. */
export const trialProfile = (manifest: Manifest, profile: string, sourceId: string, relative: string, forwarded: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    // Validate the profile (disjoint roots, readiness) and arguments before any temporary write.
    const original = yield* planProfile(manifest, profile, "pi", "strict")
    const readiness = (yield* (yield* LaunchContributor).contribute(original, path.join(original.viewRoot, original.id))).readiness
    if (!readiness.ok) {
      return yield* new LaunchError({
        code: readiness.code !== undefined && /^[A-Z][A-Z0-9_]{0,63}$/.test(readiness.code) ? readiness.code : "LAUNCH_NOT_READY",
        message: readiness.message ?? "native context not ready"
      })
    }
    const native = ["--no-session", ...forwarded]
    yield* Effect.fromResult(validateForwarded("pi", native))
    const source = Object.hasOwn(manifest.data.sources, sourceId) ? manifest.data.sources[sourceId]! : undefined
    if (!source?.draftRoot) return yield* new TrialError({ code: "TRIAL_NO_DRAFT_ROOT", message: "trial requires an explicitly declared draftRoot" })
    const draftRoot = source.draftRoot
    const draft = yield* readSkill(yield* resource(draftRoot, relative))
    const selection = yield* resolveProfile(manifest, profile)
    if (selection.selected.some((skill) => skill.name === draft.name)) {
      return yield* new TrialError({ code: "TRIAL_NAME_COLLISION", message: "trial native skill name collides with granted skill; use an explicitly named variant" })
    }

    const token = `trial-${randomUUID()}`
    const root = path.join(yield* canonicalPath(manifest.data.stateRoot), "trials", token)
    const data = structuredClone(manifest.data) as any
    data.stateRoot = path.join(root, "state")
    data.base = []
    // Admit exactly this draft for this session; grant no other discovered draft.
    for (const declared of Object.values(data.sources) as Array<{ draftRoot?: string }>) delete declared.draftRoot
    data.sources[token] = { root: draftRoot, origin: "authored", owner: source.owner }
    data.bindings[token] = { source: token, path: relative }
    for (const skill of selection.selected) {
      const sourceRoot = yield* fsOp(fs.realPath(manifest.data.sources[skill.source]!.root))
      data.bindings[skill.id] = { source: skill.source, path: path.relative(sourceRoot, skill.path).split(path.sep).join("/") }
    }
    data.profiles = { [profile]: { ...data.profiles[profile], add: [...selection.selected.map((skill) => skill.id), token], exclude: [] } }
    const file = path.join(root, "manifest.json")
    const body = `${JSON.stringify(data, null, 2)}\n`

    // The trial manifest is planned from the exact bytes written here, never re-read from disk: the
    // native session can write inside the trial dir, and a rewritten file must not retarget cleanup.
    // It is already fully machine-local, so selected local bindings are not applied to it again.
    const trialManifest: Manifest = { file, data: yield* Effect.fromResult(validateManifestData(JSON.parse(body))), fingerprint: digest(body) }
    const replan = planProfile(trialManifest, profile, "pi", "strict")

    yield* safeDirectory(root)
    yield* fsOp(fs.writeFile(file, new TextEncoder().encode(body), { flag: "wx", mode: 0o600 }))
    // Cleanup targets are fixed now, before the session: re-planning later would canonicalize the
    // trial state root through whatever the session left there (a link would move the view outside).
    const owned = yield* replan

    const cleanup = Effect.gen(function*() {
      let preserved = false
      const plan = owned
      const view = viewLocation(plan)
      const unsafe = `native/unowned state preserved at ${root} (a link replaced part of the trial tree; nothing was removed through it)`
      if (!(yield* linkFree(plan.privateRoot))) return unsafe
      if (yield* fs.exists(view)) {
        yield* removeView(plan)
        // Re-check the view after the transaction: nothing below may resolve through a swapped-in link.
        yield* safeDirectory(view)
        for (const entry of ["receipt.json", "owner.json"]) {
          const info = yield* lstat(path.join(view, entry))
          if (Option.isNone(info)) continue
          if (info.value.type !== "File") preserved = true
          else yield* fs.remove(path.join(view, entry))
        }
      }
      for (const dir of [plan.privateRoot, path.join(view, "generations"), files(view).leases, view, path.dirname(view), path.dirname(path.dirname(view)), path.join(root, "state")]) {
        if (!(yield* linkFree(dir))) return unsafe
        if (!(yield* removeIfEmpty(dir))) preserved = true
      }
      if (digest(decodeUtf8(yield* fs.readFile(file))) !== digest(body)) {
        return yield* new TrialError({ code: "TRIAL_MANIFEST_DRIFT", message: "trial manifest drift; preserved for inspection" })
      }
      yield* fs.remove(file)
      if (!(yield* removeIfEmpty(root))) preserved = true
      return preserved ? `native/unowned state preserved at ${root}` : CLEANED
    }).pipe(Effect.mapError((error) => isPlatformError(error) ? fromPlatformError(error) : error))

    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const session = yield* Effect.exit(restore(Effect.gen(function*() {
          const plan = yield* replan
          // Report the skips of the plan actually launched (its inventory includes sibling drafts), once.
          yield* warnSkipped(plan.skipped)
          const contribution = yield* (yield* LaunchContributor).contribute(plan, path.join(plan.viewRoot, plan.id))
          return yield* launchProfile(plan, replan, native, contribution)
        })))
        const cleaned = yield* Effect.exit(cleanup)
        if (Exit.isFailure(session)) return yield* Effect.failCause(session.cause)
        if (Exit.isFailure(cleaned)) return yield* Effect.failCause(cleaned.cause)
        return { ...session.value, cleanup: cleaned.value } satisfies TrialOutcome
      })
    )
  }).pipe(Effect.mapError((error) => isPlatformError(error) ? fromPlatformError(error) : error))
