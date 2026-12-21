# Evidence map — Effect rewrite (E1–E23, 14 phases / 75 criteria, A1–A12, 45 baseline behaviours)

Status legend: **met** (current code + executed test/receipt at the stated bounds), **bounded** (met at the stated native version/platform only, limits named), **open** (not yet evidenced), **refused-by-design** (an explicit capability refusal is the required behaviour). Test paths are relative to the repository root; `docs/…/x.md` means `docs/implementation/effect-rewrite/x.md`. Current available-platform receipts bind the implementation trees and dependency hashes; see `completion.md` for the fresh one-commit-clone validation and remaining Windows/Linux x64 gaps.

## Phase 1 — inspect a profile through the Effect CLI (E1–E3, E4 read-only, E11, E13)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 1.1 | pinned Effect/Bun compile+run; help/version without I/O | met | `package.json` (effect 4.1.4, @effect/platform-bun 4.1.4, Bun 1.4.5), `scripts/check-runtime.ts`; test/effect/cli/plan.test.ts "help and version" (recording FS proxy, unreadable cwd, mode-000 manifest) |
| 1.2 | typed deterministic stderr errors, explicit JSON, no secrets | met | src/cli/output.ts; plan.test.ts value-safe cases; manifest.test.ts "stable codes and value-safe messages" |
| 1.3 | skills resolve as accepted; read-only plan; supported/unknown context | met | selection.test.ts (13 parity cases incl. YAML), manifest.test.ts 68-mutation differential; compose.test.ts (resolved native context, nothing created) |
| 1.4 | source and cold standalone; explicit self-invocation | met | src/cli/selfInvocation.ts; standalone.test.ts; descriptors.test.ts; `scripts/artifact-smoke.mjs` |

## Phase 2 — Pi native context with shared bindings (E4–E8, E15)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 2.1 | shared by default; overrides/isolated visible; missing/env cases classified | met | src/native/pi/context.ts; compose.test.ts (precedence, isolated, missing, empty `{}` noted); pi-context.test.ts |
| 2.2 | no secret read/copy/hash/log; references preserve updates/permissions/targets on cleanup | met | sdk-host references base paths directly (no link in views); e2e-pi.test.ts and real-pi-artifact.test.ts base snapshots unchanged; shared-identity-lifecycle.test.ts remove leaves base unchanged |
| 2.3 | real storage alias/concurrent/ordinary/rotation through chosen route; counterexample before, absent after | met (Pi 1.4.0) | probes/native-context/auth-lock-probe.mjs (alias LOST incl. vs ordinary; canonical safe); native-context-sdk-host-probe.json (host vs ordinary writer: no loss; alias twin lost); shared-identity-lifecycle.test.ts (in-place under lock, rotation by rename, logout) |
| 2.4 | native fix recorded precisely; supported public route not assumed | met | native-context-stage-a.md (auth-storage.js:50,:91 realpath:false; MCP refresh lockDir); route = public SDK exports with real TUI/RPC/print consumers (native-context-sdk-host-probe.json) |
| 2.5 | distinct profiles inherit catalog/model; overrides win; source settings/MCP do not leak | met | e2e-pi.test.ts (private-settings model over base catalog; base skills/MCP/AGENTS absent); compose.test.ts (allowlisted keys only) |
| 2.6 | logout/refresh/source edits and missing/replaced links documented; removal never deletes shared target | met | shared-identity-lifecycle.md + test; README "Identity" consequences; per-file links refused |

## Phase 3 — curated Pi child with scoped lifetime (E1, E8, E11–E13, E18)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 3.1 | argv/cwd/stdio/status/signals literal; reserved overrides fail before mutation | met | launch.test.ts (8), adapters.test.ts, artifact-smoke (trap/die signal variants) |
| 3.2 | interruption releases owned resources once; native result not masked | met | launch.test.ts interruption cases; views/lifecycle.test.ts lock released once |
| 3.3 | real Pi observations: selected skills, inherited/overridden model, approved provider module despite disabled ambient extensions | met (Pi 1.4.0) | e2e-pi.test.ts; pi-context-native.test.ts (declared provider module incl. session replacement) |
| 3.4 | unknown provider deps actionable; no blanket extensions or silent provider change | met | PI_PROVIDER_MODULE readiness (pi-context.test.ts); host loads declared modules only; after parent audit D3 the host refuses an unresolvable requested default model instead of falling back (pi-model-default.test.ts, real Pi 1.4.0) |
| 3.5 | no sign-in/refresh/model request/global modification during create/inspect | met | all native tests offline with fake providers on closed ports; base snapshots |

## Phase 4 — MCP selection and native auth context (E9–E13)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 4.1 | explicit base/add/exclude; no auto-enable; names/collisions validated | met | pi-mcp.test.ts; manifest-v2.test.ts |
| 4.2 | selected server connects with exposure; excluded/unknown never spawned; empty starts none | met | pi-mcp-native.test.ts (marker fixtures, 3 routes); real-pi-artifact.test.ts |
| 4.3 | literal command/args/cwd/transport/exposure/env refs; no plan-time evaluation or connection | met | pi-mcp.test.ts render tests; compose.test.ts (plan starts nothing) |
| 4.4 | no whole mcp.json/settings link; secret literals refused | met | MCP_SECRET_LITERAL for every definition (manifest-v2.test.ts, artifact smoke) |
| 4.5 | mcp-auth.json name+URL keying and refresh locks tested separately; shared auth grants no unselected tools | bounded | mcp-native-evidence.md (alias storage loss + unserialized refresh lock; canonical serialized); pi-mcp-native.test.ts excluded-with-credentials 0 requests; sdk-host MCP OAuth is **private** (shared not public in Pi 1.4 — refused-by-design) |
| 4.6 | project/global discovery and replacement MCP extensions cannot bypass silently; unsupported strict behaviour explicit | bounded | generated loadConfig replaces base/project readers (pi-mcp-native.test.ts incl. `--approve`); declared extensions can register servers → explicit "declared extensions are trusted" limitation |

## Phase 5 — owned view transactions and recovery (E5, E7, E12–E13, E17)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 5.1 | ownership/stale-plan/drift/link-parent/no-copy/writer-exclusion/interrupted/B1 regressions | met | views.test.ts (16, ported from v0.1), baseline-map.md; after parent audit D4 receipt/journal paths are validated at decode (views/containment.test.ts: remove/recover could delete outside files via crafted generation ids or native entry keys before the fix) |
| 5.2 | fail/cancel between steps recoverable; interruption policy explicit | met | views/lifecycle.test.ts (interrupt lands after the journaled group; negative control) ; src/views/transactions.ts header |
| 5.3 | skills/MCP removal preserves auth/model bindings and sessions; rotation not drift | met | native-links.test.ts (Codex link owned by reference; replaced link refused); lifecycle rotation test |
| 5.4 | Windows file links vs junctions tested separately; no copy fallback | open (no Windows runner) / no-copy met | views.test.ts link denial; Windows execution unavailable |
| 5.5 | modelled interleavings at stated bounds, broken guard + failing real-code twin | met (bounded) | views/lock-model.test.ts (2194/7878/422 states; no-re-read and no-gate counterexamples; twin) |

## Phase 6 — CLI and shared command contracts (E1–E3, E11, E16–E17)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 6.1 | one registry; help/version/arity/unknown before domain I/O | met | src/cli/app.ts; plan.test.ts; readonly.test.ts |
| 6.2 | native args after first `--` verbatim; protocol stdout clean | met | launch.test.ts; e2e-pi.test.ts parses stdout as pure RPC JSON |
| 6.3 | read-only previews run no helpers/extensions/MCP/installers; value-safe errors | met | compose/report/render tests (no spawn markers); render-diff.md (never runs `hermes --version`) |
| 6.4 | descriptors execute source/standalone after relocation | met | descriptors.test.ts (sandbox-exec denies repo reads); artifact smoke |
| 6.5 | legacy transition tested; library runtime ownership documented | met | legacy-transition.test.ts + legacy-transition.md; src/index.ts + library.test.ts |

## Phase 7 — other harnesses (E4, E6, E9–E10, E14–E15, E18)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 7.1 | Claude file/keychain/profile store distinguished; no new namespace called inherited; overlays/model verified | bounded (2.1.74/2.1.178/2.1.333, macOS) | native-identity-phase7.md, -wiring.md, claude-codex-native.test.ts (fake `security`, ordinary item) |
| 7.2 | Codex file/keyring/auto distinguished; no whole-config MCP leak | bounded (0.171.0) | same docs; claude-codex-native.test.ts; claude-codex-mcp-native.test.ts |
| 7.3 | each claimed adapter: disposable native-store conformance + launch/resource checks at version | bounded | real binaries via `hprof run`; keychain contents never touched (fake `security`), so real keychain behaviour is source/observation-level |
| 7.4 | Antigravity/Hermes/OMP gaps accurate; no fabricated files | met | docs/adapters.md (Antigravity unsupported; Hermes render-only; OMP qualified only at 19.4.1 per Phase 12) |
| 7.5 | no Orca persona/skill-folder/T3/credential changes | met | render-diff.md (read-only; real folders never replaced) |

## Phase 8 — trial drafts and migration (E13, E15–E17)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 8.1 | scoped one-session draft trial; cleanup preserves identity/unexpected state | met | launch/trial.test.ts (incl. real Pi v2 shared trial) |
| 8.2 | existing private auth/links/choices never overwritten by new default | met | migrate.test.ts |
| 8.3 | migration previews exact changes; apply changes only those; cutback without credential bytes | met | migrate.test.ts (preview id, new-file only, v1 untouched) |
| 8.4 | no tokens/secret diffs/skill copies/ledger edits | met | migrate.test.ts output checks |

## Phase 9 — qualify artifacts and targets (E3, E8, E11–E12, E17–E18)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 9.1 | baseline + new cases under declared runtimes; no mislabeled runner; no dropped assertions | met | `bun run test` (Bun 1.4.5, `scripts/check-runtime.ts`); baseline-map.md + `scripts/check-baseline-map.ts` (45 → 62, re-verified from git 024405c); v0.1 oracles load from git (test/fixtures/legacy/v01.ts) |
| 9.2 | compiled cold/renamed/source-absent artifact covers self-invocation, YAML, shared bindings/preferences, MCP, recovery, stdio/status/interruption, normal-session noninterference | met (macOS arm64 host; Linux arm64 container for the native-free subset) | scripts/artifact-smoke.mjs (14 checks, including private-state ownership refusal), artifacts/{darwin-arm64,linux-arm64,linux-arm64-musl}.json (13/13 each at 008a105); test/effect/artifact/real-pi-artifact.test.ts; test/effect/artifact/adapters-artifact.test.ts (OMP/Claude/Codex, `--bindings`) |
| 9.3 | poison .env/.env.local/bunfig cannot alter policy; inherited env works; no runtime acquisition | met | artifact smoke + negative control (artifact built without autoload flags fails); adapters-artifact.md (version probe moved out of the invoking cwd after a poison marker caught it) |
| 9.4 | real Pi resource/default/provider/MCP checks with synthetic contexts; no fabricated model response | met | e2e-pi.test.ts, real-pi-artifact.test.ts, pi-context-native.test.ts, pi-mcp-native.test.ts (no prompt sent) |
| 9.5 | Windows and each claimed CPU/libc target have receipts; unavailable runners stated | **open (Windows, x64)** | executed: macOS arm64 host, Linux arm64 glibc container, and Linux arm64 **musl** (alpine:3.22, artifacts/linux-arm64-musl.json, 13/13 at 008a105); x64 attempted only under QEMU user-mode emulation, where Bun itself segfaults (blocked, not a result); `.github/workflows/test.yml` is configured, not executed; Linux arm64 binary cross-compiled with the pinned Bun (official runtime fetched) and **run** in the container |
| 9.6 | archive/notices/version/checksums identify the tested program | met | scripts/package.ts (BUILD.json commit/dirty/bun/deps/binary sha256, NOTICES.md, SHA256SUMS); receipts record binary and archive sha256 at the receipt commit |

## Phase 10 — cutover and audit (E1–E23, A1–A12)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 10.1 | typed Effects/services, scoped ownership, pure logic pure; no giant wrapper/runtime-per-method/duplicate registry | met (original independent audit) | [parent-audit.md](parent-audit.md); single `src/main.ts` runtime edge; `src/index.ts` creates no runtime (library.test.ts); old Commander-free JS removed in b6fc0d5 |
| 10.2 | every E requirement and retained/changed v0.1 contract mapped to current evidence; new features newly verified | met | this map + baseline-map.md + legacy-transition.md |
| 10.3 | one bounded independent review on requirement/correctness defects | see completion.md | — |
| 10.4 | existing profiles untouched or migrated explicitly; guidance and matrix correct; no waived critical auth issue | met | migrate.test.ts; docs/adapters.md; per-file Pi links refused rather than waived |
| 10.5 | small verified local commits; final audit record; no push/PR/merge/credential migration | met | git log; completion.md; [publication boundary](../../publication.md) (private operator/session trails are not published) |

## Phase 11 — portable grants through local bindings (E13, E16, E22–E23)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 11.1 | same grants resolve against two binding sets; canonical paths and origin visible | met (deterministic fixtures on macOS) | test/effect/bindings/bindings.test.ts; bindings.md |
| 11.2 | missing/ambiguous/wrong-host bindings fail before writes/startup; checks run after resolution | met | bindings.test.ts refusals via plan/apply/run; artifact smoke wrong-host |
| 11.3 | no sync/copy/ledger/HOME rewrite/second grant authority | met | strict bindings schema (BINDINGS_INVALID for grant/MCP/version keys) |
| 11.4 | existing machine-local manifests usable or precisely migrated without touching private files | met | unchanged plans/ids without bindings; `migrate --split-bindings` new files only |
| 11.5 | plans/descriptors/exports name the target context; binding tests distinguished from unexecuted OS coverage | met | pathOrigins; descriptors carry `--bindings`; render shows origins (ca017b5); bindings.md coverage boundary |

## Phase 12 — OMP native positive skill filter (E4, E11, E14, E19, E22–E23)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 12.1 | exact-name and empty/missing cases via startup available_commands_update; missing grants refused | bounded (19.4.1 darwin-arm64; 19.4.8 and 19.4.9 linux-x64) | omp-native.test.ts, omp-probe.json, omp-probe-19.4.8-linux-x64.json, omp-probe-19.4.9-linux-x64.json |
| 12.2 | never --no-skills with a list, --alias, fresh profile for curation, or DB link/copy | met | src/native/omp; forwarded `--skills/--no-skills/--profile/--alias/--config` refused; tests assert no ~/.omp/profiles |
| 12.3 | selected canonical candidates available incl. private sources; shadows → explicit winner or refusal | bounded | `--config` overlay customDirectories + launch-time `omp skill list` realpath qualification (OMP_GRANT_UNAVAILABLE); plugin/registry precedence source-read only |
| 12.4 | listed/by-name/hidden and ignoredSkills/includeSkills qualified; non-skill `skill:` excluded | bounded | omp.md; report-adapters.md; by-name `skill://` loading executed by hand on linux-x64 at 19.4.8 and 19.4.9 (model request, no test) |
| 12.5 | ungranted source skill does not expand discovery; supporting files canonical; no access-control claim | met | omp-native.test.ts ungranted-stays-out case |
| 12.6 | skill/MCP/extension/auth independent; unsupported MCP fails explicitly | met | OMP_MCP_UNSUPPORTED; docs/adapters.md |
| 12.7 | argv/cwd/stdio/status and artifact self-invocation without model/auth requests; external evidence attributed | met (bounded) | adapters-artifact.test.ts; omp.md attribution section |

## Phase 13 — native render/diff for existing bots (E9–E11, E14, E20, E22–E23)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 13.1 | identifies host/path/runtime/version; no writes/profiles/clones/restarts/helpers/MCP | met | hermes-render.test.ts, orca-render.test.ts no-write snapshots; render-diff.md |
| 13.2 | Hermes single-skill mounts; precedence/hides/curator; strict refused; whole-store negative control | bounded (Hermes v1.0.4 source and CLI fixtures; pinned native checks require the matching local checkout) | hermes-render.test.ts |
| 13.3 | Orca real folders/personas preserved; unknown bindings not invented | bounded (no local Orca; prior external observation) | orca-render.test.ts |
| 13.4 | independent exports without hprof/state; dependent descriptors labelled | met | render fragments use canonical paths only; docs/adapters.md "Exports" |
| 13.5 | non-secret semantic diff; omitted/unknown reported; no live-reload claim | met | planted-secret tests in hermes/orca render tests |
| 13.6 | deterministic no-write; unavailable/wrong-host/unrepresentable refusals | met | RENDER_* refusal tests |

## Phase 14 — drafts and effective observations (E13, E17, E21–E23)

| # | Criterion | Status | Evidence |
|---|---|---|---|
| 14.1 | advisory authoring destination; agent-created draft ungranted and queued | met (advisory; no native authoring control) | reporting/phase14.test.ts |
| 14.2 | no hub/copy/promotion/ranking/db/daemon | met | src/reporting/drafts.ts (read-only; `git --no-optional-locks` after parent audit D2 found plain `git status` refreshing the draft root's index), phase14.test.ts tree snapshots + "never writes the draft root's Git metadata" |
| 14.3 | candidates/bindings, known shadows/hides, unknown precedence honest | met for Pi; degraded adapters report unknown | phase14.test.ts; src/reporting/effective.ts `nativeShadowing` |
| 14.4 | change observation via owned receipts with scope; grants survive updates; removed grants fail before launch | met | phase14.test.ts change test |
| 14.5 | selected/expected-listed/loadable/observed counts; no token claims | met for Pi (observed via real get_commands in e2e-pi.test.ts A12) | phase14.test.ts; e2e-pi.test.ts |
| 14.6 | supporting files untouched; A1–A12 concrete evidence | met | phase14.test.ts supporting-file check; A-matrix below |

## A1–A12 (feedback acceptance, Option A for A9)

| Case | Status | Evidence / justified refusal |
|---|---|---|
| A1 curated launch exposes only grants | met for Pi strict, OMP exact filter (bounded); degraded for Claude/Codex (labelled) | e2e-pi, omp-native, claude-codex-native; Hermes whole-store mount is a render negative control |
| A2 duplicate names need an explicit winner | met | SKILL_AMBIGUOUS without binding (selection.test.ts); report candidates; OMP qualification refuses non-canonical winners |
| A3 native shadows/hides reported | met for Pi/OMP/Claude v2; unknown stated for Codex/built-ins | report nativeShadowing; hermes-render shadowed-by-local |
| A4 private sources grantable without ordinary exposure | met | canonical links only in owned generations/overlays; no links into ordinary discovery roots; not filesystem denial (stated) |
| A5 authoring destination + draft review | met (advisory) | phase14.test.ts drafts queue; instructions advisory text |
| A6 source updates keep grants; changes visible with scope | met | phase14.test.ts change test (SKILL.md scope stated) |
| A7 missing references fail before launch | met | SKILL_MISSING before run; OMP silent-miss refused (OMP_GRANT_UNAVAILABLE) |
| A8 long-running bots: render/diff, no lifecycle ownership | met (Hermes 1.0.4 bounded; Orca prior observation) | hermes-render/orca-render tests; render-diff.md |
| A9 Option A: preexisting profiles and independent exports survive hprof removal | met | hprof never writes pre-existing native profiles (render no-write, inspect-pi read-only); render fragments use canonical paths only; runner descriptors labelled dependent |
| A10 multi-host bindings, explicit host | met (deterministic; not executed on other OSes) | bindings.test.ts; render target host check |
| A11 complete bundles, no sanitizing | met | directory links to whole canonical bundles; phase14 supporting-file check; no content filtering anywhere |
| A12 counts: selected/listed/loadable/observed distinct; no token claims | met for Pi/OMP/Claude; Codex unknown | phase14.test.ts; e2e-pi A12 test; adapters-native report test |

## E1–E23 summary

| Req | Primary evidence |
|---|---|
| E1 idiomatic Effect | src/** (Schema decoding, tagged errors, services/layers, scoped lock/child); one runtime edge |
| E2 deep modules, pure selection | src/domain/skills.ts pure helpers; views/launch/native modules |
| E3 pinned Effect/Bun, Effect CLI | package.json, bun.lock, check-runtime; effect/cli registry |
| E4 shared default, visible sources | compose.test.ts; claude/codex/omp contexts |
| E5 stable bindings outside generations | sdk-host direct base paths; Codex owned native link outside generations (native-links.test.ts) |
| E6 Pi auth/models + allowlisted prefs | compose.test.ts; e2e-pi |
| E7 verified shared-auth strategy, canonical locks | auth-lock-probe, sdk-host probe, shared-identity-lifecycle |
| E8 provider modules explicit | pi-context-native.test.ts |
| E9 MCP explicit selection | pi-mcp*, claude-codex-mcp* |
| E10 MCP auth where supported | Pi base-agent-dir shared; sdk-host private (refused-by-design, public API gap) |
| E11 one contract, no-I/O help, `--`, stdio | cli tests, launch tests |
| E12 scoped ownership, journals, B1 | views tests, lock model |
| E13 canonical skills, YAML 2.9 | selection tests; no copies |
| E14 versioned matrix | docs/adapters.md |
| E15 isolated optional, no auto sign-in | compose/claude/codex isolated cases |
| E16 legacy migration | migrate.test.ts, legacy-transition.test.ts, split bindings |
| E17 45 baseline + new tests | baseline-map.md, check:baseline |
| E18 compiled product verification | artifact smoke + receipts; Windows open |
| E19 OMP adapter | Phase 12 rows |
| E20 Hermes/Orca render/diff | Phase 13 rows |
| E21 shared draft queue | Phase 14 rows |
| E22 portable grants + bindings | Phase 11 rows |
| E23 A1–A12 reporting | A-matrix above |
