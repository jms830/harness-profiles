# Harness Profiles (`hprof`)

A local TypeScript/Effect CLI, compiled with Bun, that launches native coding harnesses—including **Pi and Claude Code**—with a **curated set of skills and MCP servers** while keeping your **existing native sign-in and model setup**. Ordinary sessions are never changed. Pi supports strict skill selection; qualified Claude Code versions narrow the default model-visible skill catalog to the profile while retaining native sign-in and explicit built-in user commands (details below). No skill installer, second acquisition ledger, skill copies, credential copies, credential broker, MCP proxy or global HOME switching.

## Install

Requires Bun (`>=1.3.0`, see `package.json`). From this checkout:

```sh
bun install --frozen-lockfile
bun run check:runtime && bun run typecheck && bun run test
bun run package            # dist/package/hprof-<version>-<os>-<arch>/{hprof,NOTICES.md,BUILD.json,SHA256SUMS} + .tar.gz
```

Copy the `hprof` binary anywhere on your PATH; it needs neither the source tree nor `node_modules`. It ignores `.env`, `.env.local` and `bunfig.toml` in the directory you run it from. `bun src/main.ts …` runs the same program from source. No npm package is required.

## Set up the `hprof` skill

The [shipped skill](skills/hprof/SKILL.md) teaches your ordinary assistant to inspect installed skills and existing profiles, propose a selection, and apply it only after you approve. The assistant needs `hprof` on its `PATH`. Start with **Claude Code or Pi**; the assistant managing profiles does not have to be the harness you launch.

### Claude Code

Install the creation skill in Claude Code's user skills directory. This uses `~/.claude` by default and respects an existing `CLAUDE_CONFIG_DIR` without changing it. Run once; an existing `hprof` directory is left untouched:

```sh
skill_dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills"
mkdir -p "$skill_dir"
mkdir "$skill_dir/hprof" &&
  hprof assistant-skill > "$skill_dir/hprof/SKILL.md"
```

Start a new ordinary `claude` session and type **`/hprof`**. Claude Code can now discover installed skills and propose/create profiles using the same CLI. Pi is not required to manage or launch Claude-only profiles. This installs instructions, not a Claude plugin, browser or MCP server, and does not change sign-in settings.

### Pi

**Try it once**, without changing your normal skill directories. From this checkout:

```sh
pi --skill "$PWD/skills/hprof"
```

**Make it available in future Pi sessions** by installing the skill in Pi's shared Agent Skills directory. Run this once; it leaves an existing `hprof` skill untouched:

```sh
mkdir -p "$HOME/.agents/skills"
mkdir "$HOME/.agents/skills/hprof" &&
  hprof assistant-skill > "$HOME/.agents/skills/hprof/SKILL.md"
```

Start a new Pi session (or use `/reload`). In Pi, type **`/skill:hprof`** to load it explicitly.

For another assistant that supports `SKILL.md`, save the same `hprof assistant-skill` output as `hprof/SKILL.md` in that assistant's skill directory, then start a new session. Install it in the assistant that *manages* profiles; curated children only need it if you want to manage profiles from there too.

## Analyze, create and launch a profile

**Analyze first.** Try this in your ordinary assistant:

> Use the hprof skill to review my existing profiles and find installed skills for a UI review profile. Suggest what to reuse or change, explain duplicate skill names and any missing dependencies, and don't write anything yet.

**Create with approval.** When you're happy with the selection, ask:

> Create a profile named `ui-expert` with alias `ui-review`, using only the agreed skills. Keep it available across supported harnesses from my current directory. Show me the exact proposal before applying it; don't launch it yet.

**Profiles are harness-independent by default.** New v2 configurations declare Pi, Claude Code, Codex and OMP targets. Leave the profile's optional `agents` field out to use any configured, installed harness; no per-profile approval list or `--allow-degraded` flag is needed. An explicit `agents` map is an optional restriction and mode override, not the normal setup. Older configurations may need missing targets added and a generated Pi-only `agents` restriction removed through `configure`.

The assistant should use `hprof discover --json` (add `--root <directory>` for additional skill directories), then preview `hprof configure <manifest> --proposal <proposal.json> --json`. Check the exact grants and native readiness. After approval, repeat `configure` with `--apply --expect <preview-id>`. Missing or ambiguous skills should be reported, not replaced. If the name already exists, ask for an edit or a separately named variant.

For first-time setup, run `hprof init <manifest> <absolute-state-root> . --shared`. It creates the `default` profile and registers it when no launch default exists. Use `--no-register` to create only the manifest. If you already have a manifest, use it for configuration edits.

- **Pi:** uses strict skill selection. Include the [installed Pi SDK package and Node paths](docs/manifest.md#nativepi-manifest-level-and-per-profile-profile-fields-win) to make its SDK host ready. Leave the base Pi directory unset to use your ordinary Pi context.
- **Claude Code:** on 2.1.333, 2.1.337 and 2.1.339, only profile skills are advertised to the model by default: bundled skills, known built-in plugins and auto-memory are suppressed, and `Skill(doctor)` is denied. Selected native profile skill commands still work. This is not complete native-command isolation: a person can explicitly invoke built-ins such as `/doctor`, and managed policy remains enforced. Older tested versions retain limited curation. See [Claude sign-in and context](#claude-code-sign-in-and-context).
- **Codex:** on tested 0.171.0, selected canonical skill references are supplied in developer instructions; automatic ambient skill catalogs, bundled skills and project `AGENTS.md` injection are disabled. Read selected `SKILL.md` files when relevant. Native discovery/explicit `$skill` invocations and trusted project MCP configuration remain available, so this is not an exact native allowlist. Shared file-store sign-in and inherited model/provider preferences are preserved.
- **Profile prompts (v2):** `profiles.<id>.prompt` appends a profile's own system prompt, as inline text or a file, shared or per harness. Pi, Claude Code and Codex receive it after their default prompt. OMP 19.4.1, 19.4.8, 19.4.9 and 19.6.1 receive the literal profile prompt in place of project or user `APPEND_SYSTEM.md`, while keeping OMP's base prompt. See [the manifest contract](docs/manifest.md#prompt-per-profile).
- **OMP:** uses its implemented limited-curation mode and warns on stderr; native resources may remain discoverable. Missing binaries or an unconfigured Pi SDK do not block other usable targets; hprof does not install harnesses or log you in. OMP requires v2. Hermes/Antigravity remain unsupported for launch. See the [tested versions and identity limits](docs/adapters.md).

**Launch the default profile with `hprof pi`, `hprof claude`, `hprof codex`, or `hprof omp`.** These are built-in shortcuts for `hprof default pi`, `hprof default claude`, `hprof default codex`, and `hprof default omp`. Each uses the registered manifest and still requires the selected harness to be ready.

The first approved `configure --apply` can also register a configuration when no launch default exists. The same preview includes both writes; preview alone changes nothing. Portable configurations retain their `--bindings <machine.local.json>` reference. An existing default is preserved, and an empty configuration is skipped. To save without registration, pass `--no-register` on both preview and apply. To switch an existing default, preview `hprof register <manifest> --json`, then repeat with `--apply --expect <preview-id>` after review. Include `--bindings` for portable manifests.

**Launch from a project directory.** No manifest path or mode flag is needed:

```sh
hprof ui-expert pi
hprof ui-expert claude
hprof ui-expert codex
hprof ui-expert omp
hprof ui-review pi --model 'provider/model-id'   # optional one-launch Pi model override
```

Each harness must be installed and ready on this machine; the configuration preview reports readiness per target. Explicit restrictions and native identity/readiness refusals still apply. Replace `provider/model-id` with a model in your Pi catalog. The override is for that launch only; omit it to use the profile's saved model or the inherited native preference. Native options go after `--`, for example `hprof ui-review pi -- --print 'Review this UI'`. A profile with `"cwd": "."` uses the directory you launch from. To review the saved grants and plan without launching, use `hprof resolve <manifest> ui-expert --json` and `hprof plan <manifest> ui-expert pi strict --json`.

Pi shares its own auth and model store. A provider extension may also need another client's login or configuration. For example, Claude Bridge calls Claude Code; a successful Pi plan or model selection does not verify that downstream login.

## Share workflows across profiles

Use the manifest's `base` for workflows shared across specialties, with per-profile `add` and `exclude` for specialist skills and explicit exceptions. The [shared-workflow guide](docs/shared-workflows.md) explains canonical sources, external CLIs versus MCP, and separately opted-in Claude permission defaults. Its [optional example](examples/shared-workflows.json) uses placeholder paths and keeps tool approval prompts enabled; it is not loaded automatically and sets no defaults for other users.

## Shared Pi extensions

Bellwether, pi-until and Intercom can be declared once for every Pi profile in a manifest using `native.pi.providerModules`. They can be enabled in both ordinary `pi` and `hprof default pi` while preserving profile skill selections. The `default` profile inherits the shared base skills; ordinary Pi keeps its existing ambient skills. See [shared Pi extension defaults](docs/pi-default-extensions.md) for exact entry points, sources, verification and why Muster is not included by default.

## Persona-based skill collections

The [persona profile catalog](docs/persona-profiles.md) groups the 42 book/framework skills in `tayiorbeii/pi-persona-teams` into 13 focused roles: UX research, UI/iOS/creative design, product and positioning strategy, growth, storytelling, sales, retention, software craft, systems architecture, and team operations. It includes exact selections, author/book mappings, boundaries, and a [machine-readable selection recipe](profiles/persona-teams.json). The recipe is not a complete manifest and does not install or register profiles by itself.

## A default profile for every harness

`hprof default pi`, `hprof default claude`, `hprof default codex` and `hprof default omp` require a profile or alias named `default`; registering a manifest does not create one. Keep the profile's `agents` map omitted and declare all four supported launch targets to make it harness-independent. Each harness must be installed and ready; Hermes/Antigravity launches remain unsupported.

The [default-profile setup guide](docs/pi-default-extensions.md) covers shared skills, Pi extension and model defaults, ordinary `pi` startup, and preview/apply/register commands.

## Profiles as Orca bots

Orca's agent list is built in, and its plugins cannot add agents (checked on Orca 1.4.299 for macOS). An Orca **bot**, however, can carry a profile's skills. Make one bot per profile, named after it, then copy the profile's skills into it. Bots are created through Orca itself; the scripts never edit Orca's settings.

1. **Create the bots.** Make the first one in Orca's UI, named after a profile (for example `ui-expert`) and running on Claude. From that bot's chat, ask it to run:

   ```sh
   bun scripts/orca-bot-skills.ts --all --propose
   ```

   For every profile that has no bot yet, this runs `orca bot create --offer` with the profile's name, its `purpose` as the bot's purpose, and `--agent claude` (change it with `--agent <id>`). Each offer appears as a card in the chat; a bot exists only after you press **Create bot**. `--dry-run` shows the offers without making them.
2. **Copy the skills.** From any terminal, run:

   ```sh
   bun scripts/orca-bot-skills.ts --all --dry-run
   bun scripts/orca-bot-skills.ts --all
   ```

   Each profile's selected skills (from `hprof resolve`) are copied into its bot's `~/.orca/bots/<name>/skills/`, and Orca makes them available to the agent the bot runs on. Use `--profile <name>` (repeatable) instead of `--all` for some profiles only. A profile without a bot is reported and skipped.
3. **Re-sync** by running step 2 again after a skill or profile changes. Copies are replaced only when the skill's fingerprint changed, and skills dropped from the profile are removed.

`scripts/orca_bot_skills.py` takes the same arguments and produces identical bots when Bun isn't available: `python3 scripts/orca_bot_skills.py …` (Python 3.9+, standard library only).

Why copies: Orca loads only real folders from a bot's `skills/` folder and skips symlinked ones, so the skills can't be linked to their canonical location. A copy does not follow later edits to the original until you re-sync. The scripts record what they copied in `skills/.hprof-managed.json` and only replace or remove those folders. A skill folder the bot already had is never overwritten: the script reports it and exits with status 1.

A bot is not an hprof launch. It runs in Orca's bot chat, with Orca's own bot instructions, soul and memory, and hprof's context narrowing does not apply: the bot's agent may still see your ordinary skills alongside the profile's. MCP servers selected by a profile are not copied; give a bot one with `orca bot tools add <url|command> --bot <name>`.

## Profiles as Antigravity CLI agents

Export existing profiles into Antigravity's native agent selector:

```sh
bun scripts/agy-agents.ts --all --dry-run
bun scripts/agy-agents.ts --all
agy --agent ui-expert
```

This creates one managed Markdown agent per profile in `~/.gemini/config/agents/`, referencing the resolved canonical skills without copying them. Re-run to refresh selections, or use `--profile <name>` for one profile. Existing or locally edited agents are never overwritten. Select them with `--agent <name>` or the interactive `/agents` panel.

This is a **skills-only export**, not an `hprof … antigravity` launch or strict profile isolation. Ambient skills/plugins and native MCP remain available; sign-in, model and permission settings are unchanged. Profiles with selected MCP grants are refused rather than silently dropping them. See [the Antigravity export guide](docs/agy-agents.md) for limits and validation.

For **T3 Code**, add `--t3-bin-dir "$HOME/.local/state/hprof/integrations/t3-agy/bin"` to prepare a native launch shim per profile. Add Antigravity providers in T3's UI with labels such as `hprof ui-expert (agy)` and binary paths ending in `ui-expert/agy`. The shim selects the exported agent while retaining T3's native config and authentication handling. See [T3 registration and checked results](docs/agy-agents.md#t3-code-provider-rows).

## T3 Code adapter

Profiles can also run as Pi providers in unchanged T3 Code through `hprof t3-pi` facades. Source checks and one bounded ordinary-Pi pilot passed; this is not general rollout qualification. Claude Bridge real sessions stay refused. See [the T3 adapter](docs/t3-pi.md).

## Two modes

1. **Ordinary sessions** keep their native defaults. `hprof instructions profiles.json` prints a compact launch reference (exact executable/argv/cwd); include it yourself where you want it (e.g. Pi `--append-system-prompt <file>`). Nothing is written into native instructions, plugins or personas, and it grants no delegation authority.
2. **Curated child:** `hprof dev pi -- --print "Review this repository"` starts a fresh native child with the registered profile's skills and MCP servers only. It is not a security boundary, tool revocation or a different account. For an unregistered configuration, use the explicit form `hprof run profiles.json dev pi strict -- --print "Review this repository"`.

## Manifest v2 in one example

```json
{
  "version": 2,
  "stateRoot": "/Users/me/.local/state/hprof",
  "sources": { "mine": { "root": "/Users/me/skills", "origin": "authored", "owner": "user" } },
  "bindings": {},
  "base": ["review"],
  "profiles": {
    "dev": {
      "purpose": "Repository work",
      "cwd": "/Users/me/src/app",
      "add": ["tdd"], "exclude": [],
      "mcp": { "add": ["docs"], "exclude": [] },
      "settings": { "pi": { "defaultModel": "claude-sonnet-4-5" } }
    }
  },
  "targets": {
    "pi": { "executable": "pi", "env": [] },
    "claude": { "executable": "claude", "env": [] },
    "codex": { "executable": "codex", "env": [] },
    "omp": { "executable": "omp", "env": [] }
  },
  "native": { "pi": { "package": { "root": "/path/to/node_modules/@earendil-works/pi-coding-agent", "node": "/path/to/node" } } },
  "mcp": {
    "servers": { "docs": { "command": "node", "args": ["/opt/docs-mcp.mjs"], "env": { "DOCS_TOKEN": "${DOCS_TOKEN}" } } },
    "base": []
  }
}
```

Full contract: [docs/manifest.md](docs/manifest.md). Manifest version 1 uses a private native root per profile; `hprof migrate` converts it explicitly to version 2. Both schemas are supported.

## Identity: shared by default, honestly

A v2 Pi profile **shares the base native identity**: the same `auth.json` and `models.json` that ordinary `pi` uses, chosen from `native.pi.baseAgentDir`, else `PI_CODING_AGENT_DIR`, else `~/.pi/agent`. `hprof plan` shows those paths and how they were chosen, never their contents.

- **How (route `sdk-host`):** Pi 1.4 has no setting that relocates `auth.json` apart from its agent dir, and per-file symlinks lose concurrent updates (Pi locks the link path, not the target). So hprof generates a small host that runs Pi's own interactive/RPC/print modes through Pi's **public SDK** with the canonical base `auth.json`, `models.json` and `models-store.json`, plus a **private** agent dir for settings, sessions, trust and MCP auth. This reuses the ordinary session's credentials and cached model catalog at the same paths and locks; no copies.
- **Model preferences:** allowlisted base keys (`defaultProvider`, `defaultModel`, `defaultThinkingLevel`, `enabledModels`) are snapshotted into the private settings when the profile is applied; explicit `settings.pi` values win. The SDK host applies `enabledModels` as Pi's model-cycling scope and keeps the configured default when it is in that scope. The next launch picks up base changes automatically; sessions already running keep their own.
- **Mutable Pi settings:** the SDK host keeps generated `settings.json` immutable and lets Pi persist UI preferences/changelog state in the profile's private `pi-runtime/settings.json`. Managed profile defaults are reasserted at startup; other native preferences persist. Older views whose only change is Pi's `lastChangelogVersion` are upgraded automatically under the writer lock: original native bytes are saved in runtime state before restoring the verified generated settings. Unknown changes, conflicting runtime state and symlinks still refuse; auth and sessions are not reset.
- **Consequences:** sign-in, logout, refresh or provider edits in a profile affect the base identity and every other sharing session. A missing base `auth.json` refuses launch (`PI_BASE_AUTH_MISSING`); hprof never creates an empty identity. MCP OAuth is **per profile** (Pi 1.4 does not expose a way to share it publicly). The host is tested on Pi 1.4.0 (other versions launch with an untested-version note) and forwards non-refused Pi flags (no `--resume`).
- **Other policies:** `"identity": "isolated"` gives a fresh private native identity. `"route": "base-agent-dir"` is **experimental**: Pi runs on the base dir itself, so native settings writes during the session land in base files. Per-file links are refused.

Claude Code, Codex and OMP follow their own native mechanisms (Claude keychain items keyed by config dir, Codex file/keyring stores, OMP's ordinary context with its native exact-name skill filter); Hermes profiles and Orca bots get read-only `hprof render` fragments and diffs. See [docs/adapters.md](docs/adapters.md) for the versioned capability matrix and what remains degraded or unsupported.

## Claude Code: sign-in and context

The v2 shared route keeps the ordinary `CLAUDE_CONFIG_DIR` decision and `USER` account selector exactly, so it uses your existing Claude sign-in. It combines `--setting-sources '' --settings <generated> --plugin-dir <profile> --mcp-config <generated> --strict-mcp-config`. On the qualified context versions, generated settings disable known built-in plugins and deny `Skill(doctor)`; fixed child environment controls disable bundled skills and auto-memory. Nothing edits your ordinary settings, copies credentials or overrides mandatory managed policy. Permission mode stays native unless you explicitly opt in below.

Interactive named Claude launches show a positive profile heading and the available skill names on stdout, not a red scope note. Print/JSON launches and redirected output stay free of that banner so native protocols remain parseable.

We do **not** use `--bare`: [Claude's official documentation](https://code.claude.com/docs/en/headless.md#start-faster-with-bare-mode) says it never reads OAuth credentials or the keychain. `--safe-mode` keeps authentication but also suppresses the profile's custom skills, while built-in skills/plugins can remain. Captured local-endpoint tests verify the model-facing skill catalog, absence of ambient user/project/memory markers, the selected plugin, ordinary Keychain service naming and continued explicit profile-skill invocation. These checks use synthetic credentials, not a live subscription/model call.

`plan.nativeContext.modelVisibleSkills` distinguishes `profile-only` default advertisement from `native-defaults`. The overall Claude `selection` remains `degraded` because explicit native built-in commands are still available; do not interpret profile-only model context as an exact native command allowlist or an OS security boundary.

### Claude permission defaults

For one launch, use `hprof ui-expert claude --dangerously-skip-permissions` (or put the native flag after `--`). This skips tool approval prompts; use it only for trusted work. It does not disable mandatory managed policy or change your native sign-in.

To make it your own default in a v2 manifest, merge this fragment into a complete proposal and apply it through the normal `hprof configure <manifest> --proposal <proposal.json> --json` preview and `--apply --expect <previewId>` workflow:

```json
{ "native": { "claude": { "dangerouslySkipPermissions": true } } }
```

The default is **false** for everyone who has not opted in. A profile can override the shared value with `profiles.<id>.native.claude.dangerouslySkipPermissions` (including `false`). This affects future Claude launches only, not Pi/Codex, running sessions or ordinary `claude` settings.

## Codex: selected reference context

The v2 Codex route keeps a private `CODEX_HOME` with an owned link to the ordinary file-store `auth.json` (never a credential copy). Model/provider preferences remain allowlisted `-c` overlays. Native 0.171.0 controls `skills.include_instructions=false`, `skills.bundled.enabled=false` and `project_doc_max_bytes=0` suppress automatic ambient catalogs and project instruction injection; the only default skill references supplied by hprof are the profile's canonical files.

This is reference-based context, not a native skill registry allowlist: explicit native skill invocations and trusted project configuration can still load additional resources. A fresh private Codex home can show native update or folder-trust prompts; hprof does not auto-upgrade Codex, copy workspace-trust decisions or approve the folder. File-store identity/refusal rules and the trusted-project MCP limitation in the [adapter matrix](docs/adapters.md) still apply. `plan.nativeContext.modelVisibleSkills` is `profile-references` and `projectInstructions` is `not-injected`; no base settings, auth files or source skills are rewritten.

## MCP selection

Servers are declared once under `mcp.servers` (literal command/args/cwd, URL, headers, `${ENV}` references, exposure) and selected with `mcp.base` plus per-profile `mcp.add`/`mcp.exclude`. A declared server is never enabled implicitly; unselected servers are never started or contacted; an empty selection starts none. Definitions with literal secrets or `!command` values are refused. Pi receives a generated extension module that supplies exactly the selected servers through Pi's public `createMcpExtension`; the native harness stays the MCP client and owns OAuth and server processes. Declared provider extensions are trusted code and could register their own servers.

## Commands

```text
hprof assistant-skill
hprof init <manifest> <state-root> <cwd> [--shared] [--no-register]
hprof discover [--root <directory>]... [--json]
hprof configure <manifest> --proposal <proposal.json> [--no-register] [--apply --expect <preview-id>] [--json]
hprof register <manifest> [--apply --expect <preview-id>] [--json]
hprof launch <profile-or-alias> <agent> [--model <id>] [-- <native argv...>]
hprof cleanup <manifest> <profile> [--root <directory>]... [--apply --expect <preview-id>] [--json]
hprof repo-init <manifest> <directory> [--apply --expect <preview-id>] [--json]
hprof repo-checkpoint <directory> [--include <relative-file>]... [--apply --expect <preview-id> --message <msg>] [--json]
hprof setup <portable-manifest> [--root <directory>]... [--source <id>=<path>]... [--json]
hprof validate|list <manifest> [--json]
hprof resolve|guidance <manifest> <profile> [--json]
hprof plan|apply <manifest> <profile> [agent=pi] [mode=strict] [--json]
hprof remove|recover|rollback <manifest> <profile> [agent=pi] [--json]
hprof run <manifest> <profile> <agent> <strict|degraded> -- [native argv...]
hprof trial <manifest> <profile> <source> <draft-dir> -- [native argv...]
hprof instructions <manifest>
hprof harness <manifest> <profile> <agent> <mode> <orca|herdr|t3> [interactive|rpc|json] [--json]
hprof inspect-pi <manifest> <existing-profile-dir> [--json]
hprof migrate <manifest> [--adopt-shared <profile>]... [--write <new-file> --expect <preview-id>] [--json]
hprof migrate <manifest> --split-bindings <host> [--write <portable> --write-bindings <bindings> --expect <preview-id>]
hprof drafts <manifest> [--json]
hprof report <manifest> <profile> [agent] [mode] [--json]
hprof render <manifest> <profile> <hermes|orca> [degraded|describe] --target <existing dir> [--diff] [--json]
hprof t3-pi-prepare --variant <pi|claude-bridge|all> [--profile <id>] [--apply --expect <preview-id>] [--json]
hprof t3-pi <profile> <pi|claude-bridge> -- [pi argv...]
```

Every command accepts the global `--bindings <file>` (portable manifests with machine-local paths in a separate file; see [docs/manifest.md](docs/manifest.md)). `drafts` lists the declared draft roots as one read-only review queue; `report` shows each grant's canonical source, same-name candidates, shadowing and listed/loadable counts; `render` prints read-only native fragments and a non-secret diff for an existing Hermes profile or Orca bot.

An approved-source bundle that cannot be read (its `SKILL.md` resolves outside the bundle, is a broken link or a special file, or has invalid frontmatter) is skipped, not fatal. Its content is never read to guess a name. Every launch path, `validate` and `list` report it once on stderr as `hprof: warning[SKILL_BUNDLE_SKIPPED]: …`, and `validate --json` lists it under `skipped`. While any invalid bundle is skipped, a name-only selection fails with `SKILL_AMBIGUOUS`, naming each skipped bundle and its diagnostic; selections through an explicit binding are unaffected, and binding the invalid bundle itself fails with its own error.

`--help`/`--version` touch no files. Results go to stdout (human by default, `--json` for the full value); diagnostics go to stderr as `hprof: error[CODE]: message` (or one JSON line with `--json`), with exit 1 for domain failures, 2 for usage. Messages never echo values from manifests or native arguments. During `run`/`trial`, stdout belongs to the native child (protocol output); everything after the first `--` is passed verbatim, the native exit status is returned, and a signal death is re-raised.

## Ownership, recovery and limits

State lives under `stateRoot`, disjoint from skill sources. Each profile/agent owns a private native root and immutable generations of canonical skill **links** (never copies; no copy fallback if links are unavailable), generated settings and generated host/MCP modules. Receipts record link targets and generated-file hashes, never credential contents. Changed generated settings (a profile edit or hprof upgrade) replace the owned native `settings.json` in place, journaled, with no `remove` step; a hand-edited file is refused, never overwritten. Launches never wait for each other's sessions: any number of sessions of one profile run at once, repeatedly, even after the profile, its skills or hprof changed (a launch adds a new immutable generation beside the ones running sessions use). Each running session holds a lease (`leases/<token>.json`); explicit `apply`, `remove`, `rollback` and an interrupted removal refuse (`VIEW_IN_USE`) until they exit. A launch repairs what a killed hprof left behind (a dead same-host owner's lock or lease, an interrupted step) through the same recovery `hprof recover` runs; that recovery uses a takeover gate and never deletes a live lock. `remove` deletes only owned entries; auth, sessions and anything unowned are preserved. `rollback` switches owned selections only. Journals cover process interruption, not power loss.

Migration (`hprof migrate`) is preview-first: every v1 profile stays `isolated` unless you name it with `--adopt-shared`; writing creates a new file only with the reviewed preview id; the v1 manifest and private identity files are never touched.

## Verification

These are **harness-profile filesystem correctness tests**, not cybersecurity or penetration tests. They check that profiles and symlinks are created, updated and cleaned up correctly; changed links, stale metadata and partial operations must not make cleanup touch unrelated files. Curation is not an OS sandbox, and protection against a hostile same-user process racing filesystem operations is outside this contract.

`bun run test` runs the Effect suites (fixtures, fake natives, and real installed Pi/Claude/Codex runs when available, using synthetic base dirs with no sign-in or model request). `bun scripts/qualify.ts --linux` packages the binary, runs the cold-artifact smoke on the host, and runs it again inside a local Linux container. Configured CI is not an executed platform receipt. Windows, other CPU/libc targets and real accounts are unverified unless a receipt says otherwise. See [testing, including Windows qualification](docs/testing.md) and the [implementation status](docs/implementation/effect-rewrite/completion.md).

## License

[MIT](LICENSE). Packaged binary artifacts include third-party license notices in `NOTICES.md`.
