/**
 * OMP (oh-my-pi) native skill curation: launch the ordinary, signed-in OMP
 * context with its native positive skill filter, never a fresh profile.
 *
 * Evidence (docs/implementation/effect-rewrite/omp.md; OMP 19.4.1, tag
 * v19.4.1 = 4d358eb9, run locally from the published package whose src/
 * matches the tag):
 * - `--skills=<list>` overrides `skills.includeSkills`, globs matched against
 *   final skill names (src/main.ts:1656-1659, extensibility/skills.ts). A
 *   missing name yields 0 skills with exit 0 and no warning (observed), so
 *   hprof qualifies grants itself. An empty `--skills=` means no filter, so zero
 *   grants use `--no-skills`, which is never combined with a list.
 * - `--config <overlay.yml>` is a per-invocation settings overlay, and arrays
 *   replace wholesale (docs/settings.md:171-176). `skills.customDirectories:
 *   [<generation>/skills]` makes private/manual canonical bundles available to
 *   this invocation only. Custom-directory skills outrank provider skills on a
 *   name collision (extensibility/skills.ts resolveCollision), and the loser
 *   becomes `<ns>/<name>` and so falls outside the exact-name filter (observed).
 * - `omp skill list <dir> --json` (honours PI_CONFIG_FILES) reports what a
 *   session would resolve: name, baseDir, source, hide. It opens/creates
 *   OMP's agent.db, so hprof runs it only at launch time (like the session
 *   itself), never while planning.
 * - Startup RPC `available_commands_update` lists skills as `source: "skill"`;
 *   `skill:`-prefixed commands from other sources are not skills (observed).
 *
 * Not curated here (stated, not claimed): extensions, MCP, rules, context
 * files, hidden-skill prompt semantics, direct file reads.
 *
 * OMP's prompt resolver treats a value containing a line feed as literal text.
 * Single-line values can be interpreted as file paths, and recent versions
 * expand imports from such files. Keep the validated profile text inline.
 */
import { Effect, Result, Schema } from "effect"
import { execFile } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import { PROMPT_ARGUMENT_MAX_BYTES } from "../../domain/prompt.ts"
import type { LaunchArg } from "../pi/context.ts"
import { untestedVersionNote, type VersionStatus, versionStatus } from "../versions.ts"

export const TESTED_OMP_VERSIONS: ReadonlyArray<string> = ["19.4.1", "19.4.8", "19.4.9"]
// These releases take the multiline literal path before looking at the filesystem.
const LITERAL_PROMPT_VERSIONS = new Set(["19.4.1", "19.4.8", "19.4.9", "19.6.1"])
export const OMP_PROMPT_NOTICE = "hprof: the OMP profile prompt replaces project and user APPEND_SYSTEM.md; OMP's base prompt still applies."
// CreateProcessW counts the executable, spaces, argv quoting, and the NUL in
// UTF-16 units. Backslashes are doubled before a literal or closing quote.
const WINDOWS_COMMAND_LINE_MAX_UNITS = 32_767
const windowsArgumentUnits = (arg: string): number => {
  if (arg.length > 0 && !/[ \t"]/.test(arg)) return arg.length
  let units = arg.length + 2
  for (const [escaped] of arg.matchAll(/\\*(?:"|$)/g)) units += escaped.length
  return units
}
const windowsCommandLineUnits = (executable: string, args: ReadonlyArray<string>): number =>
  windowsArgumentUnits(executable) + 1 + args.reduce((total, arg) => total + 1 + windowsArgumentUnits(arg), 0)

export const ompWindowsCommandLineIssue = (executable: string, args: ReadonlyArray<string>): string | null =>
  windowsCommandLineUnits(executable, args) > WINDOWS_COMMAND_LINE_MAX_UNITS
    ? `the OMP command line exceeds ${WINDOWS_COMMAND_LINE_MAX_UNITS} UTF-16 units on Windows; shorten the profile prompt or forwarded arguments`
    : null

export const OMP_OVERLAY_FILE = "hprof-omp.yml"
/** First positional words OMP treats as subcommands, aliases included (cli-commands.ts at v19.4.1 through v19.4.9); never forwarded. */
export const OMP_SUBCOMMANDS: ReadonlyArray<string> = [
  "launch", "acp", "auth", "auth-broker", "auth-gateway", "agents", "anonymize", "bench", "browser-relay", "cleanse", "collab",
  "commit", "completions", "__complete", "compress", "config", "debug", "dry-balance", "find", "gc", "grep", "gallery", "git",
  "grievances", "images", "img", "if-bench", "install", "join", "login", "models", "mv", "plugin", "plugins", "predict", "ps",
  "say", "clip", "play", "share", "session", "setup", "shell", "zsh", "bash", "sh", "read", "render", "skill", "skills", "ssh",
  "stats", "stream", "update", "usage", "tiny-models", "token", "toks", "ttsr", "worktree", "wt", "search", "q", "web-search",
  "secrets", "size-bench", "wm-bench"
]
export const OMP_FORWARDABLE = {
  valued: ["--model", "--thinking", "--mode", "--session-id"],
  flags: ["--print", "-p", "--no-session", "--offline", "--no-ui", "--help", "-h", "--version", "-v"]
} as const

export const OmpContextPolicy = Schema.Struct({
  /** Only the ordinary context is supported: a fresh OMP profile starts without credentials. */
  identity: Schema.optionalKey(Schema.Literal("shared").annotate({ message: "OMP identity must be shared (ordinary context)" }))
}).annotate({ message: "OMP native context: expected object" })
export type OmpContextPolicy = typeof OmpContextPolicy.Type

export const OmpContextCode = Schema.Literals(["OMP_MCP_UNSUPPORTED", "OMP_GRANT_NAME_DUPLICATE", "OMP_GRANT_UNAVAILABLE", "OMP_QUALIFICATION_FAILED", "OMP_PROMPT_UNQUALIFIED", "OMP_PROMPT_TOO_LARGE", "LAUNCH_ARGUMENT_TOO_LARGE"])
export class OmpContextError extends Schema.TaggedError<OmpContextError>()("OmpContextError", {
  code: OmpContextCode,
  message: Schema.String
}) {}

export interface OmpGrant {
  /** Frontmatter name (what OMP lists and filters on). */
  readonly name: string
  /** hprof selection id: the generation link is `skills/<id>`. */
  readonly id: string
  /** Canonical bundle directory. */
  readonly path: string
}

export type Readiness = "ready" | `blocked:${string}`
export interface OmpContextDescription {
  readonly status: "resolved"
  readonly harness: "omp"
  readonly identity: "shared"
  readonly route: "ordinary-context-positive-filter"
  /** Exact names passed as `--skills=` (or `--no-skills` when empty). */
  readonly grants: ReadonlyArray<string>
  readonly filter: string
  readonly overlay: string
  readonly qualification: string
  readonly version: { readonly value: string | null; readonly tested: ReadonlyArray<string>; readonly status: VersionStatus }
  readonly selection: "degraded"
  readonly readiness: Readiness
  readonly limitations: ReadonlyArray<string>
  readonly credentialContent: "not opened"
}

const LIMITS = [
  "Ordinary OMP context (default profile, real ~/.omp): sign-in, sessions, settings and SQLite databases are the user's own; hprof never creates a profile, uses --alias or links/copies OMP databases. An OMP_PROFILE set in the invoking shell is not inherited.",
  "Skills: native exact-name allowlist (--skills) over OMP's own discovery plus a per-invocation custom directory holding only the granted canonical bundles; ungranted and shadowed copies are not listed (observed 19.4.1). Hidden (hide/disable-model-invocation) granted skills are still offered as commands.",
  "Grants are qualified at launch with `omp skill list` in the same context: a granted name that OMP would not load (ignoredSkills, disabled skill:<name>, skills.enabled=false) or would resolve to a non-canonical copy refuses the launch.",
  "Not curated: extensions, MCP servers, rules, context files and direct file reads remain OMP's ordinary behaviour; requested MCP selection is refused for OMP.",
  "Profile prompt: passed as literal text on qualified OMP versions. It replaces project and user APPEND_SYSTEM.md; the OMP base prompt still applies. A forwarded --append-system-prompt is refused.",
  "Tested on OMP 19.4.1 (darwin-arm64, published package matching tag v19.4.1) and on 19.4.8 and 19.4.9 (linux-x64, installed binary); ordinary launches on other versions have unverified skill curation. By-name loading under the filter was measured on Linux x86_64 at 19.4.8 and 19.4.9 (a filtered-out skill:// read is refused); it is not covered by the test suite because it needs a model request."
]

const blocked = (reason: string): Readiness => `blocked:${reason}`

export const describeOmpContext = (input: {
  readonly grants: ReadonlyArray<OmpGrant>
  readonly mcpRequested: ReadonlyArray<string>
  readonly version: string | null
}): OmpContextDescription => {
  const names = input.grants.map((g) => g.name)
  const duplicate = names.find((name, i) => names.indexOf(name) !== i)
  const versionNote = untestedVersionNote("OMP", input.version, TESTED_OMP_VERSIONS,
    "ordinary launches can proceed with unverified skill curation. A profile prompt requires separate version qualification.")
  const gates: ReadonlyArray<Readiness> = [
    input.mcpRequested.length > 0 ? blocked("omp-mcp-unsupported") : "ready",
    duplicate !== undefined ? blocked("omp-grant-name-duplicate") : "ready"
  ]
  return {
    status: "resolved",
    harness: "omp",
    identity: "shared",
    route: "ordinary-context-positive-filter",
    grants: names,
    filter: names.length > 0 ? `--skills=${names.join(",")}` : "--no-skills",
    overlay: `--config <generation>/${OMP_OVERLAY_FILE}: skills.customDirectories = [<generation>/skills] (this invocation only)`,
    qualification: "at launch: `omp skill list <cwd> --json` with the same overlay plus includeSkills = grants, in the launch environment",
    version: { value: input.version, tested: TESTED_OMP_VERSIONS, status: versionStatus(input.version, TESTED_OMP_VERSIONS) },
    selection: "degraded",
    readiness: gates.find((g) => g !== "ready") ?? "ready",
    limitations: [...LIMITS, ...(versionNote === null ? [] : [versionNote])],
    credentialContent: "not opened"
  }
}

export interface OmpLaunchContribution {
  readonly executable: string
  readonly args: ReadonlyArray<LaunchArg>
  readonly generated: ReadonlyArray<{ readonly relative: string; readonly content: string }>
  readonly env: Readonly<Record<string, string>>
  readonly envNames: ReadonlyArray<string>
}

export const ompLaunchContribution = (
  description: OmpContextDescription,
  target: { readonly executable: string; readonly prefixArgs: ReadonlyArray<string> },
  /** Resolved profile prompt text, delivered literally without further reads. */
  prompt?: string
): Result.Result<OmpLaunchContribution, OmpContextError> => {
  switch (description.readiness) {
    case "ready": {
      let promptArgs: ReadonlyArray<string> = []
      if (prompt !== undefined) {
        const version = description.version.value
        if (version === null || !LITERAL_PROMPT_VERSIONS.has(version)) {
          return Result.fail(new OmpContextError({
            code: "OMP_PROMPT_UNQUALIFIED",
            message: `literal profile prompts are qualified on OMP ${[...LITERAL_PROMPT_VERSIONS].join(", ")}; selected version: ${version ?? "unknown"}`
          }))
        }
        const literal = prompt.includes("\n") ? prompt : `${prompt}\n`
        if (Buffer.byteLength(literal, "utf8") > PROMPT_ARGUMENT_MAX_BYTES) {
          return Result.fail(new OmpContextError({ code: "OMP_PROMPT_TOO_LARGE", message: `OMP profile prompt exceeds ${PROMPT_ARGUMENT_MAX_BYTES} UTF-8 bytes after adding its literal newline` }))
        }
        promptArgs = ["--append-system-prompt", literal]
      }
      return Result.succeed({
        executable: target.executable,
        // Explicit launch keeps OMP from hoisting a forwarded prompt word into
        // a different subcommand and dropping the curated launch flags.
        args: [...target.prefixArgs, ...(prompt === undefined ? [] : ["launch"]), "--config", { generated: OMP_OVERLAY_FILE }, description.filter, ...promptArgs],
        generated: [],
        env: {},
        envNames: []
      })
    }
    case "blocked:omp-mcp-unsupported":
      return Result.fail(new OmpContextError({ code: "OMP_MCP_UNSUPPORTED", message: "MCP selection is not qualified for OMP; remove the profile's MCP servers for omp or use another harness" }))
    case "blocked:omp-grant-name-duplicate":
      return Result.fail(new OmpContextError({ code: "OMP_GRANT_NAME_DUPLICATE", message: "two granted bundles share one skill name; OMP filters by name, so choose one explicitly" }))
    default:
      return Result.fail(new OmpContextError({ code: "OMP_GRANT_UNAVAILABLE", message: `OMP context not ready (${description.readiness})` }))
  }
}

// ---------------------------------------------------------------------------
// Launch-time overlay and qualification

const yamlQuoted = (value: string): string => JSON.stringify(value)

/** The per-invocation overlay; `includeSkills` only for the qualification listing (launch uses --skills). */
export const ompOverlay = (skillsDir: string, includeSkills?: ReadonlyArray<string>): string =>
  [
    "# Generated by hprof: this invocation's skill directory holds only the granted canonical bundles.",
    "skills:",
    "  customDirectories:",
    `    - ${yamlQuoted(skillsDir)}`,
    ...(includeSkills === undefined ? [] : ["  includeSkills:", ...(includeSkills.length ? includeSkills.map((name) => `    - ${yamlQuoted(name)}`) : ["    []"])]),
    ""
  ].join("\n")

export interface ListedSkill {
  readonly name: string
  readonly baseDir: string
  readonly source: string
  readonly hide: boolean
}

/** Pure: compare OMP's resolved skills with the grants (realpaths supplied by the caller). */
export const qualifyGrants = (
  grants: ReadonlyArray<OmpGrant>,
  listed: ReadonlyArray<ListedSkill>,
  real: (file: string) => string
): Result.Result<ReadonlyArray<ListedSkill>, OmpContextError> => {
  for (const grant of grants) {
    const hit = listed.find((skill) => skill.name === grant.name)
    if (!hit) {
      return Result.fail(new OmpContextError({
        code: "OMP_GRANT_UNAVAILABLE",
        message: `granted skill ${grant.name} would not load in this OMP context (ignoredSkills, a disabled skill:${grant.name}, skills.enabled=false or an invalid bundle)`
      }))
    }
    if (real(hit.baseDir) !== real(grant.path)) {
      return Result.fail(new OmpContextError({
        code: "OMP_GRANT_UNAVAILABLE",
        message: `granted skill ${grant.name} would resolve to a non-canonical copy (${hit.source}); remove the shadowing copy or change the grant`
      }))
    }
  }
  const extra = listed.filter((skill) => !grants.some((g) => g.name === skill.name))
  if (extra.length > 0) {
    return Result.fail(new OmpContextError({ code: "OMP_QUALIFICATION_FAILED", message: `OMP would list ungranted skills under the filter: ${extra.map((s) => s.name).join(", ")}` }))
  }
  return Result.succeed(listed)
}

const run = (file: string, args: ReadonlyArray<string>, env: Readonly<Record<string, string>>, cwd: string) =>
  Effect.callback<{ readonly code: number | null; readonly stdout: string }>((resume) => {
    const child = execFile(file, [...args], { env, cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, shell: false }, (error, stdout) => {
      resume(Effect.succeed({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: String(stdout) }))
    })
    child.stdin?.end()
  })

/**
 * Qualify grants against OMP itself: a temporary directory with links to the canonical bundles
 * (the same shape as the generation), an overlay with includeSkills = grants, and
 * `omp skill list <cwd> --json` in the launch environment. Removes its temporary directory.
 */
export const qualifyOmpGrants = (input: {
  readonly executable: string
  readonly prefixArgs: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly grants: ReadonlyArray<OmpGrant>
}): Effect.Effect<Result.Result<ReadonlyArray<ListedSkill>, OmpContextError>> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const dir = mkdtempSync(path.join(tmpdir(), "hprof-omp-qualify-"))
      mkdirSync(path.join(dir, "skills"))
      for (const grant of input.grants) symlinkSync(grant.path, path.join(dir, "skills", grant.id), "dir")
      writeFileSync(path.join(dir, "overlay.yml"), ompOverlay(path.join(dir, "skills"), input.grants.map((g) => g.name)))
      return dir
    }),
    (dir) =>
      Effect.map(
        run(input.executable, [...input.prefixArgs, "skill", "list", input.cwd, "--json"], { ...input.env, PI_CONFIG_FILES: path.join(dir, "overlay.yml") }, input.cwd),
        ({ code, stdout }): Result.Result<ReadonlyArray<ListedSkill>, OmpContextError> => {
          let parsed: unknown
          try {
            parsed = JSON.parse(stdout)
          } catch {
            parsed = null
          }
          const skills = (parsed as { skills?: unknown } | null)?.skills
          if (code !== 0 || !Array.isArray(skills)) {
            return Result.fail(new OmpContextError({ code: "OMP_QUALIFICATION_FAILED", message: `omp skill list failed (exit ${code ?? "signal"}); grants could not be qualified` }))
          }
          const listed = skills.flatMap((s): Array<ListedSkill> =>
            typeof s?.name === "string" && typeof s?.baseDir === "string"
              ? [{ name: s.name, baseDir: s.baseDir, source: String(s.source ?? ""), hide: s.hide === true }]
              : []
          )
          const real = (file: string) => {
            try {
              return realpathSync(file)
            } catch {
              return path.resolve(file)
            }
          }
          return qualifyGrants(input.grants, listed, real)
        }
      ),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true }))
  )
