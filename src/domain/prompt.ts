/**
 * Profile system prompt resolution (manifest v2 `profiles.<id>.prompt`).
 *
 * Plan time only: the selected value is read here, so its text enters plan data
 * (generation files or launch arguments) and the plan id; launch never reads it.
 * The text is delivered append-only by each harness module. Human output reports
 * only the description below, never the text.
 */
import { Effect, FileSystem } from "effect"
import { PlanError } from "./errors.ts"
import type { AgentId, PromptSpec } from "./manifest.ts"
import { digest, inside, promptTextIssue } from "./paths.ts"

/** Upper bound for one argv string carrying prompt text (Linux MAX_ARG_STRLEN is 131072 bytes). */
export const PROMPT_ARGUMENT_MAX_BYTES = 100_000

/** Value-safe facts about the selected prompt (no text). */
export interface PromptDescription {
  /** Manifest value used: the shared `prompt` or a harness value (`prompt.<harness>`). */
  readonly origin: "shared" | "pi" | "claude" | "codex" | "omp"
  readonly source: "inline" | "file"
  readonly path: string | null
  /** Unicode code points. */
  readonly characters: number
  readonly sha256: string
}

export interface ResolvedPrompt {
  readonly text: string
  readonly description: PromptDescription
}

const invalid = (message: string) => new PlanError({ code: "PLAN_PROMPT_INVALID", message })

/** The manifest value that applies to `agent`: its harness value, else the shared one. */
export const selectPrompt = (spec: PromptSpec | undefined, agent: AgentId) => {
  if (spec === undefined) return undefined
  if ((agent === "pi" || agent === "claude" || agent === "codex" || agent === "omp") && spec[agent] !== undefined) {
    return { leaf: spec[agent]!, origin: agent, label: `prompt.${agent}` } as const
  }
  return spec.text !== undefined || spec.file !== undefined ? { leaf: spec, origin: "shared", label: "prompt" } as const : undefined
}

/**
 * Read and validate the prompt for one profile on one harness, or undefined when none
 * applies. A file must be a regular UTF-8 file outside the (canonical) state root; a
 * leading BOM is dropped. Messages name the manifest location and path, never content.
 */
export const resolvePrompt = Effect.fnUntraced(function*(spec: PromptSpec | undefined, agent: AgentId, stateRoot: string) {
  const selected = selectPrompt(spec, agent)
  if (selected === undefined) return undefined
  const { leaf, origin, label } = selected
  let text: string
  let file: string | null = null
  if (leaf.file !== undefined) {
    const fs = yield* FileSystem.FileSystem
    file = leaf.file
    const unreadable = (reason: string) => new PlanError({ code: "PLAN_PROMPT_UNREADABLE", message: `${label}.file unreadable: ${reason} (${file})` })
    const real = yield* fs.realPath(file).pipe(Effect.mapError((error) => unreadable(error.reason._tag)))
    if (inside(stateRoot, real)) return yield* invalid(`${label}.file must be outside the state root (${file})`)
    const info = yield* fs.stat(real).pipe(Effect.mapError((error) => unreadable(error.reason._tag)))
    if (info.type !== "File") return yield* unreadable("not a regular file")
    const bytes = yield* fs.readFile(real).pipe(Effect.mapError((error) => unreadable(error.reason._tag)))
    const decoded = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes),
      catch: () => invalid(`${label}.file: expected UTF-8 text (${file})`)
    })
    text = decoded
  } else {
    text = leaf.text!
  }
  const issue = promptTextIssue(text)
  if (issue !== null) return yield* invalid(`${label}${file === null ? ".text" : ".file"}: ${issue}${file === null ? "" : ` (${file})`}`)
  return {
    text,
    description: { origin, source: file === null ? "inline" : "file", path: file, characters: Array.from(text).length, sha256: digest(text) }
  } satisfies ResolvedPrompt
})
