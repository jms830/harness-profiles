# T3 Code adapter (`hprof t3-pi`)

hprof can serve every canonical profile as a Pi provider in unchanged T3 Code. T3 keeps its own Pi driver, argv, permission hook, process groups, model selection and Settings UI. hprof prepares a stable facade per profile/variant and, at every launch, resolves the current registered profile.

**Status: ordinary `pi` variant runtime-qualified; Bridge unqualified.** After the source checks, an explicitly authorized `ui-expert/pi` pilot used actual `openai-codex/gpt-6.1-sol` turns in unchanged T3. Read, Supervised denial, native fork, Stop and UI-reconnect continuity passed. A later delegated task through the same row on a newer T3 nightly also returned its marker. Preparation therefore reports `pi` rows as runtime-qualified, and marks one creatable when its facade is installed exactly. `claude-bridge` rows keep `live-pilot-unexecuted` and the managed-policy gate. See the [pilot evidence and limits](t3-pi-acceptance.md#authorized-ordinary-pi-pilot).

## Commands

```text
hprof t3-pi PROFILE VARIANT -- PI_ARGV...        # facade exec target; not for interactive use
hprof t3-pi-prepare --variant pi|claude-bridge|all [--profile ID] --json
hprof t3-pi-prepare --variant ... [--profile ID] --apply --expect PREVIEW_ID --json
hprof t3-pi-prepare --variant ... [--profile ID] --review FILE --json   # preview only
```

`VARIANT` is `pi` (ordinary) or `claude-bridge`. Preparation writes only hprof-owned facades under `STATE_ROOT/integrations/t3/bin/` and a nonsecret worksheet. It never edits T3 settings. You create T3 rows yourself in T3's Add provider UI.

## What each T3 role runs (variant `pi`)

| T3 argv | Role | Runs |
| --- | --- | --- |
| `--version` | version | the bound Pi version, nothing else |
| `--mode rpc --no-session --offline` | inventory | selected skills and provider modules; no tools, MCP or T3 values |
| `... --no-extensions --no-tools` | capability | skills only; no extension of any kind |
| `--mode rpc [--session F] --extension HOOK [--tools a,b]` | real session | tools, provider modules and selected profile MCP under T3's hook |
| `--mode rpc --offline --no-extensions --no-tools --fork SRC` | CLI fork | an owned copy of SRC in the caller's cwd; no extensions. Without model flags it is file-only: no model catalog, no active model, no provider, and none of the profile's declared environment names. |

Every role uses stock Pi `runRpcMode` through hprof's guarded public SDK host, in the caller's (T3's) cwd. Stdout carries only Pi RPC JSONL. Auth checks and native maintenance commands are refused.

## Real sessions

Before the host starts, and so before any tool exists, hprof checks:

- `T3_PI_RUNTIME_MODE` is one of T3's four modes. A missing or unknown mode is refused. hprof never falls back to the hook's full access.
- `--extension` equals `T3_PI_MCP_EXTENSION_PATH`. Both equal `<T3 base>/caches/pi-t3-mcp-extension.ts`, where the base is `T3CODE_HOME` or `HOME/.t3`. The file is a canonical regular file whose bytes match a reviewed hook rendering for the bound Pi.
- `T3CODE_THREAD_ID` is valid. `T3_MCP_URL` and `T3_MCP_BEARER_TOKEN` come as a pair or not at all.
- Selected profile MCP servers do not collide with T3's `mcp__t3_code__` namespace and do not reference T3 credentials.

hprof loads its own private copy of the reviewed bytes, outside your workspace, and points `T3_PI_MCP_EXTENSION_PATH` at that copy. T3's read-only tool attribution therefore matches. The child environment is hprof's minimal one. Every inherited `T3_*`/`T3CODE_*` value is dropped, even a declared one. A real session gets only the validated values. The MCP token stays in memory and is never written to a host file, plan, log or worksheet.

Sessions live under `STATE_ROOT/integrations/t3/profiles/PROFILE/VARIANT/sessions/`. Each file has one live writer. Resume requires an owned regular file in the same store and cwd, checked again at every switch, even when this writer already holds the lease. Relocating a session to another cwd uses T3's fork.

## Process group

hprof, its SDK host and everything they start stay in T3's process group. That includes the model's `bash` tool, stock RPC `bash`, background jobs and selected stdio MCP servers with their children. T3's group TERM and its KILL about one second later therefore reach all of them. hprof never forwards a signal T3 already sent.

hprof's own cleanup signals a process only by creation identity: its pid plus its `ps` start time, recorded while it was in the group. A recycled pid, even one in the same group, authorizes nothing.

- **Abort or timeout:** kills only that tool's own process tree.
- **MCP server close:** stops the server's tree, including members reparented since it was listed.
- **Normal end (stdin EOF):** after Pi has shut the session down, the host stops its remaining descendants with TERM, then KILL after one second. Background jobs keep running until then. It also stops orphans that started after the host, but only when T3's group belongs to this invocation alone (the hprof launcher leads it). In a shared group those orphans are ambiguous and left alone.
- **After T3 signals the group:** once T3 has sent TERM, HUP or INT, no cleanup sends anything. An outer KILL ends the host with no cleanup; a later launch recovers its stale state.

Start times have one-second granularity, and a short window remains between listing processes and signalling them. This is checked on macOS at those bounds, not an OS-level guarantee.

- The model's `bash` tool is Pi's public bash definition, supplied as an SDK custom tool, so its tool source reads `sdk` instead of `builtin`. T3's hook never auto-approves bash either way.
- Use `${ENV}` references for MCP environment/header substitutions. Native `!command` values are refused on this route.
- MCP OAuth state is private to each invocation, so a server may need a fresh sign-in.

## claude-bridge variant

The variant uses the one declared `pi-claude-bridge` provider module at the reviewed version `0.9.4-hprof-t3.1`. hprof reads only the package metadata, then loads the module through Pi's own extension loader. A generated wrapper calls `createClaudeBridgeExtension` with the five fixed `hprof-t3-v1` options. It loads only when the module has the binding capability and the returned extension has the expected identity. Bridge is never loaded alongside an unbound copy, installed or substituted.

| Role | Behavior |
| --- | --- |
| inventory | the bound Bridge loads; no turn runs |
| capability | Bridge is never loaded. An explicit `claude-bridge` provider is refused, not substituted. |
| CLI fork | Bridge is never loaded. The fork is file-only, so a profile whose only default model is a Bridge model still forks, and no other model is substituted. The source's owner record must carry the identical current context stamp: profile, selected skills with content, module and policy. The target gets the same stamp. An absent or changed stamp is refused with a new-session instruction. An explicit `claude-bridge` model flag is refused. |
| real session | **refused** |

Real Bridge sessions are refused because policy `hprof-t3-v1` must exclude ambient Claude settings and hooks. Claude managed policy settings apply whatever the binding's `settingSources: []` says. This is an external dependency, not an hprof setting. It needs a supported SDK or Bridge control (or a separately reviewed policy decision), then live identity and denied-tool qualification.

## Limits

- Supported envelope: macOS, Node 24+, Pi (tested 1.4.0), and the reviewed T3 hook. Anything else is refused.
- Extensions are trusted code, not sandboxed. The hook supervises tool calls; it is not an OS sandbox.
- A T3 started with `--base-dir` is refused unless `T3CODE_HOME` names that directory. hprof does not trust basenames.
- Skill membership and content are re-resolved at each launch. A running session does not refresh.
- A file-only fork of a source with no thinking-level entry (not one Pi wrote) records level `off`, as Pi does when it has no model.
- Not yet run: cold backend-process restart in the actual app, a live MCP-negative-control, live canonical skill mutations, any Bridge real session/reload/restart, or the rollout of 36 rows.

See [source acceptance and the remaining gates](t3-pi-acceptance.md) for current-artifact evidence and individual A01–A34 status.

## Checks

```text
bun test --timeout 150000 test/effect/t3-real-session.test.ts test/effect/t3-bridge-host.test.ts test/effect/t3-caller-group-identity.test.ts \
  test/effect/t3-ownership-boundary.test.ts test/effect/t3-ownership.test.ts test/effect/t3-host.test.ts
HPROF_OWNERSHIP_MODEL=full bun test --timeout 600000 test/effect/t3-ownership-model.test.ts
bun run typecheck
```
