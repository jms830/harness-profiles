# Effect rewrite — Phase 1 foundation evidence

Scope: Phase 1 of the Effect rewrite plan (`plans/effect-rewrite.md`, local planning artifact not tracked in Git) (E1–E3, E4 read-only, E11, E13): one read-only `hprof plan` path through a new Effect CLI, from source and as a cold standalone artifact. Integrated into `main` at `53730c1`.

| Commit | Content |
| --- | --- |
| `97c33b9` | Bun 1.4.5 pin (`packageManager`, `engines.bun`, `scripts/check-runtime.ts`); exact devDependencies `effect`/`@effect/platform-bun`/`@effect/platform-node-shared` 4.1.4, `typescript` 6.0.3, `@types/bun` 1.4.5; `bun.lock`; `tsconfig.json` |
| `2087bfa` | `package-lock.json` regenerated (`npm install --package-lock-only`) so v0.1 CI `npm ci` stays valid; `yaml` 2.9.0 remains the only runtime dependency of the npm package |
| `fa5f6c6` | `src/domain/{errors,paths,manifest,skills,plan}.ts`, `test/effect/domain/*` |
| `1aee705` | `src/cli/{app,output,plan,selfInvocation}.ts`, `src/main.ts`, `test/effect/cli/plan.test.ts` |
| `53730c1` | `scripts/build.ts`, `test/effect/cli/standalone.test.ts` |

## Validation receipts (at `53730c1`, macOS arm64, Bun 1.4.5, Node 24.22.2)

- `bun test test/effect`: 35 pass, 0 fail, 369 expect calls (includes one real `bun build --compile`).
- `node scripts/test.js`: 45/45 (v0.1 suite unchanged). Plain `bun test` also runs those files under Bun's `node:test` compatibility (80/80); that is not a Node-equivalence claim.
- `bunx tsc --noEmit`: clean. `bun scripts/check-runtime.ts`: Bun matches pin.
- `npm ci` (temp dir) and `npm run smoke` pass. `smoke` rewrites the receipt `docs/implementation/package.json`; that generated change was restored, not committed.

Not covered here: Windows/Linux runners, other CPU targets, signing, Pi native execution (Phase 1 performs no native launch).

## Installed API evidence (read from `node_modules`, not docs for other versions)

- CLI lives at `effect/cli` (package export `./cli`), not `effect/unstable/cli`: `node_modules/effect/src/cli/index.ts:12-90` exports `Argument`, `CliConfig`, `CliError`, `CliOutput`, `Command`, `Flag`, `GlobalFlag`, `HelpDoc`, …
- `Command.run` / `Command.runWith(command, { version, renderErrors? })`: `effect/src/cli/Command.ts:3392`, `:3618`; required environment `FileSystem | Path | Terminal | ChildProcessSpawner | Stdio`: `Command.ts:407`.
- Built-in global flags Help/Version/Wizard/Completions/LogLevel: `effect/src/cli/GlobalFlag.ts:164-323`; restricted with `CliConfig.layer({ builtIns })` (`effect/src/cli/CliConfig.ts`). Help/version actions run before any handler (`Command.ts` runWith step 5).
- Output goes through `CliOutput.Presenter` (`effect/src/cli/CliOutput.ts:377-446`). Stock `CliError` messages echo user values (`effect/src/cli/CliError.ts:419-560`, e.g. `InvalidValue` prints `"${value}"`), hence the value-safe presenter in `src/cli/output.ts`.
- `BunServices.layer` provides all five CLI services: `@effect/platform-bun/src/BunServices.ts:42`. `BunRuntime.runMain` = shared `NodeRuntime.runMain`, which exits with the error's `Runtime.errorExitCode` and only calls `process.exit` for non-zero codes: `@effect/platform-node-shared/src/NodeRuntime.ts:56-69`, `effect/src/Runtime.ts:399`.
- Schema: `Schema.TaggedError` `effect/src/Schema.ts:18080`; `Schema.makeFilter` `Schema.ts:6804`; decode options `onExcessProperty`/`errors` `effect/src/SchemaAST.ts:519-539`. Issues include the input only with `reportInput: true` (`effect/src/SchemaIssue.ts` `IssueNodeImpl`), so default issues are value-safe.
- `FileSystem.readFileString` decodes with a default `TextDecoder`, which strips a UTF-8 BOM (`effect/src/FileSystem.ts:583-586`); Node `readFileSync(..., "utf8")` keeps it. `src/domain/paths.ts` `decodeUtf8` uses `ignoreBOM: true` to keep fingerprints and JSON parsing identical to v0.1.
- `FileSystem.exists` fails on errors other than NotFound (`FileSystem.ts:574-581`); v0.1 `existsSync` treats every error as absent, so the domain maps all failures to `false` there.
- Stdio args are `process.argv.slice(2)` (`@effect/platform-node-shared/src/NodeStdio.ts:32`), which is correct for both `bun src/main.ts` and compiled executables.
- `bun build --help` (1.4.5) lists `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig`; tsconfig/package.json autoload default off.

## Acceptance evidence

1. **Pinned set compiles and runs; help/version without config/native I/O.** `test/effect/cli/plan.test.ts` wraps FileSystem in a recording proxy: `--help`, `-h`, `--version`, `-v`, `plan --help` and `plan /poison/manifest.json dev --help` make zero FileSystem calls; a control run of `plan` with the same recorder does record calls. A subprocess test runs help/version from an execute-only (unreadable) cwd with a mode-000 manifest argument.
2. **Typed errors, deterministic stderr, explicit JSON, no secret values.** Domain failures render as `hprof: error[CODE]: message` or, with `--json`, one line `{"error":{"tag","code","message"}}` on stderr; stdout stays empty. Exit codes: 1 domain, 2 usage, 70 defect (details withheld). Seven secret-bearing argv forms (`--api-key=…`, positional values, `--json=…`, unknown subcommand) and secret-bearing manifest values never appear in output.
3. **Selection parity, read-only plan, unknown context reported.** `test/effect/domain/manifest.test.ts` runs 68 manifest mutations through v0.1 `validate` and the new Schema: identical accept/reject. For six adapter/mode variants the new plan without `nativeContext`/`id` deep-equals v0.1 `plan`, and the digest of those shared fields equals the v0.1 plan id. `test/effect/domain/selection.test.ts` ports the managed/authored/manual, binding, ambiguity, collision, draft, YAML description and frontmatter cases. No test creates `stateRoot`. `plan.nativeContext` is `unresolvedNativeContext` (`status: "not-yet-resolved"`, auth/model source `unknown`, `credentialContent: "not opened"`).
4. **Source and cold standalone; explicit self-invocation.** `test/effect/cli/standalone.test.ts` builds with `scripts/build.ts`, copies the binary under a new name to a second temp dir, deletes the build dir and runs from an unrelated cwd with `{PATH:/usr/bin:/bin, HOME:<tmp>}`: `--version`, `--help`, fixture `plan --json` with YAML aliases, a frontmatter failure, and `self-invocation` = `{kind:"standalone", executable:<relocated path>, args:[]}`, which is then re-executed. Mode comes from the build-time `--define HPROF_STANDALONE=true`; no `/$bunfs` path inspection.

## Negative controls (run manually against the real build)

- Built without `--define HPROF_STANDALONE=true`: `self-invocation` reports `{"kind":"source", …, "args":["/$bunfs/main.ts"]}`, so the standalone assertion fails.
- Built without `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`: a `bunfig.toml` preload in the cwd prints `POISON-PRELOADED` before `--version`; the test's exact-stdout assertions would fail.
- The in-process help test's recorder is shown to observe FileSystem use on a real `plan` call.

## Deviations and notes

a. A binding whose `source` names an inherited `Object.prototype` key (e.g. `"toString"`) was accepted by v0.1 `validate` and later crashed in resolution; it is now rejected (`Object.hasOwn`). The differential test lists it as the only intended difference.
b. `DRAFT_NOT_GRANTABLE` is unreachable given the preceding layout and resource-containment checks (as in v0.1); it is kept for parity.
c. Pure path rules use `node:path` rather than the Effect `Path` service; they are pure functions and match v0.1 semantics. Filesystem access goes through the supplied `FileSystem` service.
d. Schema decoding returns Struct fields in schema order, so `settings.pi` keys appear in canonical order rather than the user's order; plan ids can differ from v0.1 only when Pi preference keys were written in a different order.
e. Usage errors print the command help plus `hprof: error[USAGE]: …` to stderr; requested help/version go to stdout.

---

# Phase 5 — owned-view transactions (E5, E7, E12, E13, E17)

Commits: `ec6bf97` (views + CLI), `46ea929` (interleaving model + real-code twin). Branch rebased on `main` `b694cdd`.

## What was ported

`src/views/` replaces `src/views.js` apply/remove/recover/rollback/withLock/withRecoveryLock over the supplied `FileSystem` service, with the **identical on-disk protocol**: `.lock` and `.lock.takeover` `{pid, host, token}` exclusive creates, `owner.json`, `receipt.json` replaced only via exclusive `receipt.json.next` + rename, `journal.json` kinds apply (`{generation, nativeCreated, nativeHash, receipt}`), `pointer`, `remove`, and the `generations/<planId>/{settings.json, skills/<id>}` layout. Metadata is schema-decoded with unknown fields treated as drift (`VIEW_METADATA_INVALID`), except the lock record, whose takeover comparison is on the exact file text.

- `src/views/host.ts` `ViewHost`: the only host seam beyond `FileSystem` — typed directory links (`junction` on win32; Effect `FileSystem.symlink` has no type argument), `rmdir` (Effect `FileSystem.remove` is `rm`, which refuses directories without `recursive`), lock identity, `kill(pid, 0)` liveness (alive/dead/unknown) and tokens.
- `src/views/lock.ts`: primary lock and takeover gate are `Effect.acquireRelease` resources; release runs once and unlinks only a file still carrying our token (best effort; a leftover lock fails closed). B1 takeover: observe → gate → re-read exact text → host/pid → liveness → unlink → exclusive primary create → drop gate.
- `src/views/transactions.ts`: `applyView(plan, replan)`, `removeView`, `recoverView`, `rollbackView`. The stale-plan check runs an injected `replan` (before and under the lock) so native-context/MCP-augmented plans stay comparable. `plan.generated: [{relative, content}]` lets other modules contribute generation files (single safe name, not `settings.json`/`skills`, unique; written 0600, hashed, drift-checked, removed, cleaned by recover) without editing views code.
- CLI: `hprof apply <manifest> <profile> [agent] [mode]`, `remove|recover|rollback <manifest> <profile> [agent]`, all with `--json`; errors `hprof: error[VIEW_*]: …`. `ViewHost.layer` is provided per command (`Command.provide`), so `src/main.ts` is unchanged.

## Interruption policy (E12)

Each journaled step group — journal write → mkdir/files/links/native settings → receipt staging + rename → journal unlink (apply); journal → pointer receipt → unlink (re-select, rollback); journal → owned deletions → receipt → unlink (remove); the whole journal-resolution branch of recover; and the takeover check→unlink→acquire group — runs under `Effect.uninterruptible`. An interrupt is honoured between groups; a crash or typed failure inside a group leaves the journal for `recover`. Lock acquisition/release are uninterruptible via `acquireRelease`. Views never wait (locks fail fast), so there is no long section that must stay interruptible; native child lifetimes (Phase 3) are outside these groups.

## Tests (`test/effect/views/`)

- `views.test.ts`: all 15 cases of `test/views.test.js` (apply twice/canonical links, dangling-source CLI remove, retargeted links/settings drift/unowned dirs, stale plan + symlink-parent escape + CLI lock conflict, rollback pointer-only, crash after staging, skills-parent retargeting/unowned child, interrupted removal, retargeted generations parent, unowned generation collision, B1 replacement live lock, takeover gate exclusion and release-after-primary, ordinary writer winning + interrupted gate fail-closed, missing-entry tolerance, link denial without copy fallback) plus live/unknown/malformed owner refusal. Faults are injected by supplying modified `FileSystem`/`ViewHost` services; crash cases run `test/effect/views/crash.ts` as a child that `process.exit`s at the injected step (lock + journal left behind as with a kill).
- `lifecycle.test.ts`: lock released exactly once (success and failure) and never a foreign token; an interrupt during the apply step group lands only after commit; generated files; the 3 `test/preferences.test.js` cases (plan/apply/remove/reapply via CLI; the native `run` half of the first case belongs to Phase 3 launch and is not claimed here).
- Receipts at `46ea929`: `bun test test/effect` 65 pass / 0 fail (618 expects); `bunx tsc --noEmit` clean; `node scripts/test.js` 45/45.

## Bounded interleaving check (practice 15)

`test/effect/views/lock-model.ts` models each real filesystem operation of the protocol as one step — recoverer: lstat, pre-gate read, gate create, re-read under gate, liveness, unlink, primary create, gate drop; writer: primary create; both: enter/leave critical, release read, release unlink — plus an optional kill of any actor holding the lock or gate (no finalizers). DFS explores every interleaving from an initial lock left by a dead writer and checks P1 (≤1 live actor in its critical section) and P2 (`.lock` is unlinked only when it holds the unlinker's token or a dead owner's record).

| Configuration | Variant | Result |
| --- | --- | --- |
| R+R+W, ≤1 crash | correct | 2194 states, no violation |
| R+R+R, ≤1 crash | correct | 7878 states, no violation |
| R+W+W, ≤1 crash | correct | 422 states, no violation |
| R+R | no re-read under gate | P2 counterexample (R2 completes takeover after R1's observation; R1 unlinks R2's live lock) |
| R+R | no gate | P2 counterexample |

Checked at these bounds only; not a proof. Abstractions: liveness is stable (no pid reuse), host mismatch is not modelled (it only adds refusals), the critical section is opaque (journal/recovery steps inside it are serialized by P1), and the filesystem is assumed to provide atomic exclusive create/unlink/rename on a local volume.

Real-code twin (`lock-model.test.ts`): R2 runs a full `withRecoveryLock` takeover between R1's pre-gate observation and R1's gate; R1 must fail `VIEW_LOCK_CHANGED` and at most one body runs. Negative control run manually: replacing the re-read guard in `src/views/lock.ts` with `false` makes both this twin and the B1 test in `views.test.ts` fail (R1 succeeds); restored afterwards. A second manual control removed `Effect.uninterruptible` from the apply group and the interruption test failed; restored.

## Phase 5 notes

- Messages keep v0.1 wording with stable `VIEW_*` codes; filesystem failures outside the protocol map to `VIEW_FILE_ACCESS` (reason, operation, path — no contents).
- `recover` of a lock whose owner liveness cannot be determined (`kill` error other than ESRCH) refuses with `VIEW_LOCK_OWNER_UNKNOWN`, as v0.1 did by throwing.
- Windows junction/file-link behaviour and Windows liveness are not executed here (macOS only); the separate Windows receipts in Phase 9 remain required.
- Not yet modelled: native identity attachments (auth/model links in the private root) are Phase 2/native-context work; `nativeEntries` remains `{settings.json}` exactly as v0.1.

---

# Phase 3 — native child lifetime and `hprof run` (E1, E8, E11–E13, E18)

Commits: `5b290bf` (launch module, run command, ported tests), `94b0e63` (descriptor execution), `b8189f1` (views: refuse changed generated files for an existing plan generation). Base `main` `12442f5`.

## Modules

- `src/launch/invocation.ts` (pure, v0.1 `src/launch.js` semantics): `childEnvironment` (minimal platform names + declared names + contribution names; contribution literals cannot override the root variable or `PI_OFFLINE`/`PI_TELEMETRY`), `validateForwarded` (per-adapter allowlists, refused subcommands, flag names only in messages), `checkExecutable` (Windows `.cmd`/`.bat` refusal), `nativeInvocation` (Pi/Claude/Codex argv, win32 path joining). `LaunchContribution {env, envNames, args, replaceBaseArgs?, generated, readiness}` and `defaultContribution` (v0.1 behaviour).
- `src/launch/contributor.ts`: `LaunchContributor` is a `Context.Reference` defaulting to `defaultContribution`. The composition root provides one built from native-context/MCP modules; `contribute(plan, generationDir)` reports unreadiness via `readiness` instead of failing.
- `src/launch/lifetime.ts`: `launchProfile(plan, replan, forwarded, contribution)` checks readiness, forwarded args and the executable before any mutation, then runs `applyView` (contribution files merged into `plan.generated`), takes the writer lock, re-checks `receipt.current === plan.id` and runs the child with `runChild`. `runChild` uses `effect/process` `ChildProcess.make` with literal argv, explicit env (`extendEnv: false`), `shell: false`, inherited stdio, `killSignal: "SIGTERM"`, `forceKillAfter: 5s` and **`detached: false`** — Effect defaults to `detached: true` on POSIX (`effect/src/process/ChildProcess.ts` `detached` docs), which would put an interactive TUI in its own process group. Spawn errors embed the full command line (`@effect/platform-node-shared/src/NodeChildProcessSpawner.ts` `toPlatformError`), so they are reported only as `native launch failed: <reason>`. A signal death surfaces as an `exitCode` failure whose cause names the signal (`NodeChildProcessSpawner.ts` `exitCode`); it is mapped to `{code: null, signal}`.
- Signals: `forwardSignals(pid)` is a scoped resource. While the child runs, SIGINT/SIGTERM/SIGHUP received by hprof are forwarded to the child once per received signal, and the CLI's existing listeners (BunRuntime.runMain installs SIGINT/SIGTERM → fiber interrupt, `@effect/platform-node-shared/src/NodeRuntime.ts:56-79`) are suspended and restored exactly once afterwards. The child decides how to exit; its code is returned verbatim. Effect interruption of a run (not an OS signal) closes the scope: SIGTERM, then SIGKILL after 5s, and each lock is released once.
- `src/cli/run.ts`: `run <manifest> <profile> <agent> <strict|degraded> -- [native...]`. The Effect lexer splits at the first `--` for the whole argv (`effect/src/cli/internal/lexer.ts` `lex`), and a variadic positional would also absorb stray positionals before it, so the handler requires the parsed tail to equal exactly the raw arguments after the first `--` (`Stdio.args`); otherwise it is a usage error (exit 2). Later `--` are preserved. Non-zero native codes become the hprof exit code; a signal death is re-raised on hprof with its listeners removed (exit by the same signal). hprof writes nothing to stdout during a run.

## Tests (`test/effect/launch/`)

- `launch.test.ts`: literal argv/cwd/env names/root/stdio/exit status (17) with a later `--`; the argv contract (stray positional, missing `--`, unseparated flag → usage); the 10 refused flags/subcommands before any state is created; env values absent from plans; credential values and malformed manifests not echoed; sessions of one profile (and of other profiles) run concurrently under per-session leases while apply/remove refuse with `VIEW_IN_USE` and a changed selection cannot launch; a native SIGTERM death stays a SIGTERM at the wrapper; stdin→stdout piping, SIGTERM forwarded (exit 29) and SIGINT forwarded exactly once (`SIGINT x1`, exit 31); refused readiness performs no mutation (contribution code, invalid code → `LAUNCH_NOT_READY`); a contribution replacing the base route with args/env/generated files; Effect interruption kills the child, both locks (apply + run) created and released exactly once, signal listeners restored; a missing executable gives a value-safe `LAUNCH_SPAWN_FAILED` and no leftover lock.
- `adapters.test.ts`: Claude/Codex degraded controls and reference-only skills, strict refusal, injected-config refusal; unsupported adapters cannot run; the Windows literal-array/shim contract (pure, `platform` parameter); the native-run half of preferences #1 (both profiles observe their own `settings.json` preferences, curated keys and private roots; ordinary `.pi/settings.json` unchanged).
- `descriptors.test.ts`: a source-mode `harness … herdr rpc` descriptor executed literally (`--mode rpc --no-session` reach the native); a standalone artifact renamed into another directory, run under macOS `sandbox-exec` denying reads of the whole source tree (control: `bun src/main.ts --version` fails under the same profile), exports `instructions` whose descriptor names the relocated binary and executes it with extra args.
- Receipts at `b8189f1`: `bun test test/effect` 133 pass / 0 fail (1129 expects); `bunx tsc --noEmit` clean; `node scripts/test.js` 45/45.

## Negative controls (run manually, restored)

- Not suspending the CLI's signal listeners: the wrapper-SIGTERM test gets exit 130 (runMain interrupt) instead of the native 29.
- Disabling the new generated-entries guard in `applyView`: re-applying a plan with different generated content returns `unchanged` and the test fails.

## Phase 3 notes and limits

- `b8189f1` closes a contract gap: contribution-generated files are not part of the plan id, so a re-run with changed module content would previously reuse the old generation silently. The existing generation's entries must now match (`VIEW_SETTINGS_CHANGED`, explicit remove/reapply). Alternative for the coordinator: fold a contribution digest into the plan id.
- `process.env` is the default environment source; values never enter plans, receipts or errors.
- POSIX signal tests are skipped on Windows; Windows process-tree termination (`taskkill`) and Ctrl-C behaviour are not executed here.
- `sandbox-exec` is deprecated but present on this macOS; the hidden-source descriptor test is skipped where it is unavailable.
- Real Pi with a real provider/model request was not run (no authorization); all native processes are fixtures.

---

# Phase 8 — scoped draft trial (E13, E15–E17)

Commit: `trial` (`src/adoption/trial.ts`, `src/cli/trial.ts`, `test/effect/launch/trial.test.ts`); migration is the coordinator's `hprof migrate`.

- `trialProfile(manifest, profile, source, draftPath, forwarded)` validates the original plan, its launch readiness (via `LaunchContributor`), the forwarded arguments (with `--no-session` forced), the declared `draftRoot`, the draft's containment/frontmatter and native-name collisions **before any write**. It then writes a disposable manifest at `<stateRoot>/trials/trial-<uuid>/manifest.json` (exclusive, 0600): state under the trial dir, `base: []`, every `draftRoot` removed, the draft admitted as its own source with one explicit binding, the profile's current skills re-bound explicitly, and everything else (including v2 `native` and `mcp`) carried through unchanged. The session runs through `launchProfile`.
- Cleanup is sequenced after the session inside `Effect.uninterruptibleMask`, so it runs once after success, failure or interruption: journaled `removeView`, the view's `receipt.json`/`owner.json`, `rmdir` (ViewHost, never recursive) of the empty directory chain, the manifest only if byte-identical (`TRIAL_MANIFEST_DRIFT` otherwise), then the trial dir. Non-empty directories are preserved and reported as `native/unowned state preserved at <trial dir>` on stderr. v0.1's cleanup would throw if the session failed before apply; the port tolerates missing owned entries.
- Tests: draft + profile skills only, `--no-session`, original manifest/draft bytes unchanged, no view for the real profile; unexpected native `auth.json` preserved while manifest/generation are removed; unsafe path, undeclared draft root, name collision, refused flag and stray positional all fail with no state root created; interruption kills the child and still cleans; **real Pi 1.4.0, manifest v2 shared identity via SDK host**: RPC `get_commands` shows `skill:alpha`, `skill:gamma`, `skill:draft` and not `skill:beta`/`skill:base-skill`, only the selected MCP server spawns, and cleanup preserves Pi's mutable runtime settings; the shared base `models-store.json` is the model cache used by the trial.
- Negative control (manual, restored): running cleanup only after a successful session makes the interruption test fail.
- Receipts: `bun test test/effect` 169 pass / 0 fail (1383 expects); `bunx tsc --noEmit` clean; `node scripts/test.js` 45/45.
