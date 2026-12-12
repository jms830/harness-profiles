/** Pure path and naming rules shared by manifest validation and selection. */
import { createHash } from "node:crypto"
import * as path from "node:path"

export const IDENTIFIER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const isIdentifier = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 64 && IDENTIFIER.test(value)

/** Nonempty after trimming and free of C0 control characters. */
export const isSingleLineText = (value: string): boolean => value.trim() !== "" && !/[\x00-\x1f]/.test(value)

/** Profile prompt text cap, in Unicode code points. */
export const PROMPT_MAX_CHARACTERS = 60_000

/**
 * Value-safe rule a profile prompt text breaks, or null when it is usable: nonempty after
 * trimming, at most {@link PROMPT_MAX_CHARACTERS} code points, LF and tab as the only C0
 * characters (CR is refused: use LF line endings) and well-formed Unicode (no lone surrogates).
 */
export const promptTextIssue = (value: string): string | null =>
  value.trim() === "" ? "expected nonempty text"
    : /\r/.test(value) ? "carriage returns are not allowed (use LF line endings)"
    : /[\x00-\x08\x0b-\x1f]/.test(value) ? "control characters other than newline and tab are not allowed"
    : /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value) ? "expected well-formed Unicode text"
    : Array.from(value).length > PROMPT_MAX_CHARACTERS ? `longer than ${PROMPT_MAX_CHARACTERS} characters`
    : null

/** Absolute host path with no `..` segment (either separator). */
export const isAbsoluteWithoutTraversal = (value: string): boolean =>
  path.isAbsolute(value) && !value.split(/[\\/]/).includes("..")

/** Relative `a/b` path: no empty, `.` or `..` segment and no backslash. */
export const isSafeBindingPath = (value: string): boolean =>
  !path.isAbsolute(value) && !value.includes("\\") && !value.split("/").some((part) => !part || part === "." || part === "..")

/** As {@link isSafeBindingPath}, also rejecting segments split on backslashes. */
export const isSafeResourcePath = (value: string): boolean =>
  !path.isAbsolute(value) && !value.includes("\\") && !value.split(/[\\/]/).some((part) => part === "" || part === "." || part === "..")

export const inside = (root: string, child: string): boolean => {
  const relative = path.relative(root, child)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

/** sha256 hex of a string, or of the JSON text of any other value. */
export const digest = (value: unknown): string =>
  createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value)).digest("hex")

/** UTF-8 text exactly as Node's readFileSync(..., "utf8") yields it: BOM kept, invalid bytes replaced. */
export const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
