/**
 * Read-only Hermes desired-config render and semantic diff (Phase 13, E20; A3, A8–A10).
 *
 * Qualified against Hermes Agent v1.0.4 source (tag v1.0.4, commit 3158e0779add, read-only):
 * - A profile is a HERMES_HOME directory (`~/.hermes` = default, `~/.hermes/profiles/<name>`);
 *   `config.yaml` and the local `skills/` live directly in it (hermes_constants.py:249-256,
 *   1607-1614; hermes_cli/profiles.py:443).
 * - `skills.external_dirs` is a string or list; each entry expands `~` and `${VAR}`, resolves
 *   relative to HERMES_HOME, must be an existing directory, and an entry equal to the local skills
 *   dir is skipped (agent/skill_utils.py:292-328). A single skill folder works as an entry: the walk
 *   yields its root SKILL.md (agent/skill_utils.py:873-903).
 * - Cross-directory precedence, lowest tier wins: trusted project > local `skills/` >
 *   `skills.create_dir` > `skills.external_dirs` (agent/skill_utils.py:363-385). Inside one tier,
 *   two different skills sharing a name are ambiguous and neither is listed by that name, not
 *   first-wins (agent/skill_utils.py:413-424, 434-469). The project tier exists only for a cwd
 *   inside a git root listed in `skills.trusted_project_dirs` (agent/skill_utils.py:472-561);
 *   cwd is a session fact, so it is not predicted. `skills.create_dir` is where agent-written
 *   skills go; it need not exist, a value equal to the local skills dir counts as unset
 *   (agent/skill_utils.py:331-348) and the tier is scanned only when it is a directory.
 * - `skills.disabled` and `skills.platform_disabled.<platform>` hide by name; the platform list
 *   applies only to the running platform (HERMES_PLATFORM / session platform), and `hermes-agent`
 *   remains listed even when the disable settings prevent opening it with skill_view
 *   (agent/skill_utils.py:238-255, tools/skills_tool.py:392-461, 849-862).
 *   `.hub`/`.archive` and other metadata dirs are excluded (agent/skill_utils.py:28-36).
 * - Curator scans the profile's local skills and does not scan external mounts
 *   (tools/skill_usage.py:219-241, 294-301).
 *
 * Hermes always lists its profile-local skills too, so strict grants cannot be honoured. `hermes`
 * itself is never executed: even `--version` runs a synchronous update check that shells out to git,
 * may hit the network and writes a cache under HERMES_HOME/source-checks
 * (hermes_cli/_startup_fast.py:231-287, hermes_cli/source_check.py:623-700). `.env`, persona and
 * memory files are never read.
 */
import { Effect, FileSystem, Result } from "effect"
import * as os from "node:os"
import * as path from "node:path"
import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument, Scalar, stringify as stringifyYaml, visit, type ScalarTag, type YAMLMap, type YAMLSeq } from "yaml"
import { inside } from "../../domain/paths.ts"
import {
  type GrantedSkill,
  type HostContext,
  independence,
  LIVE_RELOAD_NOTE,
  type RenderError,
  renderError,
  type RenderMode,
  type RuntimeFacts,
  safeKey
} from "./render-common.ts"

export const HERMES_QUALIFIED_VERSION = "1.0.4"
const HERMES_QUALIFIED_COMMIT = "3158e0779add50282a6fa69e16e4eb2a26a9a623"
class HermesFloat {
  constructor(readonly value: number) {}
}
const YAML_NAN = new HermesFloat(NaN)
class HermesTimestamp {
  constructor(readonly text: string) {}

  get key(): string {
    const zoned = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})(?:\.(\d{6}))?([+-]\d{2}:\d{2})$/.exec(this.text)
    if (!zoned) return this.text
    const [, time, fraction, zone] = zoned
    return `${Date.parse(time!.replace(" ", "T") + zone)}:${fraction ?? "000000"}`
  }
}

const YAML_FLOAT_TAG = "tag:yaml.org,2002:float"
const YAML_INT_TAG = "tag:yaml.org,2002:int"
const YAML_TIMESTAMP_TAG = "tag:yaml.org,2002:timestamp"
const REJECTED_NUMERIC_TAG = Symbol("rejected Hermes numeric tag")

const asciiDecimalDigits = (source: string): string => source.replace(/[\p{Decimal_Number}]/gu, (digit) => {
  if (digit >= "0" && digit <= "9") return digit
  const code = digit.codePointAt(0)!
  let first = code
  // Unicode decimal digit sets are consecutive groups of ten.
  while (/\p{Decimal_Number}/u.test(String.fromCodePoint(first - 1))) first--
  return String((code - first) % 10)
})

const decimalInteger = (source: string): bigint => {
  const value = asciiDecimalDigits(source.trim())
  if (!/^[+-]?\d+$/.test(value)) throw new Error("invalid Hermes integer")
  return BigInt(value)
}

const radixInteger = (source: string, prefix: string): bigint => {
  const value = asciiDecimalDigits(source.trim())
  const digits = value.replace(/^[+-]/, "")
  const prefixed = digits.slice(0, 2).toLowerCase() === prefix ? digits : prefix + digits
  const magnitude = BigInt(prefixed)
  return value.startsWith("-") ? -magnitude : magnitude
}

/** Numeric constructors for the YAML 1.1/1.2 modes of Hermes's pinned ruamel loader. */
const hermesInteger = (source: string, yaml11: boolean): bigint => {
  const cleaned = source.replaceAll("_", "")
  const negative = cleaned.startsWith("-")
  const value = cleaned.replace(/^[+-]/, "")
  let magnitude: bigint
  if (/^0[box]/.test(value)) {
    magnitude = radixInteger(value.slice(2), value.slice(0, 2))
  } else if (yaml11 && value.startsWith("0")) {
    // A leading zero selects octal before the sexagesimal branch.
    magnitude = radixInteger(value, "0o")
  } else if (yaml11 && value.includes(":")) {
    magnitude = value.split(":").reduce((total, part) => total * 60n + decimalInteger(part), 0n)
  } else {
    magnitude = decimalInteger(value)
  }
  return negative ? -magnitude : magnitude
}

const decimalFloat = (source: string): number => {
  const value = asciiDecimalDigits(source.trim())
  if (/^[-+]?nan$/.test(value)) return NaN
  if (/^[-+]?inf(?:inity)?$/.test(value)) return value.startsWith("-") ? -Infinity : Infinity
  if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/.test(value)) throw new Error("invalid Hermes float")
  return Number(value)
}

const hermesFloat = (source: string, yaml11: boolean): HermesFloat => {
  const cleaned = source.replaceAll("_", "").toLowerCase()
  const sign = cleaned.startsWith("-") ? -1 : 1
  const value = cleaned.replace(/^[+-]/, "")
  if (value === ".nan") return YAML_NAN
  if (value === ".inf") return new HermesFloat(sign * Infinity)
  if (yaml11 && value.includes(":")) {
    let total = 0
    let scale = 1
    for (const part of value.split(":").reverse()) {
      total += decimalFloat(part) * scale
      scale *= 60
    }
    return new HermesFloat(sign * total)
  }
  return new HermesFloat(sign * decimalFloat(value))
}

const numericTag = (tag: ScalarTag): ScalarTag => ({
  ...tag,
  resolve(source, onError, options) {
    try {
      return tag.resolve(source, onError, options)
    } catch {
      // A constructor can reject on only one of Hermes's loader backends.
      return REJECTED_NUMERIC_TAG
    }
  }
})

const yamlKeyValue = (value: unknown): unknown => {
  if (typeof value === "string") return `text:${value}`
  if (value instanceof HermesTimestamp) return `timestamp:${value.key}`
  if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString("base64")}`
  if (typeof value === "boolean") return value ? 1n : 0n
  if (value instanceof HermesFloat && !Number.isNaN(value.value)) return Number.isInteger(value.value) ? BigInt(value.value) : value.value
  return value
}

const HERMES_YAML_OPTIONS: NonNullable<Parameters<typeof parseDocument>[1]> = {
  version: "1.1", logLevel: "silent", merge: true, uniqueKeys: false,
  customTags: (tags) => {
    const yaml11 = tags.some((tag) => typeof tag !== "string" && tag.tag === YAML_INT_TAG && tag.format === "TIME")
    const integer = numericTag({
      tag: YAML_INT_TAG, default: true,
      identify: (value) => typeof value === "bigint",
      test: yaml11
        ? /^(?=[-+\d])[-+]?(?:0b[01_]+|0x[\da-fA-F_]+|[0-7_]+|[1-9][\d_]*(?::[0-5]?\d)*)$/
        : /^(?=[-+\d])[-+]?(?:0b[01_]+|0x[\da-fA-F_]+|0o[0-7_]+|[\d_]+)$/,
      resolve: (source) => hermesInteger(source, yaml11),
      stringify: (node) => String(node.value)
    })
    const float = numericTag({
      tag: YAML_FLOAT_TAG, default: true,
      identify: (value) => value instanceof HermesFloat,
      test: yaml11
        ? /^(?:[-+]?\d[\d_]*\.[\d_]*(?:[eE][-+]?\d+)?|[-+]?\d[\d_]*[eE][-+]?\d+|\.[\d_]+(?:[eE][-+]\d+)?|[-+]?\d[\d_]*(?::[0-5]?\d)+\.[\d_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/
        : /^(?:[-+]?\d[\d_]*\.[\d_]*(?:[eE][-+]?\d+)?|[-+]?\d[\d_]*[eE][-+]?\d+|[-+]?\.[\d_]+(?:[eE][-+]\d+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
      resolve: (source) => hermesFloat(source, yaml11),
      stringify: (node) => hermesScalarText(node.value) ?? node.source ?? ""
    })
    // Explicit tags use the constructors even when the scalar wouldn't
    // select the tag implicitly (for example, !!float " 1 ").
    const boolean: ScalarTag = {
      tag: "tag:yaml.org,2002:bool", default: false,
      resolve: (source) => {
        if (/^(?:y|yes|on|true)$/i.test(source)) return true
        if (/^(?:n|no|off|false)$/i.test(source)) return false
        throw new Error("invalid Hermes boolean")
      }
    }
    const timestamp: ScalarTag = {
      tag: YAML_TIMESTAMP_TAG, default: true,
      identify: (value) => value instanceof HermesTimestamp,
      test: /^(?:\d{4}-\d{2}-\d{2}|\d{4}-\d{1,2}-\d{1,2}(?:[Tt]|[ \t]+)\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[+-]\d{1,2}(?::\d{2})?))?)$/,
      // The native constructor accepts one terminal LF, including block scalars.
      resolve: (source) => new HermesTimestamp(hermesTimestampText(source.replace(/\n$/, ""))),
      stringify: (node) => hermesScalarText(node.value) ?? node.source ?? ""
    }
    return [
      ...tags.filter((tag) => typeof tag === "string" || ![YAML_INT_TAG, YAML_FLOAT_TAG, YAML_TIMESTAMP_TAG].includes(tag.tag)),
      integer, float, { ...integer, default: false }, { ...float, default: false }, boolean, timestamp, { ...timestamp, default: false }
    ]
  }
}

const EXCLUDED_DIRS = new Set([".git", ".github", ".hub", ".archive", ".curator_backups", ".locks", ".hermes-dist", ".venv", "venv", "node_modules", "site-packages", "__pycache__", ".tox", ".nox", ".pytest_cache", ".mypy_cache", ".ruff_cache"])
const SUPPORT_DIRS = new Set(["references", "templates", "assets", "scripts"])
const WALK_LIMIT = 5000
const ESSENTIAL_SKILL = "hermes-agent"
const CATALOG_HEADER_LIMIT = 4000
const CATALOG_NAME_LIMIT = 64
const CATALOG_DESCRIPTION_LIMIT = 1024
const pathSeparators = process.platform === "win32" ? /[\\/]+/ : /\/+/
const hasExcludedComponent = (directory: string) => directory.split(pathSeparators).some((name) => EXCLUDED_DIRS.has(name))

// ---------------------------------------------------------------------------------------------
// Facts (read-only inspection)
// ---------------------------------------------------------------------------------------------

export type ExternalDirKind = "single-skill" | "store" | "empty" | "missing" | "unresolved" | "env-reference" | "local-skills-dir" | "not-a-string"

// null means the entry cannot mount, while undefined means it could not be inspected.
type LoaderMount = string | null | undefined
type LoaderMounts = readonly [legacy: LoaderMount, pure: LoaderMount]

export interface ExternalDirFact {
  readonly raw: string
  readonly resolved: string | null
  readonly kind: ExternalDirKind
  readonly incomplete?: boolean
  readonly possiblePaths?: ReadonlyArray<string>
  readonly loaderMounts?: LoaderMounts
  /** Skill names found (single-skill: one; store: all found, bounded). */
  readonly names: ReadonlyArray<string>
}

interface DiscoveredSkill {
  readonly name: string
  readonly path: string
  readonly aliases: ReadonlyArray<string>
}

export interface CreateDirFact {
  readonly raw: string
  /** Real path when the entry is a directory Hermes would scan. */
  readonly resolved: string | null
  readonly status: "scanned" | "missing" | "unresolved"
  readonly skills: ReadonlyArray<DiscoveredSkill>
  readonly incomplete?: boolean
}

export interface HermesTargetFacts {
  readonly target: string
  readonly configPresent: boolean
  readonly configMayRecover: boolean
  readonly externalDirs: ReadonlyArray<ExternalDirFact>
  readonly agreedMountExposure: ReadonlyArray<ExternalDirFact>
  readonly disabled: ReadonlyArray<string>
  readonly unresolvedDisabled: ReadonlyArray<string>
  readonly platformDisabled: Readonly<Record<string, ReadonlyArray<string>>>
  readonly unresolvedPlatformDisabled: Readonly<Record<string, ReadonlyArray<string>>>
  /** Other `skills.*` keys: booleans/numbers shown, anything else omitted. */
  readonly otherSkillKeys: ReadonlyArray<{ readonly key: string; readonly value: boolean | number | "<omitted>" }>
  /** Top-level config keys besides `skills`: names only, values never read into the output. */
  readonly otherTopLevelKeys: ReadonlyArray<string>
  readonly localSkills: ReadonlyArray<DiscoveredSkill>
  readonly localSkillsDir: string
  readonly localScanIncomplete: boolean
  /** `skills.create_dir` tier (between local and external); null when unset or equal to the local skills dir. */
  readonly createDir: CreateDirFact | null
  /** Presence only; contents are never opened. */
  readonly sensitiveFiles: ReadonlyArray<string>
}

class HermesLoaderDependent {
  constructor(readonly source: string, readonly values: readonly [legacy: unknown, pure: unknown]) {}
}

const isMergeKey = (node: unknown): boolean =>
  isScalar(node) && node.source === "<<" && typeof node.value === "symbol"

const yamlConstructorFailure = (document: ReturnType<typeof parseDocument>): "duplicate" | "rejected" | null => {
  const pending: Array<YAMLMap | YAMLSeq> = []
  const seen = new Set<YAMLMap | YAMLSeq>()
  const resolve = (node: unknown): unknown => isAlias(node) ? node.resolve(document) : node
  let rejected = false
  const construct = (node: unknown): unknown => {
    const value = resolve(node)
    if (isScalar(value)) {
      if (value.value === REJECTED_NUMERIC_TAG) rejected = true
      return value
    }
    // SafeLoader constructs ordinary nested collections after their parent.
    if ((isMap(value) || isSeq(value)) && !seen.has(value)) {
      seen.add(value)
      pending.push(value)
    }
  }
  const flatten = (map: YAMLMap, ancestors = new Set<YAMLMap>()): { merged: YAMLMap["items"]; own: YAMLMap["items"]; duplicate: boolean } => {
    if (ancestors.has(map)) throw new Error("recursive Hermes YAML merge")
    ancestors.add(map)
    const merged: YAMLMap["items"] = []
    const own: YAMLMap["items"] = []
    for (const pair of map.items) {
      if (!isMergeKey(pair.key)) {
        own.push(pair)
        continue
      }
      if (merged.length > 0) return { merged, own, duplicate: true }
      const source = resolve(pair.value)
      const maps = isSeq(source) ? [...source.items].reverse().map(resolve) : [source]
      for (const child of maps) {
        if (!isMap(child)) throw new Error("invalid Hermes YAML merge")
        const result = flatten(child, ancestors)
        if (result.duplicate) return { merged, own, duplicate: true }
        merged.push(...result.merged, ...result.own)
      }
    }
    ancestors.delete(map)
    return { merged, own, duplicate: false }
  }

  construct(document.contents)
  if (rejected) return "rejected"
  for (const collection of pending) {
    if (isSeq(collection)) {
      for (const item of collection.items) {
        construct(item)
        if (rejected) return "rejected"
      }
      continue
    }
    const { merged, own, duplicate } = flatten(collection)
    if (duplicate) return "duplicate"
    const keys = new Set<unknown>()
    const tuples: unknown[][] = []
    for (const pair of [...merged, ...own]) {
      const key = resolve(pair.key)
      if (isMap(key)) return "rejected"
      const items = isSeq(key) ? key.items.map(construct) : null
      if (!items) construct(key)
      construct(pair.value)
      // ruamel converts a sequence key to a tuple, but its members must be hashable.
      if (rejected || items?.some((item) => !isScalar(item))) return "rejected"
      // ruamel allows key replacement in maps with a nonempty merge.
      if (merged.length > 0) continue
      if (items) {
        const values = items.map((item) => isScalar(item) ? yamlKeyValue(item.value) : undefined)
        if (tuples.some((tuple) => tuple.length === values.length && tuple.every((item, index) => item === values[index]))) {
          return "duplicate"
        }
        tuples.push(values)
        continue
      }
      if (!isScalar(key)) continue
      const value = yamlKeyValue(key.value)
      if (keys.has(value)) return "duplicate"
      keys.add(value)
    }
  }
  return null
}

const yamlLoaderFacts = (document: ReturnType<typeof parseDocument>) => {
  const scalars = new Map<number, unknown>()
  visit(document, {
    Scalar(_, node) {
      if (node.range) scalars.set(node.range[0], node.value)
    }
  })
  const tagWarning = document.warnings.some((warning) => warning.code === "TAG_RESOLVE_FAILED")
  if (tagWarning || document.errors.length > 0) return { scalars, valid: false, duplicateOnly: false }
  const failure = yamlConstructorFailure(document)
  return { scalars, valid: failure === null, duplicateOnly: failure === "duplicate" }
}

const plainFlowScalars = (document: ReturnType<typeof parseDocument>, text: string) => {
  let rejects = false
  const rewrites: Array<{ start: number; end: number; quoted: string }> = []
  visit(document, {
    Scalar(_, node, ancestors) {
      if (node.type !== "PLAIN" || !node.range ||
          !ancestors.some((parent) => (isMap(parent) || isSeq(parent)) && parent.flow)) return
      const [start, end] = node.range
      const suffix = text.slice(end)
      // The pinned C scanner rejects a nonblank after a colon in flow plain scalars.
      if (/:[^ \t\r\n\u0085\u2028\u2029]/u.test(node.source ?? "") ||
          /^[ \t]*:[^ \t\r\n\u0085\u2028\u2029]/u.test(suffix)) {
        rejects = true
      }
      const pair = ancestors.at(-1)
      // ruamel keeps a terminal colon before a flow delimiter in the plain
      // scalar. Quote just that token before reparsing to preserve its text.
      const terminal = /^ *:(?=[,\]}])/.exec(suffix)?.[0]
      if (isPair(pair) && pair.key === node && terminal &&
          isScalar(pair.value) && pair.value.source === "") {
        rewrites.push({ start, end: end + terminal.length, quoted: JSON.stringify((node.source ?? "") + terminal) })
      }
    }
  })
  let pureText = text
  for (const { start, end, quoted } of rewrites.reverse()) pureText = pureText.slice(0, start) + quoted + pureText.slice(end)
  return { rejects, pureText }
}

const parseHermesYaml = (text: string, compareLoaders = false): { value: unknown; configMayRecover: boolean } => {
  const initial = parseDocument(text, HERMES_YAML_OPTIONS)
  const { rejects, pureText } = plainFlowScalars(initial, text)
  const pure = pureText === text ? initial : parseDocument(pureText, HERMES_YAML_OPTIONS)
  const pureFacts = yamlLoaderFacts(pure)
  if (!compareLoaders || pure.directives?.yaml.version !== "1.2" || rejects) {
    if (!pureFacts.valid) throw new Error("invalid Hermes YAML")
    return { value: pure.toJS(), configMayRecover: false }
  }

  // The pure loader honors the directive. The C loader uses YAML 1.1
  // constructors, including when deciding whether two map keys match.
  const legacy = parseDocument(text, { ...HERMES_YAML_OPTIONS, schema: "yaml-1.1" })
  const legacyFacts = yamlLoaderFacts(legacy)
  if (!pureFacts.valid && !legacyFacts.valid) throw new Error("invalid Hermes YAML")
  // A native duplicate-key exception takes the C-to-pure YAML error fallback.
  if (legacyFacts.duplicateOnly) return { value: pure.toJS(), configMayRecover: false }
  const selected = pureFacts.valid ? pure : legacy
  // Validate aliases against the original document before replacing scalar uses.
  const onDisk = selected.toJS()
  let changed = false
  const loaderDependent = (node: Scalar): HermesLoaderDependent | undefined => {
    if (!node.range || node.source === undefined) return
    const [offset] = node.range
    if (!pureFacts.scalars.has(offset) || !legacyFacts.scalars.has(offset)) return
    const value = pureFacts.scalars.get(offset)
    const alternate = legacyFacts.scalars.get(offset)
    if (!Object.is(alternate, value) && (typeof alternate !== typeof value || hermesScalarText(alternate) !== hermesScalarText(value))) {
      return new HermesLoaderDependent(node.source, [alternate, value])
    }
  }
  const inMappingKey = (node: unknown, ancestors: ReadonlyArray<unknown>): boolean =>
    ancestors.some((parent, index) => isPair(parent) && parent.key === (ancestors[index + 1] ?? node))
  visit(selected, {
    Scalar(_, node, ancestors) {
      if (inMappingKey(node, ancestors)) return
      const dependent = loaderDependent(node)
      if (dependent) {
        node.value = dependent
        changed = true
      }
    },
    Alias(_, node, ancestors) {
      if (inMappingKey(node, ancestors)) return
      const anchor = node.resolve(selected)
      if (!isScalar(anchor) || anchor.value instanceof HermesLoaderDependent) return
      const dependent = loaderDependent(anchor)
      if (!dependent) return
      changed = true
      return new Scalar(dependent)
    }
  })
  return { value: changed ? selected.toJS() : onDisk, configMayRecover: !pureFacts.valid || !legacyFacts.valid }
}

const FOLDER_ALIASES_ONLY = Symbol("folder aliases only")
type CatalogName = string | typeof FOLDER_ALIASES_ONLY | null

/** Hermes defaults an absent name to the folder and skips invalid catalog names. */
const nativeName = (text: string, folder: string): CatalogName => {
  if (!text.startsWith("---")) return folder
  const rest = text.slice(3)
  const closing = /\n---[\p{White_Space}\x1c-\x1f]*\n/u.exec(rest)
  if (!closing) return folder
  const yaml = rest.slice(0, closing.index)
  try {
    const { value: front } = parseHermesYaml(yaml)
    if (front === null || typeof front !== "object" || Array.isArray(front)) return folder
    const fields = front as Record<string, unknown>
    const description = fields.description instanceof HermesFloat ? fields.description.value : fields.description
    if (Object.hasOwn(fields, "description") && typeof description !== "string") {
      // The catalog uses the first non-heading body line for an empty
      // description. Otherwise the native truncator needs a length and,
      // for long values, a string it can truncate and append to.
      const length = Array.isArray(description) ? description.length
        : description && typeof description === "object" && Object.getPrototypeOf(description) === Object.prototype
        ? Object.keys(description).length : undefined
      const empty = description === null || description === false || description === 0 || description === 0n || length === 0
      const hasFallback = empty && rest.slice(closing.index + closing[0].length).split("\n")
        .some((line) => line.trim() !== "" && !line.trimStart().startsWith("#"))
      if (!hasFallback && (length === undefined || length > CATALOG_DESCRIPTION_LIMIT)) return null
    }
    if (!Object.hasOwn(fields, "name")) return folder
    const name = fields.name
    // Python can slice a list-valued name, so the catalog still considers
    // its folder and relative path aliases.
    return typeof name === "string" ? name : Array.isArray(name) ? FOLDER_ALIASES_ONLY : null
  } catch {
    // Hermes uses the final key:value occurrence if its YAML parser fails.
    let name = folder
    for (const line of yaml.trim().split("\n")) {
      const colon = line.indexOf(":")
      if (colon >= 0 && line.slice(0, colon).trim() === "name") name = line.slice(colon + 1).trim()
    }
    return name
  }
}

const exists = (fs: FileSystem.FileSystem, p: string) => fs.exists(p).pipe(Effect.orElseSucceed(() => false))
const isDir = (fs: FileSystem.FileSystem, p: string) =>
  fs.stat(p).pipe(Effect.map((s) => s.type === "Directory"), Effect.orElseSucceed(() => false))

const inspectSkillMarker = Effect.fnUntraced(function*(fs: FileSystem.FileSystem, real: string) {
  const resolved = yield* Effect.result(fs.realPath(path.join(real, "SKILL.md")))
  if (Result.isFailure(resolved)) {
    return { target: null, isDirectory: false, incomplete: resolved.failure.reason._tag !== "NotFound" }
  }
  const info = yield* Effect.result(fs.stat(resolved.success))
  if (Result.isFailure(info)) {
    return { target: null, isDirectory: false, incomplete: info.failure.reason._tag !== "NotFound" }
  }
  const outsideBundle = info.success.type === "File" && !inside(real, resolved.success)
  return {
    target: info.success.type === "File" && !outsideBundle ? resolved.success : null,
    isDirectory: info.success.type === "Directory",
    incomplete: outsideBundle
  }
})

const readCatalogName = Effect.fnUntraced(function*(fs: FileSystem.FileSystem, target: string | null, folder: string) {
  if (target === null) return null
  const body = yield* fs.readFileString(target)
  // Python reads UTF-8 without the BOM and normalizes newlines before
  // slicing 4,000 Unicode characters from the body.
  const normalized = body.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n")
  const header = Array.from(normalized.slice(0, CATALOG_HEADER_LIMIT * 2)).slice(0, CATALOG_HEADER_LIMIT).join("")
  const name = nativeName(header, folder)
  return typeof name === "string" ? Array.from(name).slice(0, CATALOG_NAME_LIMIT).join("") : name
})

const EMPTY_SCAN = { skills: [] as ReadonlyArray<DiscoveredSkill>, incomplete: false, rootName: null as CatalogName }

/** Skills under a directory with Hermes' walk exclusions (symlinks followed, bounded, cycle-safe). */
const walkSkills = Effect.fnUntraced(function*(root: string) {
  if (hasExcludedComponent(root)) return EMPTY_SCAN
  const fs = yield* FileSystem.FileSystem
  const found = new Map<string, DiscoveredSkill>()
  const stack = [{ dir: root, ancestors: [] as ReadonlyArray<string> }]
  let visited = 0
  let incomplete = false
  let rootName: CatalogName = null
  while (stack.length > 0 && visited < WALK_LIMIT) {
    const { dir, ancestors } = stack.pop()!
    const resolved = yield* Effect.result(fs.realPath(dir))
    if (Result.isFailure(resolved)) {
      incomplete = true
      continue
    }
    const real = resolved.success
    if (ancestors.some((ancestor) => inside(real, ancestor))) continue
    visited++
    const listing = yield* Effect.result(fs.readDirectory(dir))
    if (Result.isFailure(listing)) {
      incomplete = true
      continue
    }
    const entries = listing.success
    const hasMarker = entries.includes("SKILL.md")
    const marker = hasMarker ? yield* inspectSkillMarker(fs, real) : null
    if (marker?.incomplete) incomplete = true
    // A dangling marker still prunes support directories in Hermes.
    const prunesSupport = marker !== null && !marker.isDirectory
    const folder = path.basename(dir)
    const read = yield* Effect.result(readCatalogName(fs, marker?.target ?? null, folder))
    if (Result.isFailure(read)) incomplete = true
    const declaredName = Result.isSuccess(read) ? read.success : null
    if (dir === root) rootName = declaredName
    if (declaredName !== null) {
      const name = declaredName === FOLDER_ALIASES_ONLY ? folder : declaredName
      const relative = path.relative(root, dir).split(path.sep).join("/") || "."
      const earlier = found.get(real)
      const aliases = [...new Set([...(earlier?.aliases ?? []), name, folder, relative])]
      found.set(real, { name: earlier?.name ?? name, path: real, aliases })
    }
    const chain = [...ancestors, real]
    for (const entry of [...entries].sort().reverse()) {
      if (EXCLUDED_DIRS.has(entry) || (prunesSupport && SUPPORT_DIRS.has(entry))) continue
      const child = path.join(dir, entry)
      const info = yield* Effect.result(fs.stat(child))
      if (Result.isSuccess(info) && info.success.type === "Directory") stack.push({ dir: child, ancestors: chain })
      if (Result.isFailure(info) && info.failure.reason._tag !== "NotFound") incomplete = true
    }
  }
  return { skills: [...found.values()].sort((a, b) => a.path.localeCompare(b.path)), incomplete: incomplete || stack.length > 0, rootName }
})

const scanMount = Effect.fnUntraced(function*(raw: string, resolved: string) {
  const { skills, incomplete, rootName } = yield* walkSkills(resolved)
  const single = skills.length === 1 && skills[0]?.path === resolved
  const kind = single ? "single-skill" : skills.length > 0 ? "store" : incomplete ? "unresolved" : "empty"
  const exposure: ExternalDirFact = { raw, resolved, kind, names: skills.map((s) => s.name), ...(incomplete ? { incomplete: true } : {}) }
  return { rootName, exposure }
})

interface HermesGrant extends GrantedSkill {
  readonly exposure: ExternalDirFact
}

/** Check what each proposed mount would add to Hermes's own catalog. */
export const inspectHermesGrants = (grants: ReadonlyArray<GrantedSkill>) =>
  Effect.forEach(grants, (skill) => Effect.gen(function*() {
    const { rootName, exposure } = yield* scanMount(skill.path, skill.path)
    if (typeof rootName !== "string") {
      return yield* renderError("RENDER_UNREPRESENTABLE", `skill ${skill.id}: Hermes cannot read a catalog name from the canonical bundle`)
    }
    return { ...skill, name: rootName, exposure } satisfies HermesGrant
  }))


const windows = process.platform === "win32"
const hasPathVariable = (value: string): boolean => value.includes("$") || (windows && /%[^%]+%/.test(value))
const expandHome = (value: string): string => {
  if (value === "~") return os.homedir()
  return value.startsWith("~/") || (windows && value.startsWith("~\\"))
    ? `${os.homedir()}${path.sep}${value.slice(2)}` : value
}

/** Anchor config paths at the profile. Windows folds parent segments before junction lookup. */
export const anchorHermesPath = (home: string, entry: string, paths = path): string | null => {
  if (paths.sep !== "\\") return paths.isAbsolute(entry) ? entry : `${home}${paths.sep}${entry}`
  const { root } = paths.parse(entry)
  const volume = paths.parse(home).root
  if (root === "\\" || root === "/") return paths.normalize(`${volume}${entry.slice(root.length)}`)
  if (/^[a-z]:$/i.test(root)) {
    if (volume.slice(0, 2).toLowerCase() !== root.toLowerCase()) return null
    return paths.normalize(`${home}${paths.sep}${entry.slice(root.length)}`)
  }
  return paths.normalize(paths.isAbsolute(entry) ? entry : `${home}${paths.sep}${entry}`)
}

type HermesPathResolution =
  | { readonly status: "resolved" | "missing"; readonly path: string }
  | { readonly status: "unresolved"; readonly path: null }

/** Resolve path components in native order, including targets of dangling symlinks. */
const resolveHermesPath = Effect.fnUntraced(function*(home: string, raw: string): Effect.fn.Return<HermesPathResolution, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const expanded = expandHome(raw)
  // Named-user home expansion would need an account lookup.
  if (raw.startsWith("~") && expanded === raw) return { status: "unresolved", path: null }
  const absolute = anchorHermesPath(home, expanded)
  if (absolute === null) return { status: "unresolved", path: null }
  const { root } = path.parse(absolute)
  let directory = root
  let pending = absolute.slice(root.length).split(pathSeparators)
  let redirects = 0
  while (pending.length > 0) {
    const part = pending.shift()!
    if (part === "" || part === ".") continue
    if (part === "..") {
      directory = path.dirname(directory)
      continue
    }
    const candidate = path.join(directory, part)
    const info = yield* Effect.result(fs.lstat(candidate))
    if (Result.isFailure(info)) {
      if (info.failure.reason._tag !== "NotFound") return { status: "unresolved", path: null }
      directory = candidate
      continue
    }
    if (info.success.type !== "SymbolicLink") {
      directory = candidate
      continue
    }
    const link = yield* fs.readLink(candidate).pipe(Effect.orElseSucceed(() => null))
    const target = link === null ? null : anchorHermesPath(directory, link)
    if (target === null || ++redirects > 40) return { status: "unresolved", path: null }
    directory = path.parse(target).root
    pending = [...target.slice(directory.length).split(pathSeparators), ...pending]
  }
  const final = yield* Effect.result(fs.realPath(directory))
  if (Result.isSuccess(final)) return { status: "resolved", path: final.success }
  return final.failure.reason._tag === "NotFound"
    ? { status: "missing", path: directory }
    : { status: "unresolved", path: null }
})

const hermesTimestampText = (source: string): string => {
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:[Tt]|[ \t]+)(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d*))?(?:[ \t]*(Z|[+-]\d{1,2}(?::\d{2})?))?)?$/.exec(source)
  if (match === null) throw new Error("invalid Hermes timestamp")
  const [, year, month, day, hour, minute, second, fraction, zone] = match
  const twoDigits = (component: string) => component.padStart(2, "0")
  const date = `${year}-${twoDigits(month!)}-${twoDigits(day!)}`
  const time = hour === undefined ? "00:00:00" : `${twoDigits(hour)}:${minute}:${second}`
  const local = `${date}T${time}`
  const utc = Date.parse(`${local}Z`)
  if (year === "0000" || !Number.isFinite(utc) || !new Date(utc).toISOString().startsWith(local)) {
    throw new Error("invalid Hermes timestamp")
  }
  if (hour === undefined) return date
  const roundUp = Number(fraction?.[6] ?? "0") >= 5 ? 1 : 0
  const microseconds = Number(fraction?.padEnd(6, "0").slice(0, 6) ?? "0") + roundUp
  let rendered = `${date} ${time}`
  if (microseconds === 1_000_000) {
    const nextSecond = new Date(utc + 1000)
    const iso = nextSecond.toISOString()
    if (iso.startsWith("+")) throw new Error("Hermes timestamp is outside the supported year range")
    rendered = iso.slice(0, 19).replace("T", " ")
  } else if (microseconds > 0) {
    rendered += `.${String(microseconds).padStart(6, "0")}`
  }
  if (zone === undefined) return rendered
  if (zone === "Z") return `${rendered}+00:00`
  const [zoneHour, zoneMinute = "00"] = zone.slice(1).split(":")
  const offset = Number(zoneHour) * 60 + Number(zoneMinute)
  if (offset >= 1440) throw new Error("invalid Hermes timestamp offset")
  const sign = offset === 0 ? "+" : zone[0]
  return `${rendered}${sign}${twoDigits(String(Math.floor(offset / 60)))}:${twoDigits(String(offset % 60))}`
}

const hermesFloatText = (value: number): string => {
  if (Number.isNaN(value)) return "nan"
  if (!Number.isFinite(value)) return value < 0 ? "-inf" : "inf"
  if (Object.is(value, -0)) return "-0.0"
  const magnitude = Math.abs(value)
  if (magnitude !== 0 && (magnitude < 1e-4 || magnitude >= 1e16)) {
    return value.toExponential().replace(/e([+-])(\d)$/, (_, sign: string, digit: string) => `e${sign}0${digit}`)
  }
  return Number.isInteger(value) ? `${value}.0` : String(value)
}

const hermesScalarText = (entry: unknown): string | undefined => {
  if (typeof entry === "string") return entry
  if (entry instanceof HermesTimestamp) return entry.text
  if (entry instanceof HermesFloat) return hermesFloatText(entry.value)
  if (typeof entry === "bigint") return String(entry)
  if (typeof entry === "boolean") return entry ? "True" : "False"
  if (entry === null) return "None"
}
const loaderText = (value: unknown, list: boolean): string | undefined =>
  (list ? hermesScalarText(value) : typeof value === "string" ? value : undefined)?.trim() || undefined
const possibleValues = (entry: HermesLoaderDependent, list: boolean): ReadonlyArray<string> =>
  Array.from(new Set(entry.values.flatMap((value) => loaderText(value, list) ?? [])))
const configList = (value: unknown): ReadonlyArray<unknown> => {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return [value]
  return value.map((entry) => {
    if (entry instanceof HermesLoaderDependent) {
      const alternatives = entry.values.map(hermesScalarText)
      if (alternatives[0] !== undefined && alternatives.every((candidate) => candidate === alternatives[0])) return alternatives[0]
      return entry
    }
    return hermesScalarText(entry) ?? entry
  })
}
const disableNames = (value: unknown) => {
  const entries = configList(value)
  const isList = Array.isArray(value)
  const forLoader = (backend: 0 | 1) => new Set(entries.flatMap((entry) =>
    loaderText(entry instanceof HermesLoaderDependent ? entry.values[backend] : entry, isList) ?? []))
  const legacy = forLoader(0)
  const pure = forLoader(1)
  return {
    known: [...legacy].filter((name) => pure.has(name)),
    unresolved: [...legacy].filter((name) => !pure.has(name)).concat([...pure].filter((name) => !legacy.has(name)))
  }
}

const mountSets = (entries: ReadonlyArray<ExternalDirFact>) => {
  const rootsFor = (backend: 0 | 1) => new Set(entries.flatMap(({ resolved, loaderMounts }) => {
    const mount = loaderMounts ? loaderMounts[backend] : resolved
    return typeof mount === "string" ? [mount] : []
  }))
  const legacy = rootsFor(0)
  const pure = rootsFor(1)
  return {
    current: new Set([...legacy].filter((mount) => pure.has(mount))),
    possible: new Set([...legacy, ...pure])
  }
}

/** Read-only inspection of an explicit Hermes profile directory. */
export const inspectHermesTarget = Effect.fnUntraced(function*(target: string) {
  const fs = yield* FileSystem.FileSystem
  if (!path.isAbsolute(target)) return yield* renderError("RENDER_TARGET_NOT_ABSOLUTE", "--target must be an absolute path to an existing Hermes profile directory")
  if (!(yield* isDir(fs, target))) return yield* renderError("RENDER_TARGET_MISSING", `Hermes profile directory not found: ${target}`)
  const home = yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target))
  const configFile = path.join(home, "config.yaml")
  const localSkillsDir = path.join(home, "skills")
  const configPresent = yield* exists(fs, configFile)
  const markers = ["config.yaml", "skills", ".env", "SOUL.md"]
  const recognized = (yield* Effect.forEach(markers, (m) => exists(fs, path.join(home, m)))).some(Boolean)
  if (!recognized) return yield* renderError("RENDER_TARGET_UNRECOGNIZED", `not a Hermes profile directory (no config.yaml, skills/, .env or SOUL.md): ${home}`)

  let config: Record<string, unknown> = {}
  let configMayRecover = false
  if (configPresent) {
    const text = yield* fs.readFileString(configFile).pipe(Effect.mapError(() => renderError("RENDER_TARGET_CONFIG_INVALID", `config.yaml unreadable: ${configFile}`)))
    let parsed: unknown
    try {
      const result = parseHermesYaml(text, true)
      parsed = result.value ?? {}
      configMayRecover = result.configMayRecover
    } catch {
      return yield* renderError("RENDER_TARGET_CONFIG_INVALID", `config.yaml is not valid YAML (contents not shown): ${configFile}`)
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return yield* renderError("RENDER_TARGET_CONFIG_INVALID", `config.yaml must be a mapping (contents not shown): ${configFile}`)
    }
    config = parsed as Record<string, unknown>
  }
  const skillsCfg = typeof config.skills === "object" && config.skills !== null && !Array.isArray(config.skills) ? config.skills as Record<string, unknown> : {}
  const localResolution = yield* resolveHermesPath(home, "skills")
  const localReal = localResolution.path ?? localSkillsDir

  const externalDirs: Array<ExternalDirFact> = []
  for (const entry of configList(skillsCfg.external_dirs)) {
    let raw: string
    let resolution: HermesPathResolution
    if (entry instanceof HermesLoaderDependent) {
      const isList = Array.isArray(skillsCfg.external_dirs)
      const possiblePaths = possibleValues(entry, isList)
      const inspected = yield* Effect.forEach(possiblePaths, (candidate): Effect.Effect<LoaderMount, never, FileSystem.FileSystem> =>
        Effect.gen(function*() {
          if (hasPathVariable(candidate)) return undefined
          const found = yield* resolveHermesPath(home, candidate)
          if (found.status === "unresolved") return undefined
          if (found.status === "missing" || found.path === localReal || !(yield* isDir(fs, found.path))) return null
          return found.path
        }))
      const forLoader = (value: unknown): LoaderMount => {
        if (value === REJECTED_NUMERIC_TAG) return undefined
        const candidate = loaderText(value, isList)
        return candidate === undefined ? null : inspected[possiblePaths.indexOf(candidate)]
      }
      const legacy = forLoader(entry.values[0])
      const pure = forLoader(entry.values[1])
      if (typeof legacy !== "string" || legacy !== pure) {
        externalDirs.push({ raw: entry.source, resolved: null, kind: "unresolved", possiblePaths, loaderMounts: [legacy, pure], names: [] })
        continue
      }
      raw = entry.source
      resolution = { status: "resolved", path: legacy }
    } else {
      if (typeof entry !== "string") {
        externalDirs.push({ raw: "<non-string>", resolved: null, kind: "not-a-string", names: [] })
        continue
      }
      raw = entry.trim()
      if (!raw) continue
      if (hasPathVariable(raw)) {
        externalDirs.push({ raw, resolved: null, kind: "env-reference", names: [] })
        continue
      }
      resolution = yield* resolveHermesPath(home, raw)
    }
    const resolved = resolution.status === "resolved" ? resolution.path : null
    if (resolved === null || !(yield* isDir(fs, resolved))) {
      externalDirs.push({ raw, resolved, kind: resolution.status === "unresolved" ? "unresolved" : "missing", names: [] })
      continue
    }
    if (path.relative(localReal, resolved) === "") {
      externalDirs.push({ raw, resolved, kind: "local-skills-dir", names: [] })
      continue
    }
    const { exposure } = yield* scanMount(raw, resolved)
    externalDirs.push(exposure)
  }
  // Both backends can reach a root through different entries. Inspect that
  // confirmed root even if each entry disappears from the semantic diff.
  const scannedMounts = new Set(externalDirs.map((entry) => entry.resolved))
  const agreedMountExposure = yield* Effect.forEach(
    [...mountSets(externalDirs).current].filter((mount) => !scannedMounts.has(mount)),
    (mount) => scanMount(mount, mount).pipe(Effect.map(({ exposure }) => exposure))
  )

  const platformDisabled: Record<string, ReadonlyArray<string>> = {}
  const unresolvedPlatformDisabled: Record<string, ReadonlyArray<string>> = {}
  const pd = skillsCfg.platform_disabled
  if (pd && typeof pd === "object" && !Array.isArray(pd)) {
    for (const [platform, list] of Object.entries(pd as Record<string, unknown>)) {
      const { known, unresolved } = disableNames(list)
      platformDisabled[safeKey(platform)] = known
      unresolvedPlatformDisabled[safeKey(platform)] = unresolved
    }
  }
  const otherSkillKeys = Object.entries(skillsCfg)
    .filter(([key]) => !["external_dirs", "disabled", "platform_disabled", "create_dir"].includes(key))
    .map(([key, entry]) => {
      const value = entry instanceof HermesFloat ? entry.value : typeof entry === "bigint" ? Number(entry) : entry
      return { key: safeKey(key), value: typeof value === "boolean" || typeof value === "number" ? value : "<omitted>" as const }
    })
    .sort((a, b) => a.key.localeCompare(b.key))
  // Hermes applies exclusions to the logical profile skills path. The walker
  // still resolves each bundle for identity, cycle checks and file containment.
  const localScan = localResolution.status === "unresolved"
    ? { ...EMPTY_SCAN, incomplete: true }
    : (yield* isDir(fs, localSkillsDir)) ? yield* walkSkills(localSkillsDir) : EMPTY_SCAN
  let createDir: CreateDirFact | null = null
  const createRaw = typeof skillsCfg.create_dir === "string" ? skillsCfg.create_dir.trim() : ""
  if (skillsCfg.create_dir instanceof HermesLoaderDependent && possibleValues(skillsCfg.create_dir, false).length > 0) {
    createDir = { raw: skillsCfg.create_dir.source, resolved: null, status: "unresolved", skills: [] }
  } else if (createRaw) {
    if (hasPathVariable(createRaw)) createDir = { raw: createRaw, resolved: null, status: "unresolved", skills: [] }
    else {
      const resolution = yield* resolveHermesPath(home, createRaw)
      const real = resolution.path
      if (real === null || path.relative(localReal, real) !== "") {
        if (real !== null && (yield* isDir(fs, real))) {
          const { skills, incomplete } = yield* walkSkills(real)
          createDir = { raw: createRaw, resolved: real, status: "scanned", skills, incomplete }
        } else {
          createDir = { raw: createRaw, resolved: null, status: resolution.status === "unresolved" ? "unresolved" : "missing", skills: [] }
        }
      }
    }
  }
  const sensitive = [".env", "SOUL.md", "memories", "auth.json", "sessions"]
  const sensitiveFiles: Array<string> = []
  for (const name of sensitive) if (yield* exists(fs, path.join(home, name))) sensitiveFiles.push(name)
  const disabled = disableNames(skillsCfg.disabled)

  return {
    target: home,
    configPresent,
    configMayRecover,
    externalDirs,
    agreedMountExposure,
    disabled: disabled.known,
    unresolvedDisabled: disabled.unresolved,
    platformDisabled,
    unresolvedPlatformDisabled,
    otherSkillKeys,
    otherTopLevelKeys: Object.keys(config).filter((k) => k !== "skills").map(safeKey).sort(),
    localSkills: localScan.skills,
    localSkillsDir: localReal,
    localScanIncomplete: localScan.incomplete,
    createDir,
    sensitiveFiles
  } satisfies HermesTargetFacts
})

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/
// Package metadata uses PEP 440. Release qualification is decided by the stamp.
const PYTHON_PACKAGE_VERSION = /^v?(?:\d+!)?\d+(?:\.\d+)*(?:[._-]?(?:a|b|c|rc|alpha|beta|pre|preview)[._-]?\d*)?(?:-\d+|[._-]?(?:post|rev|r)[._-]?\d*)?(?:[._-]?dev[._-]?\d*)?(?:\+[a-z0-9]+(?:[._-][a-z0-9]+)*)?$/i
const COMMIT_VERSION = /^git\.[a-f0-9]{7,40}(?:\.dirty)?$/i
const DIRTY_VERSION = /^\d+\.\d+\.\d+\+\?$/
const CHANNEL_SUFFIX = /^ \([a-z0-9._-]+ #\d+, [0-9a-f]{7,40}\)$/i
const STAMP_UPDATE_MECHANISMS = new Set(["self", "app-installer", "electron-updater", "external", "microsoft-store"])

const installedVersion = Effect.fnUntraced(function*(dir: string) {
  const fs = yield* FileSystem.FileSystem
  const file = path.join(dir, "install-stamp.json")
  const info = yield* fs.stat(file).pipe(Effect.orElseSucceed(() => null))
  if (info?.type !== "File" || info.size > 65536n) return null
  const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""))
  let stamp: { commit?: string; updateMechanism?: string; baseVersion?: string; displayVersion?: string; payload?: string; source?: string; distance?: string | number; dirty?: boolean }
  try {
    stamp = JSON.parse(text.replace(/^\uFEFF/, ""))
  } catch {
    return null
  }
  if (!stamp || typeof stamp.commit !== "string" || !/^[a-f0-9]{40}$/i.test(stamp.commit) || /^0+$/.test(stamp.commit)) return null
  if (!STAMP_UPDATE_MECHANISMS.has(stamp.updateMechanism ?? "") || stamp.payload === "light") return null
  // Hermes verifies a git stamp against the live checkout. The renderer
  // cannot attest that comparison without invoking Git.
  if (stamp.source === "git" && (yield* exists(fs, path.join(dir, ".git")))) return null
  const base = stamp.baseVersion
  const version = stamp.displayVersion ?? base
  if (typeof version !== "string" || version === "0.0.0") return null
  const knownChannel = typeof base === "string" && base !== "0.0.0" && VERSION.test(base)
    && version.startsWith(base) && CHANNEL_SUFFIX.test(version.slice(base.length))
  if (!VERSION.test(version) && !knownChannel && !COMMIT_VERSION.test(version) && !DIRTY_VERSION.test(version)) return null
  const distance = Number(stamp.distance ?? 0)
  if (!Number.isSafeInteger(distance) || distance < 0) return null
  return {
    version: distance > 0 && version === stamp.baseVersion ? `${version}+${distance}` : version,
    exactRelease: stamp.commit.toLowerCase() === HERMES_QUALIFIED_COMMIT
      && !stamp.dirty && distance === 0 && !knownChannel && version === base
  }
})

/** Hermes version from the install stamp or package metadata, never by running Hermes or Git. */
export const hermesRuntime = Effect.fnUntraced(function*(runtime: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  if (runtime === undefined) return { path: null, version: null, source: "not-provided" } satisfies RuntimeFacts
  const candidates: Array<string> = []
  if (yield* isDir(fs, runtime)) candidates.push(runtime)
  else {
    const real = yield* fs.realPath(runtime).pipe(Effect.orElseSucceed(() => runtime))
    candidates.push(path.resolve(path.dirname(real), "../.."))
    // Read only small wrappers. Accept literal paths without evaluating the script.
    const info = yield* fs.stat(real).pipe(Effect.orElseSucceed(() => null))
    if (info?.type === "File" && info.size <= 4096n) {
      const text = yield* fs.readFileString(real).pipe(Effect.orElseSucceed(() => ""))
      const installRoot = /^export ['"]?HERMES_INSTALL_ROOT['"]?=(?:"([^"\r\n$]+)"|'([^'\r\n]+)'|([^\s$"']+))[ \t]*$/m.exec(text)
      const stampRoot = installRoot?.[1] ?? installRoot?.[2] ?? installRoot?.[3]
      if (stampRoot && path.isAbsolute(stampRoot)) candidates.unshift(stampRoot)
      const target = /^exec "([^"]+\/venv\/bin\/hermes)"/m.exec(text)?.[1]
      if (target) candidates.push(path.resolve(path.dirname(target), "../.."))
    }
  }
  for (const dir of candidates) {
    const stamped = yield* installedVersion(dir)
    if (stamped !== null) return { path: dir, ...stamped, source: "install-stamp" } satisfies RuntimeFacts
    const text = yield* fs.readFileString(path.join(dir, "pyproject.toml")).pipe(Effect.orElseSucceed(() => ""))
    if (/^name = "hermes-agent"$/m.test(text)) {
      const metadata = /^version = "([^"]+)"$/m.exec(text)?.[1]
      const version = metadata && metadata !== "0.0.0" && PYTHON_PACKAGE_VERSION.test(metadata) ? metadata : null
      return { path: dir, version, source: "package-metadata" } satisfies RuntimeFacts
    }
  }
  return { path: runtime, version: null, source: "unrecognized" } satisfies RuntimeFacts
})

// ---------------------------------------------------------------------------------------------
// Render + diff (pure)
// ---------------------------------------------------------------------------------------------

export type GrantEffect = "listed" | "shadowed-by-local" | "shadowed-by-create-dir" | "unresolved-config" | "unresolved-local" | "unresolved-create-dir" | "unresolved-disabled" | "disabled" | "disabled-on-platform"

export interface HermesRender {
  readonly harness: "hermes"
  readonly mode: RenderMode
  readonly host: HostContext
  readonly target: { readonly kind: "hermes-profile"; readonly path: string; readonly configFile: string; readonly configPresent: boolean }
  readonly runtime: RuntimeFacts & { readonly qualifiedAgainst: string; readonly qualified: boolean }
  readonly fragment: { readonly format: "yaml"; readonly text: string; readonly apply: string }
  readonly export: ReturnType<typeof independence>
  readonly strictness: { readonly strict: false; readonly reasons: ReadonlyArray<string> }
  readonly grants: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly path: string
    readonly mountedNow: boolean | null
    readonly afterApply: GrantEffect
    readonly detail?: string
    readonly disabledOnPlatforms?: ReadonlyArray<string>
  }>
  readonly diff: {
    readonly externalDirs: {
      readonly add: ReadonlyArray<string>
      readonly remove: ReadonlyArray<Pick<ExternalDirFact, "raw" | "kind" | "names" | "incomplete" | "possiblePaths">>
      readonly keep: ReadonlyArray<string>
    }
    readonly changed: boolean | null
  }
  readonly negativeControls: ReadonlyArray<{ readonly raw: string; readonly finding: string }>
  readonly local: { readonly dir: string; readonly count: number; readonly shadows: ReadonlyArray<string> }
  /** `skills.create_dir` tier; null when unset. `dir` is null when the entry is a `${VAR}` reference or not a directory (not scanned or not evaluated). */
  readonly createDir: { readonly raw: string; readonly dir: string | null; readonly status: CreateDirFact["status"]; readonly count: number | null; readonly shadows: ReadonlyArray<string> } | null
  readonly omitted: {
    readonly topLevelKeys: ReadonlyArray<string>
    readonly skillsKeys: HermesTargetFacts["otherSkillKeys"]
    readonly filesNotRead: ReadonlyArray<string>
    readonly mcp: string
  }
  readonly notes: ReadonlyArray<string>
}

const yamlFragment = (dirs: ReadonlyArray<string>) => stringifyYaml({ skills: { external_dirs: [...dirs] } })

/** Pure: desired fragment, semantic diff and diagnostics. Refuses grants Hermes cannot mount as given. */
export const renderHermes = (input: {
  readonly granted: ReadonlyArray<HermesGrant>
  readonly facts: HermesTargetFacts
  readonly runtime: RuntimeFacts
  readonly host: HostContext
  readonly mode: RenderMode
  readonly stateRoot: string
  readonly mcpSelected: ReadonlyArray<string>
}): HermesRender | RenderError => {
  const { facts, granted } = input
  const recoveryWarning = "A native YAML loader may reject config.yaml and recover an earlier config. Current mounts and grant effects are unresolved."
  for (const skill of granted) {
    if (hasExcludedComponent(skill.path)) {
      return renderError("RENDER_UNREPRESENTABLE", `skill ${skill.id}: canonical path is inside a directory excluded by Hermes`)
    }
    if (hasPathVariable(skill.path) || skill.path.startsWith("~")) {
      return renderError("RENDER_UNREPRESENTABLE", `skill ${skill.id}: canonical path would be rewritten by Hermes ~/\${VAR} expansion`)
    }
    if (skill.path === facts.localSkillsDir || skill.path.startsWith(`${facts.localSkillsDir}${path.sep}`)) {
      return renderError("RENDER_UNREPRESENTABLE", `skill ${skill.id}: canonical path is inside the profile's local skills dir; it is local, not a grantable external mount`)
    }
  }
  const desired = granted.map((s) => s.path).sort()
  const desiredSet = new Set(desired)
  const { current, possible: possibleCurrent } = mountSets(facts.externalDirs)
  // Keep uncertain rows if they can introduce an unknown or undesired mount.
  const relevantMounts = facts.externalDirs.filter(({ loaderMounts }) => !loaderMounts ||
    loaderMounts.every((mount) => mount === null) ||
    loaderMounts.some((mount) => mount === undefined || (mount !== null && (!current.has(mount) || !desiredSet.has(mount)))))
  const createSkills = facts.createDir?.skills ?? []
  const disabled = new Set(facts.disabled)
  const unresolvedDisabled = new Set(facts.unresolvedDisabled)
  const grants = [...granted].sort((a, b) => a.id.localeCompare(b.id)).map((skill) => {
    const grant = { id: skill.id, name: skill.name, path: skill.path }
    if (facts.configMayRecover) return { ...grant, mountedNow: null, afterApply: "unresolved-config" as const }
    // Hermes's catalog exempts its operating manual. skill_view checks the
    // configured disable lists separately when opening the skill.
    const essential = skill.name === ESSENTIAL_SKILL
    const globallyDisabled = disabled.has(skill.name)
    const platforms = Object.entries(facts.platformDisabled).filter(([, list]) => list.includes(skill.name)).map(([p]) => p).sort()
    const unresolvedPlatforms = Object.entries(facts.unresolvedPlatformDisabled)
      .filter(([platform, list]) => !platforms.includes(platform) && list.includes(skill.name))
      .map(([platform]) => platform).sort()
    const claims = (copy: DiscoveredSkill) => copy.aliases.includes(skill.name)
    const localClaims = facts.localSkills.filter(claims)
    const createClaims = localClaims.length === 0 ? createSkills.filter(claims) : []
    const differentBundle = (copy: DiscoveredSkill) => copy.path !== skill.path
    const afterApply: GrantEffect = !essential && globallyDisabled
      ? "disabled"
      : !essential && unresolvedDisabled.has(skill.name)
      ? "unresolved-disabled"
      : localClaims.some(differentBundle)
      ? "shadowed-by-local"
      : facts.localScanIncomplete
      ? "unresolved-local"
      : createClaims.some(differentBundle)
      ? "shadowed-by-create-dir"
      : localClaims.length === 0 && (facts.createDir?.status === "unresolved" || facts.createDir?.incomplete)
      ? "unresolved-create-dir"
      : !essential && platforms.length > 0
      ? "disabled-on-platform"
      : "listed"
    const effectDetail = afterApply === "shadowed-by-local"
      ? `a profile-local skill claims the name ${skill.name} (local skills/ outranks create_dir and external_dirs)`
      : afterApply === "shadowed-by-create-dir"
      ? `a different skill in skills.create_dir conflicts with this grant by claiming ${skill.name} (create_dir outranks external_dirs)`
      : afterApply === "unresolved-local"
      ? "the local skills scan was incomplete, so a local shadow cannot be ruled out"
      : afterApply === "unresolved-create-dir"
      ? "skills.create_dir could not be fully inspected, so a higher-tier shadow cannot be ruled out"
      : afterApply === "unresolved-disabled"
      ? "the native YAML loader determines whether skills.disabled hides this skill"
      : afterApply === "disabled"
      ? `skills.disabled hides ${skill.name}`
      : undefined
    const loadDetail = essential && globallyDisabled
      ? `skills.disabled prevents skill_view from opening ${skill.name} even when the catalog lists it`
      : undefined
    const platformDetail = platforms.length > 0
      ? essential
        ? `skills.platform_disabled prevents skill_view from opening ${skill.name} on ${platforms.join(", ")}`
        : `skills.platform_disabled hides ${skill.name} on ${platforms.join(", ")} (only when Hermes runs on that platform)`
      : undefined
    const unresolvedPlatformDetail = unresolvedPlatforms.length > 0
      ? `the native YAML loader determines whether skills.platform_disabled restricts ${skill.name} on ${unresolvedPlatforms.join(", ")}`
      : undefined
    const detail = [effectDetail, loadDetail, platformDetail, unresolvedPlatformDetail].filter(Boolean).join(". ")
    const mountedNow = current.has(skill.path) ? true : possibleCurrent.has(skill.path) ? null : false
    return {
      ...grant, mountedNow, afterApply,
      ...(platforms.length > 0 ? { disabledOnPlatforms: platforms } : {}),
      ...(detail ? { detail } : {})
    }
  })
  const remove = relevantMounts
    .filter((d) => d.resolved === null || !desiredSet.has(d.resolved))
    .map(({ raw, kind, names, incomplete, possiblePaths }) => ({
      raw, kind, names, ...(incomplete ? { incomplete: true } : {}), ...(possiblePaths ? { possiblePaths } : {})
    }))
  const keep = desired.filter((p) => current.has(p))
  const add = desired.filter((p) => !current.has(p))
  const proposedMounts = granted.filter((skill) => !current.has(skill.path)).map((skill) => skill.exposure)
  const negativeControls = [...relevantMounts, ...facts.agreedMountExposure, ...proposedMounts].flatMap((d) =>
    d.kind === "store"
      ? [{ raw: d.raw, finding: `whole-store mount exposes ${d.incomplete ? "at least " : ""}${d.names.length} skill(s) including ungranted and future additions (A1 violation); replace with single-skill mounts${d.incomplete ? ". Its full exposure is unknown because the scan was incomplete" : ""}` }]
      : d.incomplete
      ? [{ raw: d.raw, finding: "external mount scan was incomplete; its full skill exposure is unknown" }]
      : d.kind === "env-reference"
      ? [{ raw: d.raw, finding: "environment reference not evaluated; its exposure is unknown" }]
      : d.kind === "unresolved"
      ? [{ raw: d.raw, finding: d.possiblePaths
        ? "the native YAML loader determines the path; its exposure is unknown"
        : "path could not be resolved; its exposure is unknown" }]
      : []
  )
  const shadows = grants.filter((g) => g.afterApply === "shadowed-by-local").map((g) => g.name)
  const createShadows = grants.filter((g) => g.afterApply === "shadowed-by-create-dir").map((g) => g.name)
  const qualified = input.runtime.version === HERMES_QUALIFIED_VERSION && input.runtime.exactRelease === true
  return {
    harness: "hermes",
    mode: input.mode,
    host: input.host,
    target: { kind: "hermes-profile", path: facts.target, configFile: path.join(facts.target, "config.yaml"), configPresent: facts.configPresent },
    runtime: { ...input.runtime, qualifiedAgainst: HERMES_QUALIFIED_VERSION, qualified },
    fragment: {
      format: "yaml",
      text: yamlFragment(desired),
      apply: `merge into ${path.join(facts.target, "config.yaml")} (replace skills.external_dirs); hprof writes nothing and restarts nothing`
    },
    export: independence(desired, input.stateRoot),
    strictness: {
      strict: false,
      reasons: [
        `Hermes also lists the profile's ${facts.localSkills.length} local skill(s) under skills/ (bundled, hub and agent-written); external mounts add to them`,
        "skills.disabled hides by name only; it is not a positive allowlist",
        "plugin-provided (namespaced) skills are outside this configuration"
      ]
    },
    grants,
    diff: { externalDirs: { add, remove, keep }, changed: facts.configMayRecover ? null : add.length > 0 || remove.length > 0 },
    negativeControls,
    local: { dir: facts.localSkillsDir, count: facts.localSkills.length, shadows },
    createDir: facts.createDir ? {
      raw: facts.createDir.raw, dir: facts.createDir.resolved, status: facts.createDir.status,
      count: facts.createDir.status === "unresolved" ? null : createSkills.length, shadows: createShadows
    } : null,
    omitted: {
      topLevelKeys: facts.otherTopLevelKeys,
      skillsKeys: facts.otherSkillKeys,
      filesNotRead: facts.sensitiveFiles,
      mcp: input.mcpSelected.length > 0
        ? `MCP selection (${input.mcpSelected.length} server(s)) is not rendered for Hermes in this slice; mcp_servers in config.yaml were not inspected or connected`
        : "no MCP selection; mcp_servers in config.yaml were not inspected or connected"
    },
    notes: [
      LIVE_RELOAD_NOTE,
      ...(facts.configMayRecover ? [recoveryWarning] : []),
      "Hermes re-reads skills.external_dirs when config.yaml's mtime changes, per process; a long-running gateway may need its own reload.",
      "Curator: it scans the profile's local skills and skips granted external mounts (tools/skill_usage.py:219-241).",
      "skills.create_dir exists in Hermes 1.0.4: it is where agent-written skills are created, and its skills outrank external mounts; when unset (or equal to the local skills dir) agent-written skills go to the profile's local skills/.",
      "Not predicted: a trusted project tier (<git root>/.hermes/skills or .agents/skills for a cwd in skills.trusted_project_dirs) outranks everything and depends on the session's cwd; two different skills with the same name in the same tier (for example a grant and a whole-store mount) are ambiguous and Hermes lists neither by that name; skills.disabled / platform_disabled given as a JSON-array string are parsed as lists by Hermes but read here as one name; skills whose `platforms:`, `environments:` or `requires_apps:` frontmatter does not match the host are hidden by Hermes.",
      ...(qualified ? [] : [`semantics qualified against Hermes ${HERMES_QUALIFIED_VERSION}; target runtime version ${input.runtime.version ?? "unknown"} is unqualified`]),
      ...(input.mode === "describe" ? ["describe mode: report only; the fragment is informational"] : [])
    ]
  }
}
