/**
 * Stderr warnings for invalid skill bundles the shared inventory skipped. One
 * line per bundle, in the CLI's diagnostic forms: `hprof: warning[CODE]: …`
 * (human) or one JSON object per line (`--json`). Never written to stdout,
 * which belongs to command results or the native child.
 */
import { Console, Effect } from "effect"
import type { SkippedBundle } from "../domain/skills.ts"

export const SKIPPED_CODE = "SKILL_BUNDLE_SKIPPED"

/** Pure: the value-safe warning message for one skipped bundle. */
export const skippedMessage = (bundle: SkippedBundle): string =>
  `skipped invalid skill bundle ${bundle.path} (source ${bundle.source}): ${bundle.code}: ${bundle.message}`

/** Pure: one deterministic stderr record. */
export const renderSkipped = (bundle: SkippedBundle, format: "human" | "json"): string =>
  format === "json"
    ? JSON.stringify({ warning: { code: SKIPPED_CODE, message: skippedMessage(bundle) } })
    : `hprof: warning[${SKIPPED_CODE}]: ${skippedMessage(bundle)}`

/** Warn once per skipped bundle on stderr. */
export const warnSkipped = (skipped: ReadonlyArray<SkippedBundle> | undefined, format: "human" | "json" = "human") =>
  Effect.forEach(skipped ?? [], (bundle) => Console.error(renderSkipped(bundle, format)), { discard: true })
