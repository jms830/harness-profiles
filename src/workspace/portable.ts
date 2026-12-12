/** Validate portable intent without binding it to this machine. Temporary local
 * placeholders satisfy only the path slots; every grant/settings/MCP rule still runs. */
import { Effect } from "effect"
import * as path from "node:path"
import { manifestOrigins, PROMPT_SLOTS } from "../domain/bindings.ts"
import { validateManifestData } from "../domain/manifest.ts"
import { fail } from "./files.ts"

export const validatePortable = (input: unknown, requireNoLocalPaths = false) => Effect.gen(function*() {
  if (!input || typeof input !== "object" || Array.isArray(input)) return yield* fail("CONFIG_INVALID", "portable configuration must be an object")
  if (requireNoLocalPaths) {
    const local = Object.keys(manifestOrigins(input))
    if (local.length) return yield* fail("CONFIG_NOT_PORTABLE", `move machine-local slots to bindings before setup or checkpoint: ${local.join(", ")}`)
  }
  const data: any = structuredClone(input)
  const placeholder = path.resolve(path.sep, "hprof-portable-validation")
  data.stateRoot ??= path.join(placeholder, "state")
  for (const [key, item] of Object.entries(data.sources ?? {})) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return yield* fail("CONFIG_INVALID", "source must be an object")
    ;(item as any).root ??= path.join(placeholder, "sources", key)
    if (Object.values(data.profiles ?? {}).some((p: any) => p?.authoring?.source === key)) (item as any).draftRoot ??= path.join(placeholder, "drafts", key)
  }
  for (const item of Object.values(data.profiles ?? {})) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return yield* fail("CONFIG_INVALID", "profile must be an object")
    ;(item as any).cwd ??= "."
    // Prompt files bound elsewhere (null placeholders) validate against a placeholder path.
    for (const slot of PROMPT_SLOTS) {
      const parent = slot.slice(0, -1).reduce<any>((node, key) => (node && typeof node === "object" ? node[key] : undefined), (item as any).prompt)
      if (parent && typeof parent === "object" && parent.file === null) parent.file = path.join(placeholder, "prompt.md")
    }
  }
  for (const item of Object.values(data.targets ?? {})) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return yield* fail("CONFIG_INVALID", "target must be an object")
    ;(item as any).executable ??= "hprof-portable-placeholder"
  }
  return yield* Effect.fromResult(validateManifestData(data))
})
