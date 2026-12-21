# T3 adapter: source acceptance and handoff

## Verdict

Ordinary Pi production source is implemented and checked with synthetic state, real public Pi 1.4.0, and the compiled hprof artifact. The supported Bridge configuration binding, inventory, context inputs and file-only fork are implemented. **Real Bridge sessions remain explicitly refused**: the reviewed binding does not establish exclusion of mandatory Claude managed policy settings. This is not delivery of two working real-session variants or 36 T3 instances.

At the source handoff, no installed profile/module, T3 UI row, provider identity, real provider turn, restart/fork on the actual T3 application, or rollout was qualified. The subsequently authorized single ordinary-Pi pilot is recorded separately below; it does not promote the source accounting into general rollout qualification. Nothing was pushed, published, tagged or merged.

Tested implementation revision: `0b2d04fa8a056e169c774dd3b60eed6306b8cba5`, branch `impl/t3-production`. The source integration retains the independent `enabledModels` preference update from primary `8a34b7a`. This acceptance document is a subsequent documentation-only change, not a new runtime revision.

## Original source-artifact evidence

- Runtime: pinned Bun 1.4.5; Node 24 and public Pi 1.4.0.
- `bun run check:baseline`: all 45 reference-contract cases mapped to 62 current tests.
- `bun run typecheck`: passed.
- `bun run test`: **519 passed, 8 skipped, 0 failed**, 527 tests across 65 files. Seven skips are OMP availability cases, unrelated to this T3 Pi route. The other skip is the larger model, run separately below.
- `bun run build`: standalone artifact built, 467 modules.
- Task-local compiled-artifact harness: **3 passed, 0 failed**, 49 assertions. It exercised standalone self-invocation and version/help, bound Pi version without state, actual prepared facade → compiled hprof → stock RPC, current selection after a manifest change with unchanged facade bytes, real no-MCP tool denial and public session guards, and a cross-cwd Bridge-only file fork with a declared synthetic provider key and no provider substitution or Bridge loading.
- Artifact SHA-256: `efa3c871a4907be39aef76675f8f2c841138033f693e0a0fc11f5f8248447f9f` (`dist/hprof`; local build output, not installed).
- Full ownership model: 3 tests passed, including deliberately broken controls. Production exploration completed with no violation at **1,211,552 states / 3,114,452 transitions** (one crash, fork and restarts) and **4,619,047 states / 12,272,618 transitions** (two crashes, restarts, no fork). Two launchers, two incarnations each, one persistent source plus an optional generated fork target. **Checked at these bounds, not proof.** Same-ID collisions, malformed lease records and symlink swaps are covered by direct regressions, not this model.
- The full model ran at `acc6ba4`; the protocol, public manager/runtime guard and both model files were verified byte-identical at the tested final revision. No result was promoted across a protocol change.
- Separate Bridge source: `717e101` implements the public binding; local `bdbc6e541e87348967c08edcc80e65676b4036de` gives it candidate version `0.9.4-hprof-t3.1`. **472 unit tests and typecheck passed.** No paid integration suite, installation or publication ran.

The local owner proof record contains the phase ledger, logs, compiled harness, artifact digest, source hashes and boundary audit. It is supplied with the handoff; runtime logs and session data are not committed here. Earlier prototype, research and intermediate green results were not substituted for this artifact.

## Initial publication branch validation (`821fc9d`)

The publication tree starts from `main` at `24c1b5f`, retaining its newer cached-model catalog and enabled-model/default-selection behavior. It combines the T3 implementation with the Claude `USER`/Keychain-account fix, qualified 2.1.339 support and opt-in permission defaults. Unrelated older persona/research history and machine-local artifacts are excluded.

- Full combined tree before the final terminal-summary-only change: **527 passed, 8 skipped, 0 failed** across 66 files. Seven skips require OMP; the other is the separately checked ownership model. Runtime pin, baseline map, typecheck and build passed.
- After the terminal-summary change: **6 public CLI tests** passed, including a real pseudo-terminal, absence of red warning output and clean print/JSON output. **2 compiled/native checks** passed, including the actual 2.1.339 model-facing skill catalog. Typecheck and rebuild passed. The full suite was not rerun for that UI-only delta.
- Final combined compiled T3 artifact: **3 passed, 49 assertions**. This checks facade/self-invocation and current selection, real public session guards/no-MCP denial, and provider-free Bridge file-only cross-cwd fork against this tree's binary.
- Final combined artifact SHA-256: `7f022f21dd4467e213763eb5a04b2ada240d8f1e71bd82ebfe97877d0eb95261`.
- All four ownership protocol/guard/model files remain byte-identical to the original bounded-model evidence below. Those results are not a wider or newly executed model check.

A subsequent Claude compatibility update accepts version 2.0.0+ instead of exact release pins and carries the profile controls forward from 2.1.333. It passed 25 focused unit/CLI tests, 2 real-native checks, 2 compiled/native checks, typecheck, baseline mapping and rebuild. Those future-version fixtures test eligibility, not actual unreleased binaries; the larger suite above was not rerun for that focused delta. Other adapters and the Bridge policy gate are unchanged.

The actual T3 pilot below used the original artifact, not this combined build. Do not promote its live receipt into whole-application qualification of this tree. No T3 source/settings/database or installed Pi/Bridge source was changed; no new rollout or Bridge real session ran.

## Authorized ordinary-Pi pilot

The operator subsequently authorized applying exactly one `ui-expert/pi` facade, one new native Settings UI row, and actual `openai-codex/gpt-6.1-sol` turns, without a spending cap. The operator created the row; the agent inspected/adopted it, rather than creating a duplicate. Its driver was Pi, its binary was the prepared absolute facade and its launch arguments were empty. T3 source, driver, settings files and database were not patched.

The pilot ran on 2026-12-08 in an isolated scratch Git project on T3 **0.1.15-nightly.20261207.5864**, installed Pi **1.4.0**, with Supervised permissions and low thinking. The unchanged compiled hprof digest above was reverified. Evidence is task-private: nonsecret UI field acknowledgment, filtered hprof-owned session/host records and the pilot receipt; no real transcript or credential data is committed here.

- **Actual provider/read/cwd:** native UI showed the selected profile instance and exact model. The assistant read a relative README and returned its unique marker. Its hprof session header named the scratch cwd; all actual assistant responses in the original and forked hprof sessions recorded `openai-codex/gpt-6.1-sol`. The constructor's initial `gpt-6-luna` model-change record preceded T3's `set_model`; no assistant turn used it.
- **Resources:** the current hprof host configuration contained the nine selected skill paths. The fork's response listed the eight model-invocable names; the remaining skill with `disable-model-invocation: true` in its frontmatter correctly stayed absent.
- **Supervised denial:** a disposable sentinel-writing bash request produced the native approval UI. Decline yielded `bash was declined in T3 Code.`, an error tool result and `DENIAL_RESPECTED`; the sentinel did not exist.
- **Native fork:** Fork from this response created a separate thread. At its first prompt, a distinct hprof-owned session file appeared with the original file as `parentSession`, the same cwd, inherited marker/denial context and the exact requested model.
- **Stop:** a separately approved bounded bash command wrote a start marker and entered sleep. Both its shell and sleep PIDs were observed running. Native Stop generation produced `Command aborted` and Stopped by user; both observed PIDs were gone and the completion file was absent.
- **UI reconnect/continuation:** after a successful page reload, the same fork retained the model and Supervised mode. A new no-tool turn returned the earlier marker and a continuity acknowledgment, without retrying the stopped command. This is **not** a cold backend-process restart test.
- **Repeat review:** the one-row, operator-transcribed acknowledgment preview returned one no-op and zero creates/conflicts; the facade was unchanged. This was not a complete audit of other provider rows. The compiler's conservative runtime qualification flag was not changed or treated as a rollout approval.

Scratch `.omx` artifacts included a title-task record containing the pilot thread title, consistent with the unchanged application's title helper. That helper's model was not established; the exact-model assertion above covers actual persisted hprof assistant responses, not all internal application helpers. Runtime artifacts were preserved and not committed. No old provider row, default or legacy thread was edited by the agent.

**Delegated-task rerun (2026-12-17).** T3 **0.1.17-nightly.20261215** shipped a new Pi permission hook, and hprof refused it as unreviewed until the hook was pinned (`T3_SUPERVISION_HOOK_UNKNOWN`). With the pinned hook, a real delegated task through the same `ui-expert/pi` row started and returned its marker. On this evidence the ordinary `pi` variant's runtime qualification flag was set: preparation no longer reports `live-pilot-unexecuted` for `pi` rows, and a `pi` row is creatable once its facade is installed exactly. `claude-bridge` rows keep both of their blockers.

**Still untested live:** cold backend-process restart/resume, MCP-specific negative control, canonical skill membership/content changes, full registry/36-row rollout and all real Bridge sessions. No safe native UI control for cold restart was found; no backend process was killed or private API used to manufacture that result. The Bridge policy refusal remains unchanged. The A01–A34 section below continues to describe source evidence, not blanket live acceptance.

## Binding requirements → production seams

- Commands/literal launch/preparation: `src/cli/t3.ts`, `src/integrations/t3/{roles,facade,prepare}.ts`; facade exec replacement, not a shell prefix. No ordinary forwarding allowlist was widened.
- Current registration/profile selection: `src/cli/registered-selection.ts`, `src/integrations/t3/registered.ts`, ordinary resolver and `composePi`; selected paths/models are not frozen in the facade.
- Public SDK host: `src/native/pi/session-host.ts`, `src/integrations/t3/host.ts`; stock `runRpcMode`, managed explicit resources/settings, startup validation, public manager/runtime proxies, early cancellation gates, setup-error rebinding, import refusal. No private Pi fields or copied RPC protocol.
- Persistence/lifetime: `src/integrations/t3/ownership.ts`, adapter-only helpers in `src/launch/lifetime.ts`; persistent profile/variant stores, per-file leases, invocation-private roots, caller cwd/group, native status, safe recovery. Ordinary launch behavior is unchanged.
- Permission/environment/MCP: `src/integrations/t3/supervision.ts`, reviewed public hook fixture, `src/native/pi/mcp.ts`; fail-closed mode/provenance/version, private hook and matching attribution path, selected nonconflicting MCP, memory-only T3 credentials, role-specific environment. File-only helpers inherit no custom provider/target/MCP environment; other roles retain their declared names.
- Bridge: `src/integrations/t3/{bridge,bridge-context}.ts`, supported factory in the separate Bridge source. Metadata first, capability/factory/identity checked through Pi's public loader; exact reviewed candidate version; no unbound/ordinary Bridge injection. Real-session policy gate is not bypassed.
- Native UI worksheet: `src/integrations/t3/worksheet.ts`; logical identity separate from acknowledged actual T3 IDs, explicit adoption, conflicts, per-row interruption, exact-owned rollback/orphans review only. No settings client, automatic upsert/removal or CAS claim.

## A01–A34 accounting

“Source pass” means the indicated synthetic/public-SDK behavior, not installed T3/provider qualification. “Partial/blocked” is deliberately not a pass for the missing part.

- **A01 — source pass.** Bound Pi version only, no apply/auth/Bridge activation; `t3-prepare.test.ts` and compiled facade proof. The ordinary `hprof --version` format is distinct and unchanged.
- **A02 — source pass.** Pinned T3 argv/role fixtures; `t3-roles.test.ts`.
- **A03 — source pass.** Literal spaces, quotes, Unicode/metacharacters and exec argv/status/group; `t3-roles.test.ts`, `t3-prepare.test.ts`.
- **A04 — source pass.** Conflicting, unknown and unsafe roles/resources/delimiters refused before activation; `t3-roles.test.ts`.
- **A05 — source pass.** Native maintenance refused; auth check explicitly unsupported without refresh/write; `t3-roles.test.ts`, `t3-prepare.test.ts`.
- **A06 — source pass.** Production host and correlated stock JSONL using synthetic catalogs; `t3-host.test.ts`, compiled proof.
- **A07 — source pass, not authentication.** Inventory includes selected modules; actual candidate Bridge inventory loads without duplicate dev Pi peers; `t3-host.test.ts`, `t3-bridge-host.test.ts`.
- **A08 — source pass.** Extension-disabled resources/tools and unavailable Bridge limitation; `t3-host.test.ts`, `t3-bridge-host.test.ts`. Internal mandatory host guards remain; no provider/profile/builtin/T3 resource module is loaded by capability.
- **A09 — source pass.** Caller worktree cwd, not manifest cwd; `t3-host.test.ts`, `t3-real-session.test.ts`, compiled proof.
- **A10 — ordinary source pass.** Persistent restart/resume and public new/switch/setup/binding behavior, including same-ID refusal recovery; `t3-ownership.test.ts`, `t3-ownership-boundary.test.ts`, `native/pi-session-host.test.ts`.
- **A11 — source pass.** Owned cross-cwd CLI fork plus RPC fork/state, source preservation; Bridge-only default with no provider/declared-credential activation; `t3-ownership.test.ts`, `t3-bridge-host.test.ts`, compiled proof.
- **A12 — ordinary source pass; real Bridge blocked.** Replacement/reload retain managed resources, settings and permission guards; `native/pi-session-host.test.ts`, `t3-real-session.test.ts`. No real Bridge reload is claimed.
- **A13 — source pass.** Changed membership applies at next launch without facade regeneration; `t3-host.test.ts`, compiled proof.
- **A14 — source pass.** Changed skill bytes and ordinary resolver refusals; `t3-host.test.ts` plus domain regressions.
- **A15 — partial.** Ordinary probes/two writers on different files coexist, duplicate resume refuses; `t3-ownership.test.ts`. Two qualified real variants cannot be tested while real Bridge is blocked.
- **A16 — ordinary source pass at qualified group scope.** Actual shell/MCP descendants, normal EOF/background/orphan cleanup, outer TERM and one-second KILL; `t3-real-session.test.ts`, `t3-ownership.test.ts`.
- **A17 — ordinary source pass.** Status/signal/EOF/repeated stop, native INT death; same process suites. No graceful cleanup under KILL is promised.
- **A18 — source pass at checked bounds.** Dead-owner recovery, live/foreign/unknown refusal, exact lease formats and process generations; `t3-ownership.test.ts`, `t3-ownership-boundary.test.ts`, `t3-caller-group-identity.test.ts`, bounded model.
- **A19 — ordinary source pass.** Actual reviewed hook denial before effects, without MCP too; `t3-supervision-hook.test.ts`, `t3-real-session.test.ts`, compiled proof.
- **A20 — ordinary source pass.** Workspace-only auto-edit, outside/link refusal and explicit full access; same hook/real-session suites.
- **A21 — source pass.** Missing/invalid mode, missing/tampered/path-mismatched hook and unknown compatibility refuse; `t3-supervision.test.ts`, `t3-real-session.test.ts`.
- **A22 — ordinary source pass.** Selected profile MCP, normalized reserved namespaces, credential-owner conflicts, readonly attribution/lookalikes; `t3-supervision*.test.ts`, `t3-real-session.test.ts`.
- **A23 — source pass for synthetic canaries.** Current versus stale/undeclared environment and no accidental token serialization; same suites. This is not a sandbox against trusted code deliberately reading its process environment.
- **A24 — partial.** Exact version/capability/factory/load-time binding checks and unavailable Bridge refusal pass; `t3-bridge.test.ts`, `t3-bridge-host.test.ts`. Real Bridge startup remains refused by policy.
- **A25 — source pass.** Qualified Darwin/Node24/Pi1.4/hook envelope and bounded refusal otherwise; preparation, role, supervision and loader suites. No repair/install fallback.
- **A26 — ordinary source pass.** Startup/CLI/RPC/extension/public-manager/setup/reload refuse foreign, legacy, other namespace and symlink/hard-link activation; `t3-ownership*.test.ts`, `native/pi-session-host.test.ts`, compiled proof. Import remains unsupported.
- **A27 — source API pass, policy qualification incomplete.** Read-only approved source, no project overlay, private state and every relevant spawn/fallback propagation; Bridge `tests/unit-hprof-binding.mjs` and 472 units. Mandatory managed policy exclusion is not established by this SDK binding.
- **A28 — not authorized/run.** No actual claude-bridge turn, native identity/config-source or denied-tool live qualification. Catalogs/placeholders/faux turns do not count.
- **A29 — partial/blocked.** Context function and actual file-only fork checks reject absent/changed stamps and preserve same context; `t3-bridge-context.test.ts`, `t3-bridge-host.test.ts`. Real Bridge restart/resume/reload/fork qualification remains blocked and unrun; no cache-rebuild claim.
- **A30 — source pass.** Synthetic 18 canonical profiles × two variants, no alias/target duplication, absolute facade/driver pi/empty launchArgs; `t3-worksheet.test.ts`, `t3-prepare.test.ts`. Rows remain UNAPPLIED, not working instances.
- **A31 — synthetic only.** 36 synthetic acknowledged logical/actual mappings and zero-create second review; `t3-worksheet.test.ts`. Actual native UI creation/36-row state is unexecuted.
- **A32 — source pass for reviewed inputs.** Exact no-op, explicit adoption, edits/collisions/ambiguity and fresh acknowledgment conflict refusal; `t3-worksheet.test.ts`. Operator serializes UI edits; no authenticated/CAS guarantee.
- **A33 — synthetic only.** Interruption after every row acknowledgment, no inferred adoption or duplicate creates; `t3-worksheet.test.ts`. Does not prove actual UI creation.
- **A34 — source pass for review semantics.** Exact new acknowledged IDs only in review-only orphan/rollback output; no automatic default/thread/legacy migration; `t3-worksheet.test.ts`. No live rollback/removal was performed.

All named test files above are under `test/effect/` unless prefixed `Bridge`. Source/compiled checks do not promote planning prototype receipts into production acceptance.

## Follow-up: public SDK policy reporting was tested

After an explicit continuation request, a narrow characterization of Agent SDK **0.3.321** ran the actual public `resolveSettings()` under a virtual filesystem/process/network guard. **13 tests passed**; no real policy/configuration/credential read, native CLI startup, hook/helper execution, provider request or network call was made. Runtime source was not changed.

A reporting API **does exist** and accurately reports present, readable sources with provenance. It cannot authorize startup from an empty result: unreadable/malformed managed inputs collapse to the same public result as absence; the standalone resolver did not read the remote cache in the guarded scenarios; helper output is omitted; MDM is memoized; and no public option binds this snapshot to fresh native startup before hooks. Parent `managedSettings` cannot suppress an existing admin hook. `--bare` suppresses policy hooks but its documented OAuth/Keychain behavior violates the native-identity requirement. Native startup behavior on unreadable policy was not tested or inferred from these resolver results.

This refines the blocker, not a claim that all settings APIs are unavailable. A one-way deny prefilter would not prove absence or lift the gate, so none was added. The missing capability is supported per-spawn enforcement (or equivalent reliable, startup-bound provenance) that preserves native identity. The owner proof record includes `policy-proof/report.md`, its SHA-256 `73bcf8fdead8de63d272a285e24dcd4f7f84cf4e19701e2a7951b78dbba4efaf`, and runnable guarded tests. The SDK bundle was pinned by SHA-256; this result is not a claim about later SDK releases.

## Explicit limits and next gates

- Support is the initial macOS/Node 24+/reviewed-hook envelope (tested on Pi 1.4.0), not whole-app parity with every T3 revision. No T3 source/driver/settings/database change is required or permitted.
- Caller-group orphan sweep is only for an exclusive group led by the hprof launcher or host (T3's arrangement). Shared-group orphans are ambiguous and retained. Direct-PID supervision and Windows are unqualified.
- `ps` process start identity has one-second granularity and a short check/signal race remains. No OS-level proof or arbitrary-extension sandbox is claimed.
- A root missing a verifiable host record and an interrupted takeover gate fail closed; persistent transcripts are never cleanup targets.
- Selected MCP OAuth/state is invocation-local; fresh setup may be needed. Native `!command` MCP values are refused on this route rather than executed through a private resolver.
- Active profile membership is not automatically refreshed/revoked. New launches resolve current state.
- The reviewed Agent SDK exposes settings sources `user`, `project`, `local`; managed policy is a separate higher-priority tier (Agent SDK `sdk.d.ts`: `SettingSource`, `Options.settingSources`, `Options.parentSettings`). The current binding's empty sources do not establish the fixed policy guarantee for that tier. Real Bridge stays unqualified pending a supported exclusion/provenance control and real qualification; do not waive the policy or invent an environment switch.
- The single ordinary-Pi pilot authority and results are recorded above. That permission does not authorize broader facade/module deployment, ordinary rollout or a Bridge pilot/rollout. Pre-existing provider rows, defaults, favorites and legacy threads were not edited. No Bridge enabled-placeholder rows.

The installed Pi/Bridge sources and T3 references were not patched. Installed Bridge retains its original modified lockfile; the candidate is a separate source clone. Original research/Wayfinder evidence and unrelated work were preserved. No private credentials/configuration were inspected/copied and no publishing action ran. The source handoff did not inspect real transcripts or run live turns; the later authorized pilot inspected only its own hprof-managed session records and ran the scoped turns described above.
