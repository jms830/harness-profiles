# Phase 13: read-only native render and semantic diff (Hermes profiles, Orca bots)

`hprof render <manifest> <profile> <hermes|orca> [degraded|describe] --target <existing dir> [--runtime <path>] [--bot-runtime claude|omp|hermes] [--host <name>] [--diff] [--json]`

The command is stateless and read-only (E20, A8). It reports explicit context: the host (hostname,
platform, arch), the target path, the runtime path/version and the evidence source. It then renders
the desired native fragment for the profile's grants and a semantic diff against the target's
current configuration. It never:
- writes native files or creates hprof state;
- runs a native binary, evaluates helpers or `${VAR}` references, or connects to MCP;
- reads `.env`, persona (`SOUL.md`) or memory files;
- restarts or reloads anything.

`strict` is refused (`RENDER_STRICT_UNSUPPORTED`): both targets always load native skills that
hprof does not control. The output states that a different configured file says nothing about what
a running gateway or bot has loaded.

Code: `src/native/hermes/render-common.ts`, `src/native/hermes/render.ts`,
`src/native/orca/render.ts`, `src/cli/render.ts`. Tests: `test/effect/native/hermes-render.test.ts`,
`test/effect/native/orca-render.test.ts`; fixtures `test/fixtures/render/world.ts`.

## Hermes

Qualified against **Hermes Agent v1.0.4** (`~/.hermes/hermes-agent`, tag `v1.0.4`, commit
`3158e0779add`), by reading its source only. an external contributor's Hermes 0.23.3 notes are prior
external evidence, not local receipts. Re-read against v1.0.4, the earlier 0.17.0 statements that
there is no `skills.create_dir` and no project/cwd skill scan no longer hold.

| Native fact (v1.0.4) | Source |
|---|---|
| Profile = HERMES_HOME dir (`~/.hermes`, `~/.hermes/profiles/<name>`); `config.yaml` and `skills/` inside | `hermes_constants.py:249-256, 1607-1614`, `hermes_cli/profiles.py:443` |
| `skills.external_dirs`: string or list; `~` and `${VAR}` expanded; relative to HERMES_HOME; must exist; the local skills dir is skipped | `agent/skill_utils.py:292-328` |
| A single skill folder is a valid entry (the walk yields its root `SKILL.md`); `.hub`, `.archive`, `.curator_backups`, `.locks` and support dirs are excluded | `agent/skill_utils.py:28-36, 873-903` |
| Precedence, lowest tier wins: trusted project > local `skills/` > `skills.create_dir` > `skills.external_dirs`; two different skills with one name inside a tier are ambiguous (neither loads by that name), not first-wins | `agent/skill_utils.py:363-385, 413-424, 434-469` |
| `skills.create_dir`: where agent-written skills go; need not exist; a value equal to the local skills dir counts as unset | `agent/skill_utils.py:331-348` |
| Project tier: `<git root>/.hermes/skills` and `.agents/skills`, only for a cwd in a root listed in `skills.trusted_project_dirs` (session-dependent) | `agent/skill_utils.py:472-561` |
| `skills.disabled` ∪ `skills.platform_disabled.<current platform>` hide by name; `hermes-agent` remains listed, but `skill_view` can refuse to open it under the same disable settings; list-valued keys given as a JSON-array string are parsed | `agent/skill_utils.py:238-279`, `tools/skills_tool.py:392-461, 849-862` |
| Curator scans local `skills/` and skips external mounts | `tools/skill_usage.py:219-241, 294-301` |
| `hermes --version` is **not** read-only: it runs a synchronous update check (git, network) that writes under HERMES_HOME | `hermes_cli/_startup_fast.py:231-287`, `hermes_cli/source_check.py:623-700` |

What the render produces:
- **Fragment:** `skills.external_dirs` lists one canonical absolute skill folder per grant. The
  export is independent: no hprof state paths are used (Option A). The renderer refuses a canonical
  grant when Hermes cannot derive a catalog name from its skill header.
- **Per grant:** whether it is mounted now, and its effect after applying the fragment: `listed`,
  `shadowed-by-local`, `shadowed-by-create-dir`, `unresolved-config`, `unresolved-local`, `unresolved-create-dir`, `unresolved-disabled`, `disabled` or
  `disabled-on-platform`.
- **Diff:** add, remove and keep for each `external_dirs` entry, classified as single-skill,
  store, missing, unresolved, env-reference or local. Incomplete scans report unknown exposure
  and retain any skill names that could be read. A loader-dependent scalar in a YAML 1.2 document
  can be reported as unresolved with its possible paths. The renderer compares both loaders'
  resolved mount sets and reports unknown mount status when only one includes a grant.
  When one loader may reject the file
  and fall back to an earlier config, the diff entries describe the file on disk.
  The effective change status is unknown (`changed: null`) and grant effects are `unresolved-config`.
- **Negative controls:** a current or proposed whole-store mount is reported as an A1 violation.
  Environment references are reported as unknown exposure.
- **Not strict, with reasons:** local, bundled, hub and agent skills always load, and `disabled` is
  not an allowlist.
- **Curator:** external single-skill mounts are outside its scan.
- **Not predicted (stated in the output notes):** the project tier, same-tier name collisions,
  list-valued keys given as JSON-array strings, and frontmatter `platforms:`/`environments:`/
  `requires_apps:` visibility gates.

Redaction: configured `skills.external_dirs`, `create_dir`, `disabled` and `platform_disabled`
values may appear in the report. Other
`skills.*` keys show booleans and numbers only. Other top-level keys appear by name only. The
version comes from an install stamp or `pyproject.toml` package metadata, without running
Hermes or Git.

**Real native cross-check** (clean installed Hermes v1.0.4 source, verified by Git commit). The test runs Hermes' own
`tools.skills_tool.find_all_skills` against a disposable **copy** of the fixture profile, with a
temp HOME and `PYTHONDONTWRITEBYTECODE=1`; the install is only read.
- The current config's whole-store mount is expected to expose `s1` and `s2`.
- After applying the rendered fragment, the test asserts:
  - `listed` grants appear with their canonical description;
  - the `shadowed-by-local` grant appears with the local copy's description;
  - the `disabled` grant is absent;
  - `local-only` stays;
  - `.archive` content never appears;
  - a different skill in `skills.create_dir` takes precedence when its declared name or folder alias matches the external grant;
  - `hermes-agent` stays listed even when named in `skills.disabled`.

CLI fixtures separately check that the same canonical bundle in `skills.create_dir`
remains listed, that an unresolved `create_dir` (for example an environment reference or a named-user home path)
reports unknown precedence
without hiding a known global disable, and that the renderer only reads regular
`SKILL.md` files that resolve inside their bundle directories. When an out-of-bundle marker prevents
inspection, the grant reports unresolved precedence for that tier.

## Orca

No Orca install exists on this machine (`~/.orca` holds only `agent-hooks`; no app or binary). All
Orca link semantics are **prior external observations** (an external contributor, Orca 1.4.271, Linux) and are
labelled that way in the output:
- the bot `skills/` scanner loads real folders and ignores symlinks;
- direct links in `.claude/skills/<name>` (Claude runtime) or `.agents/skills/<name>` (OMP runtime)
  load the whole bundle;
- `SOUL.md` is rewritten by rename, so it is never linked or read;
- bot records do not choose a Hermes profile.

The bot runtime must be given explicitly (`RENDER_RUNTIME_UNKNOWN` otherwise). A `hermes`-runtime
bot gets no fragment and an explicit unknown profile binding. Custom executable/argv support is
reported unknown.

What the render produces:
- **Fragment:** the symlinks an operator may create, pointing to canonical folders (independent
  export).
- **Diff:** create, correct, retarget, `blocked` (a real folder or file already occupies the name;
  never replaced or copied) and ungranted entries.
- **Scanned real folders:** reported as loading regardless of grants; a scanned real folder with a
  granted name is reported as a possible shadow.

## Verification

- Public CLI tests over fixtures cover rendering, grant effects, the diff and negative controls.
  Redaction is checked against planted secrets in `config.yaml`, `.env`, `SOUL.md` and memory, and
  the test confirms those secrets really are in the raw sources.
- Determinism: two runs give identical output, and byte, listing and link snapshots of the target,
  sources and store are unchanged. No state root is created.
- Refusals: `RENDER_TARGET_NOT_ABSOLUTE`, `_MISSING`, `_UNRECOGNIZED`, `_CONFIG_INVALID` (no
  contents echoed), `RENDER_WRONG_HOST` (with a matching `--host` as the positive control),
  `RENDER_STRICT_UNSUPPORTED` (with `describe` as the positive control), `RENDER_UNREPRESENTABLE`
  (a grant inside the profile's local `skills/`, or a canonical path containing `$`), and
  `RENDER_RUNTIME_UNKNOWN`.
- Mutation checks: removing the whole-store negative control, leaking string `skills.*` values, or
  removing the strict refusal or the host check each fails at least one test.

## Local bindings (E22)

With `--bindings <file>` (or `HPROF_BINDINGS`), a portable grant manifest resolves its
machine-local paths at load. `render` then uses the bound canonical skill paths in the fragment,
and adds `bindings` (file, host label, how it was selected), `pathOrigins` (JSON pointer →
`manifest` or `bindings:<file>#<host>`) and `targetHostCheck` to its JSON, plus one text line.
The bindings host label (which binding set resolved the paths) and the independent `--host`
target-machine check are reported separately and are never equated. Without bindings the output
has no binding fields (tested).

## Limits

- The Hermes semantics are bounded to v1.0.4 source. Other versions are reported as `unqualified`.
  A packaged install stamp takes precedence over package metadata. Point `--runtime` at the stamp's
  directory when the package stores it separately. Channel and commit builds keep their stamped
  identities. Qualification requires the install stamp to name the tested release commit. Package metadata alone
  can report a version, while modified or differently built revisions remain unqualified. A source checkout with only a `0.0.0` placeholder and no usable stamp reports an unknown
  version.
- MCP selections are not rendered for Hermes or Orca in this slice, and the targets' MCP config is
  not inspected.
- `platform_disabled` is reported per messaging platform. The CLI discovery context has none.
- Orca behaviour is unverified locally.
- `--host` checks the machine hprof runs on; remote targets are not supported.
