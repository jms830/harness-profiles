# Phase 12: OMP native positive skill filter (E19; A1–A4, A7, A11–A12)

## Version, provenance and platform

- **Source:** OMP (oh-my-pi) **19.4.1**, tag `v19.4.1` = commit `4d358eb90b1805528527240c7819dfe32edd3263` of the public https://github.com/can1357/oh-my-pi. It was shallow-cloned into `/tmp/hprof-omp/src` for source reading.
- **Executed binary:** `@oh-my-pi/pi-coding-agent@19.4.1` from npm, installed **locally** (not `-g`) into `/tmp/hprof-omp/npm` with a private Bun cache. Lock integrity `sha512-jNxDgRsnDA1WExHatbEsxwvLKWvUR+XFEpCmR1zyLcMHxeTza0JhL+xeQ2AJs7PDf7p8GG22pEPpAs/ewC6jyA==`; prebuilt natives `@oh-my-pi/pi-natives-darwin-arm64@19.4.1`. Its `src/` matches the tag's `packages/coding-agent/src` (`diff -rq`: no differing files, only build-generated assets added or absent). `omp --version` → `omp/19.4.1`.
- **Why not `bun setup`:** the tag's own source build compiles Rust natives and would install toolchains under `~/.rustup`/`~/.cargo`, i.e. global changes.
- **Platform:** darwin-arm64. There was no global install and no change to the real `~/.omp`, `~/.zshrc` or other global config. Every run used a disposable HOME.
- **To reproduce the tests:**
  ```
  bun add --exact @oh-my-pi/pi-coding-agent@19.4.1   # in an empty directory
  HPROF_OMP_BIN=<dir>/node_modules/.bin/omp bun test test/effect/native/omp-native.test.ts
  ```
  The suite skips with a message when no binary is present.

### Requalification: 19.4.8 and 19.4.9 on linux-x64

- **Executed binary:** a contributor's installed `omp` (Bun global, single-file ELF), `omp --version` → `omp/19.4.8` on 2026-12-07 and `omp/19.4.9` on 2026-12-08, Linux x86_64. Unlike the 19.4.1 run, its source was not diffed against the tag.
- **Probe:** `node probes/omp/omp-skills-probe.mjs <omp>` with a disposable HOME, output in [omp-probe-19.4.8-linux-x64.json](omp-probe-19.4.8-linux-x64.json) and [omp-probe-19.4.9-linux-x64.json](omp-probe-19.4.9-linux-x64.json). Skill lists, the exact-name filter, the missing-name case, `--no-skills`, the overlay directory and `omp skill list` match [omp-probe.json](omp-probe.json). The differences are the files OMP writes into its own home (`natives/<version>/…`, no `skill-descriptions.db`, a `run/daemon/launch.claim`), plus platform and version.
- **Tests:** on 19.4.9, `HPROF_OMP_BIN=<omp> bun test test/effect/native/omp-native.test.ts test/effect/native/omp-context.test.ts` passes at this commit. On 19.4.8 the same two files passed with only the gate changed (before the subcommand additions); with the gate left at 19.4.1 the launch cases failed with `OMP_VERSION_UNTESTED`.
- **By-name loading (model request, outside the suite):** `omp -p --mode json --no-session --no-tools --tools=read --skills=ponytail "…read skill://tdd…"` returns `Unknown skill: tdd` / `Available: ponytail`; the same launch without `--skills` loads the skill. Same result on 19.4.8 and 19.4.9.
- **Subcommands:** `cli-commands.ts` at `v19.4.8` (`72d16a4d`) adds `secrets`, `size-bench` and `wm-bench` to the `v19.4.1` table; `v19.4.9` (`67e3ac15`) adds none. OMP dispatches a subcommand even after `--config <file> --skills=…` (`omp --config x.yml --no-skills secrets --help` prints the `secrets` help), so the refuse list must name every one. The aliases `wt`, `q` and `web-search` and the command `search`, present since 19.4.1, were also missing from it.

## Evidence classes

| Claim | Class | Where |
| --- | --- | --- |
| `--skills=` filters startup skills to exact names; a missing name gives 0 skills, exit 0, no warning; `--no-skills` wins over a list; hidden (`hide` / `disable-model-invocation`) granted skills are still offered as commands | **Executed here** (19.4.1 darwin-arm64) | [omp-probe.json](omp-probe.json), `probes/omp/omp-skills-probe.mjs` |
| `--config` overlay with `skills.customDirectories` makes private canonical bundles available to one invocation; the canonical copy wins the bare name over a same-name native skill (native becomes `agent/alpha`) | **Executed here** | probe + `test/effect/native/omp-native.test.ts` |
| User `ignoredSkills` still hides a granted name; user `includeSkills` is overridden by `--skills`; overlay arrays replace wholesale | **Executed here** + source (`main.ts:1656-1659`, `docs/settings.md:171-176`) | probe |
| `omp skill list <dir> --json` honours `PI_CONFIG_FILES` and reports resolved name/baseDir/source/hide; it **creates/opens `agent.db`** in the context it inspects | **Executed here** | probe `list_writes` |
| Real skills are `source: "skill"` in the startup `available_commands_update`; `skill:`-prefixed commands from other sources (`file:skill:fake`) are not skills | **Executed here** + source (`slash-commands/available-commands.ts`) | probe, e2e |
| Same-name precedence: authored > installed, custom dir > provider, else admission order; losers are namespaced `<ns>/<name>` | **Source-read** (`extensibility/skills.ts` `resolveCollision`) + one executed case | — |
| `--skills` also restricts by-name `skill://` loading | **Executed** on linux-x64 at 19.4.8 and 19.4.9 (one model request each, outside the test suite); first reported by an external contributor (Linux x86_64, 2026-12-02) | Requalification section above |
| A fresh `--profile` discovers the shared store but starts without credentials; `--alias` edits `~/.zshrc` | **Attributed** (an external contributor); not exercised here, because hprof never uses either | same |

## Adapter behaviour (manifest v2, `targets.omp`, mode `degraded`)

**Identity.** OMP runs on the **ordinary** context: real HOME and `~/.omp`, default profile, no root variable. There is no `--profile`, no `--alias`, and OMP's SQLite databases are never linked or copied. `OMP_PROFILE` from the invoking shell is not inherited (minimal child environment); this is noted as a limitation.

**Plan.** `nativeContext` (`harness: "omp"`) carries:
- `grants`: frontmatter names;
- `filter`: `--skills=<names>`, or `--no-skills` when nothing is granted, because an empty `--skills=` means no filter;
- the overlay description, the qualification step, the version gate (`omp --version` with a throwaway HOME; untested or unknown is refused), `selection: "degraded"` and limitations.

Requested MCP selection is refused (`OMP_MCP_UNSUPPORTED`). Duplicate granted names are refused (`OMP_GRANT_NAME_DUPLICATE`). Capability: v2 gets `ompV2Capability` (`degraded`, launch); v1 keeps the v0.1 descriptor-only label (plan parity).

**Launch** (`launch/contributor.ts`, `ompContribution`):
1. Generate `<generation>/hprof-omp.yml` with `skills.customDirectories: ["<generation>/skills"]`. The generation's `skills/<id>` links point at canonical bundles, granted only.
2. **Qualify grants by OMP itself before any apply or spawn.** A temporary directory with the same links and an overlay adding `includeSkills = grants` is listed with `omp skill list <cwd> --json` in the launch environment. Every grant must be present, and its realpath must be the canonical bundle. Otherwise the launch is refused with `OMP_GRANT_UNAVAILABLE` (would not load, or a non-canonical copy) or `OMP_QUALIFICATION_FAILED`. This runs at launch, not at plan time, because the listing opens OMP's databases just as the session does.
3. Spawn `omp [prefixArgs] --config <generation>/hprof-omp.yml --skills=<names> <forwarded>`.

Forwarding allowlist: `--model`, `--thinking`, `--mode`, `--session-id` (valued); `--print`/`-p`, `--no-session`, `--offline`, `--no-ui`, `--help`/`-h`, `--version`/`-v`. Everything else is refused, including `--skills`, `--no-skills`, `--profile`, `--alias`, `--config`, `-e`, `--resume`, `--append-system-prompt`, `--system-prompt` and all OMP subcommands.

**Profile prompt.** The profile prompt (`prompt.omp`, else the shared `prompt`) is written to `<generation>/hprof-profile-prompt.md` and passed as `--append-system-prompt <that file>` after the skill filter. Measured on OMP **19.6.1**, linux-x64, installed binary, 2026-12-15, with `omp -p --no-session --no-skills <flags> "<question>"` (one model request per case, outside the test suite). File a holds a marker instruction, file b a second marker, file s a base marker:

| Arguments | Model's answer |
| --- | --- |
| `--append-system-prompt <a>` | marker from a |
| `--append-system-prompt=<a>` | marker from a |
| `--append-system-prompt '<inline text of a>'` | marker from a |
| `--append-system-prompt <a>`, asked whether its prompt also carries tool instructions (read, edit, bash) | marker from a, and yes: OMP's default prompt is still there |
| `--append-system-prompt <a> --append-system-prompt <b>` | marker from b only: the last occurrence wins |
| `--append-system-prompt <path that does not exist>`, asked to quote the line containing the file name | the path itself, exit 0, no warning: a value that is not an existing file is used as text |
| `--system-prompt <s> --append-system-prompt <a>`, and the reverse order | both markers in both orders: `--system-prompt` does not displace the appended text |

So hprof passes exactly one `--append-system-prompt`, and the inventory refuses a forwarded one with a reason. hprof writes the file with the generation before the spawn, so the missing-path case is not reachable from a launch. `--system-prompt` stays outside the forwarding allowlist as before; the last row says it could be passed without losing the profile prompt, which this change does not do. Not measured: versions before 19.6.1, and where the appended text sits relative to OMP's default prompt and context files.

**Fixed session id.** `--session-id <lowercase UUID>` is forwarded unchanged. Measured on OMP **19.6.1**, linux-x64, 2026-12-15, with `omp -p --no-skills --session-id <id> "<question>"` in an empty directory (one model request per case):

| Case | Result |
| --- | --- |
| new id, "remember the word" | exit 0; a session is stored under the id |
| same id again, "which word" | the word: the session is reopened with its history |
| same id again with an `--append-system-prompt` file | the word and the file's marker: the launch-time prompt applies to a reopened session |
| new id with `--skills=ponytail`, then the same id with `--skills=tdd`, each asked for its skill names | `ponytail`, then `tdd`: the launch-time skill filter applies to a reopened session |
| `not-a-uuid`, or an uppercase UUID | exit 1, "is not a lowercase UUID" |
| a new id together with `--no-session` | exit 0 |

So a reopened session runs under the profile as it is at that launch, not as it was when the session started; its earlier turns stay in its history. hprof neither creates nor checks the id. Not measured: a reopened session's by-name skill loading, and `--resume`/`--continue`, which stay refused.

## Tests at this commit

- `test/effect/native/omp-native.test.ts` (real 19.4.1 through `hprof run` / `hprof remove`, synthetic ordinary context, fake closed-port provider, startup update only):
  - exactly `skill:alpha`, `skill:private-one`, with the canonical alpha winning over the native alpha;
  - `skill:fake` reported as a non-skill;
  - an ungranted canonical skill added later never appears;
  - no `~/.omp/profiles` or `.zshrc`;
  - remove leaves the native skills untouched;
  - a grant hidden by user `ignoredSkills` refuses before launch, with no session and no generation;
  - forwarded `--skills=` and requested MCP are refused.
- `test/effect/native/omp-context.test.ts`: filter construction (never `--no-skills` with a list, never profile/alias), gates, overlay text, qualification (missing / non-canonical winner / extra), forwarding refusals.
- **Mutation controls:** dropping the launch-time overlay fails the e2e (fails closed: OMP refuses the missing `--config` file); skipping qualification fails the ignored-grant e2e.

## Not established (stated, not claimed)

- Extensions, MCP, rules and context files are OMP's ordinary behaviour (not curated).
- By-name loading under the filter is measured by hand (it needs a model request); no test covers it.
- Hidden-skill prompt semantics beyond the command list.
- Direct file reads are outside curation.
- Plugin- and registry-installed skill shadows: precedence is source-read only, and qualification still compares realpaths.
- Other OMP versions or platforms: only 19.4.1 on darwin-arm64 and 19.4.8/19.4.9 on linux-x64 are qualified, and every new OMP release is refused until someone reruns the probe and tests.
- Windows.
