/**
 * Merge rules: forwarded options that overlap an argument hprof sets and need
 * a combined value, because the native parser would otherwise let the later
 * (forwarded) one replace hprof's. Options the native parser accumulates
 * (Pi `--skill`, Claude `--plugin-dir`, ...) need no rule: forwarding them is
 * the merge. Pi `--no-mcp` is applied through `conditionalArgs`.
 */
import { tomlStringLossy } from "../../native/codex/mcp.ts"
import type { MergeUse } from "./check.ts"

export interface MergedArgs {
  /** hprof's own arguments, possibly with a combined value. */
  readonly curated: ReadonlyArray<string>
  /** Forwarded arguments with merged occurrences removed. */
  readonly forwarded: ReadonlyArray<string>
}

const SEPARATOR = "\n\n"

const BASIC_ESCAPES: Readonly<Record<string, string>> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" }

/** Body of a TOML 1.0 basic string (between the quotes), or undefined when it is not one. */
const decodeBasicString = (body: string): string | undefined => {
  let out = ""
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (ch === '"') return undefined
    if (ch !== "\\") {
      out += ch
      continue
    }
    const escape = body[++i]
    if (escape !== undefined && Object.hasOwn(BASIC_ESCAPES, escape)) {
      out += BASIC_ESCAPES[escape]
      continue
    }
    const width = escape === "u" ? 4 : escape === "U" ? 8 : 0
    const hex = body.slice(i + 1, i + 1 + width)
    if (width === 0 || !/^[0-9A-Fa-f]+$/.test(hex) || hex.length !== width) return undefined
    const code = parseInt(hex, 16)
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return undefined
    out += String.fromCodePoint(code)
    i += width
  }
  return out
}

/** A TOML value as Codex reads it: a basic or literal string, else the raw text (Codex keeps unparsable values as strings). */
const tomlText = (raw: string): string => {
  const value = raw.trim()
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2 && !value.startsWith('"""')) {
    const decoded = decodeBasicString(value.slice(1, -1))
    if (decoded !== undefined) return decoded
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2 && !value.startsWith("'''")) return value.slice(1, -1)
  return value
}

const DEVELOPER_INSTRUCTIONS = /^\s*developer_instructions\s*=/

/** What a rule did: hprof's arguments with a combined value, and the forwarded occurrences it absorbed. */
interface RuleResult {
  readonly curated: ReadonlyArray<string>
  readonly consumed: ReadonlyArray<MergeUse>
}
type Rule = (curated: ReadonlyArray<string>, uses: ReadonlyArray<MergeUse>) => RuleResult

const lastValue = (uses: ReadonlyArray<MergeUse>): string => {
  const values = uses[uses.length - 1]!.values
  return values[values.length - 1]!
}

/** Codex `-c developer_instructions=…`: hprof's text (profile prompt, skill references) first, then the caller's, in one override. */
const codexDeveloperInstructions: Rule = (curated, uses) => {
  const at = curated.findIndex((arg, i) => i > 0 && curated[i - 1] === "-c" && DEVELOPER_INSTRUCTIONS.test(arg))
  if (at === -1) return { curated, consumed: [] }
  // Codex applies overrides last-wins, so the caller's last value is the one that would have applied.
  const last = lastValue(uses)
  const combined = `${tomlText(curated[at]!.slice(curated[at]!.indexOf("=") + 1))}${SEPARATOR}${tomlText(last.slice(last.indexOf("=") + 1))}`
  const next = [...curated]
  // Never JSON.stringify: its \udXXX escapes for lone surrogates are invalid TOML.
  next[at] = `developer_instructions=${tomlStringLossy(combined)}`
  return { curated: next, consumed: uses }
}

/** Claude `--append-system-prompt` (v1 plans set one): single-valued, so one argument carries hprof's text then the caller's. */
const claudeAppendSystemPrompt: Rule = (curated, uses) => {
  const strings = uses.filter((u) => u.option === "--append-system-prompt")
  const at = curated.indexOf("--append-system-prompt")
  if (at === -1 || curated[at + 1] === undefined || strings.length === 0) return { curated, consumed: [] }
  const next = [...curated]
  next[at + 1] = `${curated[at + 1]}${SEPARATOR}${lastValue(strings)}`
  return { curated: next, consumed: strings }
}

const RULES: Readonly<Record<string, Rule>> = {
  "codex-developer-instructions": codexDeveloperInstructions,
  "claude-append-system-prompt": claudeAppendSystemPrompt
}

/** Apply every merge rule the forwarded arguments use. Rules with no argv effect (e.g. pi-no-mcp) are no-ops here. */
export const applyMerges = (curated: ReadonlyArray<string>, forwarded: ReadonlyArray<string>, merges: ReadonlyArray<MergeUse>): MergedArgs => {
  let result: ReadonlyArray<string> = curated
  const consumed: Array<MergeUse> = []
  for (const [id, rule] of Object.entries(RULES)) {
    const uses = merges.filter((m) => m.rule === id)
    if (uses.length === 0) continue
    const r = rule(result, uses)
    result = r.curated
    consumed.push(...r.consumed)
  }
  const drop = new Set(consumed.flatMap((u) => Array.from({ length: u.span }, (_, k) => u.index + k)))
  return { curated: result, forwarded: forwarded.filter((_, i) => !drop.has(i)) }
}
