/**
 * `hprof t3-pi-prepare`: preview-first preparation of owned profile/variant
 * facades and a deterministic, nonsecret T3 registration worksheet.
 *
 * Preview reads the current registration and existing facade bytes only.
 * Apply requires the exact reviewed preview id, refuses a selected blocked
 * variant or any collision before writing, and then replaces only selected
 * hprof-owned facades, each atomically (temporary file + rename). An
 * interrupted apply leaves every facade either old or new; previewing again
 * reports the actual state and applying again is safe.
 *
 * Neither preview nor apply touches T3 settings, models, sign-in, profile
 * definitions or native defaults. The worksheet describes rows an operator may
 * later create through T3's native Add provider UI. A row is creatable only
 * when its runtime is qualified and its facade is installed exactly. The
 * ordinary `pi` variant is runtime-qualified: live T3 pilots ran real provider
 * turns through it (see docs/t3-pi-acceptance.md). `claude-bridge` rows stay
 * unqualified: their live pilot has not run and they carry the managed-policy
 * gate.
 */
import { Effect, FileSystem } from "effect"
import { isPlatformError } from "effect/PlatformError"
import { randomUUID } from "node:crypto"
import * as path from "node:path"
import { fromPlatformError } from "../../domain/errors.ts"
import type { Manifest } from "../../domain/manifest.ts"
import { canonicalPath } from "../../domain/plan.ts"
import { digest, inside } from "../../domain/paths.ts"
import { approved, previewId } from "../../workspace/files.ts"
import type { SelfInvocation } from "../../cli/selfInvocation.ts"
import { classifyFacade, FACADE_MODE, facadeContent, facadeDirectory, facadeName, facadePath, type FacadeOwnership, qualifyLauncher } from "./facade.ts"
import { boundPi, canonicalProfile, piRouteEnabled, registeredManifest } from "./registered.ts"
import { T3_VARIANTS, t3Error, type T3Variant } from "./roles.ts"
import { decodeReviewDocument, review, type ReviewDocument, type ReviewRow, T3ReviewError } from "./worksheet.ts"

export type VariantScope = T3Variant | "all"

export interface PrepareOptions {
  readonly variant: VariantScope
  readonly profile?: string
  readonly self: SelfInvocation
  readonly platform?: NodeJS.Platform
}

export type FacadeAction = "create" | "update" | "unchanged" | "collision" | "blocked"

/** claude-bridge: source exists, but no live T3 pilot has run through it. */
export const PILOT_BLOCKER = "live-pilot-unexecuted"
/** claude-bridge: real Bridge sessions are refused (Claude managed policy settings; see bridge.ts). */
export const BRIDGE_BLOCKER = "bridge-managed-policy-gate"

export interface WorksheetRow {
  readonly logicalKey: string
  readonly profile: string
  readonly variant: T3Variant
  readonly displayName: string
  readonly suggestedSlug: string
  readonly driver: "pi"
  readonly binaryPath: string
  readonly launchArgs: ""
  readonly facade: { readonly action: FacadeAction; readonly blockers: ReadonlyArray<string> }
  readonly runtime: { readonly qualified: boolean; readonly blockers: ReadonlyArray<string> }
  readonly t3: { readonly state: "UNAPPLIED"; readonly create: boolean; readonly actualInstanceId: null }
}

interface Planned extends WorksheetRow {
  readonly before: string | null
  readonly after: string | null
}

const label = (variant: T3Variant) => variant === "pi" ? "Pi" : "Pi + Claude Bridge"

const ioError = (e: unknown) => isPlatformError(e) ? fromPlatformError(e) : e

/** Current bytes/ownership at a facade path; never follows a link. */
const inspectFacade = Effect.fnUntraced(function*(file: string, profile: string, variant: T3Variant) {
  const fs = yield* FileSystem.FileSystem
  const entry = yield* fs.lstat(file).pipe(Effect.catch((e) => e.reason._tag === "NotFound" ? Effect.succeed(undefined) : Effect.fail(e)))
  if (!entry) return { ownership: { kind: "absent" } as FacadeOwnership, before: null }
  if (entry.type !== "File") return { ownership: { kind: "foreign" } as FacadeOwnership, before: `<${entry.type}>` }
  const content = yield* fs.readFileString(file)
  return { ownership: classifyFacade(content, Number(entry.mode), profile, variant), before: content }
})

/** Every existing ancestor from the state root to the facade directory must be a real directory. */
const checkDirectory = Effect.fnUntraced(function*(stateRoot: string, dir: string) {
  const fs = yield* FileSystem.FileSystem
  let current = dir
  while (inside(stateRoot, current)) {
    const entry = yield* fs.lstat(current).pipe(Effect.option)
    if (entry._tag === "Some" && entry.value.type !== "Directory") {
      return yield* t3Error("T3_UNSAFE_PATH", "the T3 facade directory and its parents under the state root must be real directories, not links")
    }
    if (current === stateRoot) break
    current = path.dirname(current)
  }
})

export const previewPreparation = Effect.fnUntraced(function*(options: PrepareOptions) {
  const { registration, manifest } = yield* registeredManifest()
  return yield* planPreparation(registration, manifest, options)
})

export const planPreparation = Effect.fnUntraced(function*(registration: string, manifest: Manifest, options: PrepareOptions) {
  const fs = yield* FileSystem.FileSystem
  let profiles = Object.keys(manifest.data.profiles).sort()
  if (options.profile !== undefined) {
    const id = canonicalProfile(manifest, options.profile)
    if (!id) return yield* t3Error("T3_PROFILE_UNKNOWN", "profile or alias is not in the registered manifest")
    profiles = [id]
  }
  const variants = options.variant === "all" ? [...T3_VARIANTS] : [options.variant]
  const stateRoot = yield* canonicalPath(manifest.data.stateRoot)
  const directory = facadeDirectory(stateRoot)
  yield* checkDirectory(stateRoot, directory)
  const launchers = new Map<string, ReturnType<typeof qualifyLauncher>>()

  const rows: Array<Planned> = []
  for (const profile of profiles) {
    const pi = yield* boundPi(manifest, profile)
    const node = pi.node
    const key = node ?? ""
    if (!launchers.has(key)) launchers.set(key, qualifyLauncher(node, options.platform))
    const launcher = launchers.get(key)!
    for (const variant of variants) {
      const file = facadePath(stateRoot, profile, variant)
      const blockers = [
        ...(piRouteEnabled(manifest, profile) ? [] : ["profile-agent-disabled"]),
        ...(pi.ok ? [] : [pi.reason]),
        ...(launcher.ok ? [] : [launcher.reason])
      ]
      const runtime = [...blockers, ...(variant === "claude-bridge" ? [PILOT_BLOCKER, BRIDGE_BLOCKER] : [])]
      // A Bridge facade would launch a variant whose real sessions are refused; it is never prepared.
      const facadeBlockers = [...blockers, ...(variant === "claude-bridge" ? [BRIDGE_BLOCKER] : [])]
      const { ownership, before } = yield* inspectFacade(file, profile, variant)
      const after = facadeBlockers.length === 0 && launcher.ok
        ? facadeContent({ node: launcher.node, self: options.self, profile, variant })
        : null
      const action: FacadeAction = ownership.kind === "foreign" || ownership.kind === "edited"
        ? "collision"
        : after === null
        ? "blocked"
        : ownership.kind === "owned" && ownership.content === after && ownership.mode === FACADE_MODE
        ? "unchanged"
        : ownership.kind === "owned" ? "update" : "create"
      rows.push({
        logicalKey: `${profile}/${variant}`,
        profile,
        variant,
        displayName: `hprof ${profile} (${label(variant)})`,
        suggestedSlug: `hprof-${profile}-${variant}`,
        driver: "pi",
        binaryPath: file,
        launchArgs: "",
        facade: { action, blockers: action === "collision" ? [ownership.kind === "edited" ? "facade-edited" : "path-not-owned", ...facadeBlockers] : facadeBlockers },
        runtime: { qualified: runtime.length === 0, blockers: runtime },
        t3: { state: "UNAPPLIED", create: runtime.length === 0 && action === "unchanged", actualInstanceId: null },
        before,
        after
      })
    }
  }

  // Removal/rename/orphans are review-only: owned facades for profiles no longer registered.
  const names = new Set(Object.keys(manifest.data.profiles).flatMap((p) => T3_VARIANTS.map((v) => facadeName(p, v))))
  const listing = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [] as Array<string>))
  const orphans = listing.filter((name) => !name.startsWith(".") && !names.has(name)).sort()

  const worksheet = rows.map(({ before: _b, after: _a, ...row }) => row)
  const id = previewId({
    kind: "t3-pi-prepare",
    registration,
    manifest: manifest.fingerprint,
    bindings: manifest.bindings?.fingerprint ?? null,
    scope: { variant: options.variant, profiles },
    rows: rows.map((r) => ({ key: r.logicalKey, file: r.binaryPath, action: r.facade.action, blockers: r.facade.blockers, before: r.before === null ? null : digest(r.before), after: r.after === null ? null : digest(r.after) })),
    orphans
  })
  return {
    previewId: id,
    registration,
    stateRoot,
    facadeDirectory: directory,
    scope: { variant: options.variant, profiles },
    counts: {
      profiles: profiles.length,
      logicalRows: rows.length,
      create: rows.filter((r) => r.facade.action === "create").length,
      update: rows.filter((r) => r.facade.action === "update").length,
      unchanged: rows.filter((r) => r.facade.action === "unchanged").length,
      blocked: rows.filter((r) => r.facade.action === "blocked").length,
      collision: rows.filter((r) => r.facade.action === "collision").length,
      t3Creatable: rows.filter((r) => r.t3.create).length
    },
    worksheet,
    orphans,
    t3Settings: "unchanged: rows are created only through T3's native Add provider UI after runtime qualification; actual T3 instance ids are recorded after creation",
    registered: Object.keys(manifest.data.profiles).sort().flatMap((p) => T3_VARIANTS.map((v) => `${p}/${v}`)),
    rows
  }
})

export type Preparation = Effect.Success<ReturnType<typeof planPreparation>>

/** Public JSON shape: no file bytes. */
export const presentPreparation = ({ rows: _rows, registered: _registered, ...preview }: Preparation) => preview

/**
 * Reducer rows from the actual preparation. A row is ready only when its
 * runtime is qualified and its facade is installed exactly.
 */
export const reviewRows = (preparation: Preparation): ReadonlyArray<ReviewRow> =>
  preparation.worksheet.map((row) => ({
    logicalKey: row.logicalKey,
    displayName: row.displayName,
    suggestedSlug: row.suggestedSlug,
    driver: row.driver,
    binaryPath: row.binaryPath,
    launchArgs: row.launchArgs,
    ready: row.runtime.qualified && row.facade.action === "unchanged"
  }))

/** Review an operator-transcribed T3 Settings UI observation against the actual preparation. */
export const reviewPreparation = (preparation: Preparation, document: ReviewDocument) =>
  review({ rows: reviewRows(preparation), registered: preparation.registered, observed: document.observed, acknowledgments: document.acknowledgments })

/**
 * Preview plus a read-only worksheet review of an operator-authored document.
 * Reads only that file; never T3 settings, credentials or any other state.
 */
export const previewReview = Effect.fnUntraced(function*(options: PrepareOptions, file: string) {
  const fs = yield* FileSystem.FileSystem
  const preparation = yield* previewPreparation(options)
  const text = yield* fs.readFileString(file).pipe(Effect.mapError(() => new T3ReviewError({ code: "T3_REVIEW_INVALID", message: "review document could not be read" })))
  const parsed = yield* Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => new T3ReviewError({ code: "T3_REVIEW_INVALID", message: "review document is not JSON" }) })
  const document = yield* Effect.fromResult(decodeReviewDocument(parsed))
  return { ...presentPreparation(preparation), review: yield* Effect.fromResult(reviewPreparation(preparation, document)) }
})

/**
 * Apply a reviewed preview. Refusals happen before the first write; each write
 * re-verifies the path's bytes immediately before an atomic rename.
 */
export const applyPreparation = Effect.fnUntraced(function*(options: PrepareOptions, expected: string | undefined) {
  const preview = yield* previewPreparation(options)
  yield* approved(preview.previewId, expected)
  const blocked = preview.rows.filter((r) => r.facade.action === "blocked")
  if (blocked.length) {
    return yield* t3Error("T3_PREPARE_BLOCKED", `selected variants are not ready: ${blocked.map((r) => `${r.logicalKey} [${r.facade.blockers.join(", ")}]`).join("; ")}`)
  }
  const collisions = preview.rows.filter((r) => r.facade.action === "collision")
  if (collisions.length) {
    return yield* t3Error("T3_FACADE_COLLISION", `refusing to replace paths hprof does not own: ${collisions.map((r) => r.logicalKey).join(", ")}`)
  }
  const fs = yield* FileSystem.FileSystem
  const pending = preview.rows.filter((r) => r.facade.action === "create" || r.facade.action === "update")
  if (pending.length) {
    yield* fs.makeDirectory(preview.facadeDirectory, { recursive: true, mode: 0o755 })
    yield* checkDirectory(preview.stateRoot, preview.facadeDirectory)
    if ((yield* fs.realPath(preview.facadeDirectory)) !== preview.facadeDirectory) {
      return yield* t3Error("T3_UNSAFE_PATH", "the T3 facade directory must have a canonical path")
    }
  }
  const written: Array<string> = []
  for (const row of pending) {
    const current = yield* inspectFacade(row.binaryPath, row.profile, row.variant)
    if (current.before !== row.before) {
      return yield* t3Error("T3_FACADE_STALE", `facade changed since preview after writing ${written.length} of ${pending.length}; preview again`)
    }
    const temporary = path.join(preview.facadeDirectory, `.${facadeName(row.profile, row.variant)}.hprof-${randomUUID()}.next`)
    yield* fs.writeFileString(temporary, row.after!, { flag: "wx", mode: FACADE_MODE })
    yield* fs.chmod(temporary, FACADE_MODE)
    yield* fs.rename(temporary, row.binaryPath)
    written.push(row.logicalKey)
  }
  return {
    previewId: preview.previewId,
    applied: true,
    written,
    unchanged: preview.rows.filter((r) => r.facade.action === "unchanged").map((r) => r.logicalKey),
    worksheet: preview.worksheet,
    t3Settings: preview.t3Settings
  }
}, Effect.mapError(ioError))
