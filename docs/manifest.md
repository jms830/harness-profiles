# Manifest contract (v1 and v2)

Version 2 is v1 plus the native-context fragments described in [Version 2 additions](#version-2-additions). Every v1 rule below applies to v2. A v1 file may not use v2 fields (`requires manifest version 2`).

JSON only; unknown fields/types, duplicate list IDs, unsafe identifiers/relative paths and unusable selected resources fail. No executable configuration. Initialization emits an empty usable Pi manifest without overwriting an existing file. There is no hidden path expansion or cross-host binding fallback.

`hprof init --shared` creates a manifest with a `default` profile and registers it unless a registration already exists or you pass `--no-register`. Both `hprof <agent>` and `hprof default <agent>` require a profile or alias named `default` in the registered manifest. Omit its `agents` map and declare the four implemented launch targets (`pi`, `claude`, `codex`, `omp`) to share it across them. See [default-profile setup](pi-default-extensions.md) for shared skills, Pi extensions, ordinary Pi settings, and registration.

The CLI's `configure` preview includes first-time registration for `hprof <profile> <agent>` when the proposal has profiles and no launch default exists. The approved apply saves the manifest and registration in the same journaled transaction, retaining the selected local bindings file for portable manifests. Existing defaults are preserved; switching them requires an explicit reviewed `register`. Routing-only edits and unrelated target additions leave unchanged native views alone, including their existing settings. Actual native settings/resource edits still require owner-aware cleanup and refuse drift. Pass `--no-register` on both configure preview and apply to opt out. This is a CLI default, not a grant or manifest field; library callers opt in with `previewConfiguration(file, proposal, true)`.

```json
{
  "version": 1,
  "stateRoot": "/machine/local/hprof-state",
  "sources": {
    "authored": { "root": "/existing/git-skills/approved", "draftRoot": "/existing/git-skills/drafts", "origin": "authored", "owner": "user" },
    "manual": { "root": "/existing/manual-skills", "origin": "manual", "owner": "user" },
    "managed": { "root": "/existing/installer-owned-skills", "origin": "managed", "owner": "npx-skills" }
  },
  "bindings": { "review": { "source": "authored", "path": "review-code" } },
  "base": ["review"],
  "profiles": {
    "dev": { "purpose": "Focused implementation", "cwd": "/existing/project", "add": ["test-code"], "exclude": [], "settings": { "pi": { "defaultProvider": "anthropic", "defaultModel": "claude-sonnet-4-5", "defaultThinkingLevel": "low", "quietStartup": "header" } } }
  },
  "targets": { "pi": { "executable": "pi", "env": [] } }
}
```

## Fields

- `version`: 1 or 2. Required top-level objects/arrays: sources, bindings, base, profiles, targets. Empty explicit sources/base are valid.
- IDs and skill native names: ≤64 ASCII lowercase letters/digits with single interior hyphens. Profile/source/binding keys and grant IDs use this format.
- `sources.<id>`: required absolute existing approved `root`, `origin` authored/manual/managed, nonempty update `owner`; optional absolute existing `draftRoot`, **disjoint from all approved roots** in either direction. Approved roots must not overlap each other (one update owner). Immediate child bundles are inventoried; a binding may explicitly name a nested bundle. A root containing its own SKILL.md is a single-bundle source and is not traversed. Optional `repositoryPath` is a safe relative repository hint for clone/setup, never an acquisition instruction. Roots and bundle symlinks resolve canonically and cannot escape their root. Hidden child names are not inventoried. All candidate SKILL.md frontmatter is parsed as a complete YAML document by pinned yaml2.9.0 (same Pi1.4 parser), including optional nested fields. Name must decode to the supported string identifier and description to a nonempty string. Valid optional metadata/quoted keys/aliases are allowed; malformed optional syntax, duplicate keys and unresolved aliases fail before writes. Standard standalone delimiters and native BOM/newline normalization are used.
- `bindings.<stable-id>`: required existing `source` ID and safe relative bundle `path` (forward slashes, no empty/`.`/`..` segments/backslashes/absolute path), or exactly `"."` when the source root is the canonical bundle itself. It can select a native name different from the stable ID. Without binding, exactly one inventory candidate must match that ID's native name; duplicate candidates fail even if contents match.
- `base`: explicit ID array. No wildcard. All profiles resolve `(base ∪ add) − exclude`, sorted, exclusions win. Excluded IDs are not loaded/granted; excluded drafts do not become grants.
- `profiles.<id>`: required single-line purpose, cwd (absolute existing directory or `"."` for the invoking working directory), explicit add/exclude ID arrays; optional `settings.pi` object described below. Optional `aliases` is a unique identifier array, disjoint from every profile name and other alias. Omit optional `agents` to allow every configured supported harness for named launches: Pi uses strict selection; Claude Code, Codex and v2 OMP use limited (`degraded`) curation with a stderr warning, without an extra approval flag. If supplied, `agents` is an explicit restriction/mode override: only its listed harnesses may launch and their strict requests are never silently weakened. `--allow-degraded` remains accepted for compatibility but is no longer required. No implicit inheritance of another profile or whole source.
- `stateRoot`: absolute machine-local path, canonicalized at existing ancestors. Must be disjoint from every canonical approved/draft root. Prefer a dedicated local directory, never HOME/native roots or a source store. Every target is tied to absolute manifest path + profile + agent; another manifest cannot silently take it over.
- `targets`: only pi/claude/codex/antigravity/hermes/omp. New shared (v2) configurations declare all implemented launch targets (`pi`, `claude`, `codex`, `omp`); the legacy v1 initializer keeps its Pi-only declaration for compatibility, and OMP launch requires v2. Hermes/Antigravity are not launchable. Existing manifests keep their explicit target declarations; add missing targets through a reviewed proposal. Each has `executable`, explicit `env` array of uppercase environment **names**, optional `prefixArgs`. Native JS wrappers can use a single absolute `.js`/`.mjs`/`.cjs` entrypoint in prefixArgs; arbitrary root/discovery flags there are rejected. The bound executable/entrypoint must be trusted and implement the documented adapter/version contract. Arbitrary executables are not magically made Pi by the adapter label.
- HOME/USERPROFILE, all PI_* markers/controls, CLAUDE_CONFIG_DIR, CODEX_HOME, NODE_OPTIONS and NODE_PATH cannot be explicitly injected via env. Platform HOME/USERPROFILE are inherited unchanged by launcher policy. Secret values are never manifest fields. Explicit provider-key names may be granted, and are read only when creating child env (never logged/persisted).

## Optional per-profile Pi settings

`profiles.<id>.settings.pi` is the supported non-secret native preference input. Only these installed Pi1.4 native keys are accepted:

| Key | Type |
|---|---|
| `defaultProvider` | Nonempty single-line string |
| `defaultModel` | Nonempty single-line string |
| `defaultThinkingLevel` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `enabledModels` | Array of nonempty model IDs/wildcards |
| `quietStartup` | Boolean or `"header"` |

Absent settings preserve defaults. Pi preferences are shallow explicit values over adapter-owned defaults, not an arbitrary recursive merge or settings-file import. Unknown keys/agents or wrong types fail before writes, including resource arrays, trust, session/root, env or credential controls. Other-agent preferences are unsupported; Pi settings do not change their plans. Do not put secrets in these preference strings. The CLI validates types, not availability in a native model/provider catalog; native Pi resolves availability and clamps thinking support. Explicit allowlisted native CLI flags retain native precedence over these defaults.

The merged result is inspectable in `plan.settings` and written to the owned private Pi `settings.json` and immutable generation settings. For the v2 SDK host, Pi itself reads/writes private `pi-runtime/settings.json`: startup overlays managed defaults there while preserving other native UI preferences. A legacy owned file changed only by a valid `lastChangelogVersion` is migrated under the writer lock, saving its exact bytes in runtime state before atomically restoring the verified original. Conflicting runtime settings, other changes, unsafe paths and tampered generations still refuse. The migration rewrites no ownership receipts, copies no credentials and survives retry after backup/restoration interruption. It is not a supported library plan-mutation API. Two profiles have distinct roots/configs. To change preferences of an already applied profile: stop its child, edit the declaration, inspect `plan`, run `remove`, then `apply`/`run`. Direct apply refuses a changed settings contract rather than overwriting it; removal preserves native auth/session and user-owned entries. This resets generated selection history, not source bytes or native identity. No arbitrary native preferences or existing settings/auth files are cloned.

Plans include intended references, native controls, root/settings/environment-name policy, current SKILL.md fingerprints/paths and explicit unknown upstream/baseline/account states. Plan IDs are local stale-plan checks, not source version locks or signed ownership authority. Do not hand-edit receipts/journals. Supporting file bytes remain under the canonical update owner and are not copied or snapshotted.

## Version 2 additions

```json
{
  "version": 2,
  "native": { "pi": { "identity": "shared", "baseAgentDir": "/Users/me/.pi/agent",
                      "package": { "root": "/path/node_modules/@earendil-works/pi-coding-agent", "node": "/path/bin/node" },
                      "providerModules": [{ "id": "my-provider", "path": "/path/to/provider-extension", "version": "1.2.3" }] } },
  "mcp": {
    "servers": {
      "docs":   { "command": "node", "args": ["/opt/docs.mjs"], "env": { "DOCS_TOKEN": "${DOCS_TOKEN}" }, "exposure": "direct" },
      "search": { "url": "https://mcp.example.test/mcp", "headers": { "Authorization": "Bearer ${SEARCH_TOKEN}" } }
    },
    "base": ["docs"]
  },
  "profiles": { "dev": { "...": "v1 fields", "native": { "pi": { "identity": "isolated" } }, "mcp": { "add": ["search"], "exclude": [] },
                         "prompt": { "text": "You review changes for correctness first.", "codex": { "file": "/Users/me/prompts/dev-codex.md" } } } }
}
```

### `native.pi` (manifest level and per profile; profile fields win)

- `identity`: `shared` (default) or `isolated`. `route` (shared only): `sdk-host` (default), `base-agent-dir` (**experimental**), `per-file-links` (always refused: Pi 1.4 locks the link path, so per-file links lose concurrent updates).
- `baseAgentDir`: absolute base Pi agent dir. If absent, `PI_CODING_AGENT_DIR` of the hprof process, else `~/.pi/agent`. The plan shows the chosen path and why.
- `package`: absolute Pi package root and node executable for the generated SDK host. Required for `sdk-host`. Any package version is accepted; one outside the tested set (1.4.0) is reported in the plan and at launch (see [adapters](adapters.md#harness-versions)).
- `providerModules`: explicitly selected Pi extension modules, including provider and ordinary tool extensions (optional expected version for package directories). For portable manifests declare `{ "id": "my-provider", "version": "1.2.3" }` and bind its absolute path locally. A declaration's ID must be unique in that list. A machine-local manifest can still use a legacy path-only entry; splitting assigns an ID such as `module-1` and retains the version. Profile lists replace the manifest list, including an explicit empty list. Ambient Pi discovery stays disabled, but trusted modules can have separate native configuration/identity dependencies. Prefer extension file paths when selecting only code: in tested Pi 1.4.0, a package-root path can also bring its declared skills into the resource loader. File paths cannot use directory-based package-version checks; pin the installation source instead.
- Planning reads only entry kinds of base `auth.json`/`models.json`, the allowlisted keys `defaultProvider`/`defaultModel`/`defaultThinkingLevel`/`enabledModels` of base `settings.json`, and package/module versions. It derives the shared `models-store.json` path but never reads its contents. Plans contain paths, sharing mode, readiness and preference values, never credential contents.

Readiness gates launch: `missing` base `auth.json` → `PI_BASE_AUTH_MISSING`; unbound package → `PI_PACKAGE_UNBOUND`; unusable base → `PI_BASE_UNRESOLVED`; per-file links → `PI_LOCK_IDENTITY`; bad provider module → `PI_PROVIDER_MODULE`. Refusal happens before any write.

### `mcp`

- `servers.<name>`: one reviewed definition in Pi's field names. Stdio: `command` + literal `args` array, `cwd`, `env`. Streamable HTTP: `url`, `headers`, `oauth`, `auth`. Common: `description`, `timeout`, `exposure`/`toolExposure` (`codemode`, `deferred`, `direct`, `hidden`), hprof-only `allowCommandValues`. `enabled` is not accepted: selection is the only enablement. Names use letters, digits, `_` and `-`; names that differ only by `-`/`_` collide (Pi shares their tools namespace and OAuth credentials).
- Values may reference the environment (`${NAME}`); the native child resolves them at connect time. Literal secrets anywhere in any definition (selected or not) are refused (`MCP_SECRET_LITERAL`); `!command` values are refused unless `allowCommandValues` is set, and hprof never runs them.
- `base` plus profile `mcp.add`/`mcp.exclude` select servers exactly like skills; unknown names fail (`MCP_UNKNOWN_SERVER`). Plans list the selected servers as native config and the environment names they need.

Plan IDs cover the identity description, private settings, generated SDK host and MCP module, and launch data, so any change requires a fresh plan (and for an applied view, `remove` then `apply`).

### `prompt` (per profile)

`profiles.<id>.prompt` gives a profile its own system prompt. It is **appended** to each harness's default context. It never replaces the harness's default prompt, tool guidance or safety instructions.

- Shape: `{ "text" | "file", "pi"?, "claude"?, "codex"?, "omp"? }`. The shared value is exactly one of `text` (inline) or `file` (absolute path to a UTF-8 file). A harness value (`prompt.pi`, `prompt.claude`, `prompt.codex`, `prompt.omp`) is also exactly one of `text`/`file`. For that harness it **replaces** the shared value (no merging). Set only harness values to give a prompt to some harnesses and not others.
- Rules: nonempty, at most 60,000 Unicode characters, LF line endings (carriage returns are refused), no control characters other than newline and tab, well-formed Unicode. A file must be valid UTF-8 (a leading BOM is dropped), a regular file, and outside the state root. Violations fail with `MANIFEST_INVALID` (inline text) or `PLAN_PROMPT_INVALID`/`PLAN_PROMPT_UNREADABLE` (files, at plan time). Messages name the location and path, never the text.
- Timing: the value is read when the plan is built, so its text is part of the plan id. Editing the text or the file needs a fresh plan; for an applied view, use `remove` then `apply`. Launch never reads the file.
- Output: `hprof plan` prints only the source, path, character count, sha256 prefix and delivery (`plan.prompt` in `--json`). Human previews from `configure`, `repo-init` and `setup` replace prompt text with its length and sha256 prefix. The text itself is in the plan's launch arguments (Claude Code, Codex, OMP) or a private generation file (Pi), and it appears in `plan --json`. **Do not put secrets in prompts.** There is no environment expansion.
- Delivery: Pi gets `--append-system-prompt <generation>/hprof-profile-prompt.md`. Claude Code gets one inline `--append-system-prompt` (at most 100,000 UTF-8 bytes, else `CLAUDE_PROMPT_TOO_LARGE`). Codex gets the first part of the one `-c developer_instructions` overlay, before the skill references (at most 100,000 bytes once TOML-escaped, else `CODEX_PROMPT_TOO_LARGE`). OMP 19.4.1, 19.4.8, 19.4.9 and 19.6.1 get one literal multiline `--append-system-prompt` (at most 100,000 UTF-8 bytes). hprof adds a final newline to a single-line value so OMP never treats it as a file path. The argument replaces any project or user `APPEND_SYSTEM.md`; the OMP base prompt still applies. Other OMP versions refuse profile prompts. On Windows, hprof checks the base OMP command line while planning, then checks it again with the forwarded arguments before launching. Antigravity and Hermes are not launchable and ignore it. Forwarded prompt flags combine with the profile prompt, except on OMP, which refuses a forwarded `--append-system-prompt` (see [adapters](adapters.md#forwarded-arguments)). On Linux, a combined value over 131,071 bytes (the per-argument limit) is refused before launch (`LAUNCH_ARGUMENT_TOO_LARGE`).
- Version 1 manifests refuse the field. A `file` value is a machine-local [binding](#local-bindings-portable-grants) slot. In a portable manifest, `"file": null` declares a prompt file that the bindings file supplies. Splitting writes that placeholder. A bindings file that leaves it unset fails with `BINDINGS_MISSING`, and loading without bindings fails validation, so a declared prompt is never dropped silently. The T3 Pi session host does not apply profile prompts yet.

## Claude shared sign-in and model-visible skills

The v2 Claude adapter keeps the ordinary `CLAUDE_CONFIG_DIR` value (including leaving it unset) and uses generated `--settings`, empty `--setting-sources`, a profile-only plugin and strict MCP configuration. On qualified 2.1.333/2.1.337/2.1.339, `nativeContext.modelVisibleSkills` is `profile-only`: bundled skills/auto-memory are disabled through fixed native environment controls, known built-in plugins are disabled in generated settings, and `Skill(doctor)` is denied. Native selected skill commands remain functional; explicit user built-ins and mandatory managed policy remain native, so overall `selection` stays `degraded`. Older tested versions report `native-defaults` and retain the warning. The launcher preserves `USER` as well as the ordinary config-root decision: the Keychain account selector matters independently of the service name. Credentials are not copied; `--bare` and `--safe-mode` are not used.

`native.claude.dangerouslySkipPermissions` is an optional boolean, default `false`. Set it to `true` through a reviewed configuration proposal to include native `--dangerously-skip-permissions` on future Claude launches. A profile may override it field-by-field at `profiles.<id>.native.claude.dangerouslySkipPermissions`. This is an explicit tool-approval bypass for trusted work, not a managed-policy override. The named launch also accepts the flag directly for one launch; other harnesses refuse that Claude-only option.

## Codex shared identity and reference context

On tested Codex 0.171.0, the v2 contribution always sets `skills.include_instructions=false`, `skills.bundled.enabled=false` and `project_doc_max_bytes=0`. It supplies only the profile prompt (when set) and selected canonical skill references through `developer_instructions`, preserving the existing file-store auth link and allowlisted model/provider overlays. `nativeContext.modelVisibleSkills` reports `profile-references` and `projectInstructions` reports `not-injected`. This suppresses automatic context, not explicit native skill invocation or trusted project MCP configuration; native discovery remains `degraded`. No new manifest fields, credential copies, source skill changes or base-config writes are introduced.

## Local bindings (portable grants)

A manifest can stay portable across machines: leave machine-local values out of it and put them in a **bindings file** selected with the global `--bindings <file>` flag (else `HPROF_BINDINGS`). The manifest stays the only grant authority.

```json
{
  "version": 1,
  "host": "work-mac",
  "stateRoot": "/Users/me/.local/state/hprof",
  "sources": { "mine": { "root": "/Users/me/skills", "draftRoot": "/Users/me/skill-drafts" } },
  "profiles": { "dev": { "cwd": "/Users/me/src/app" } },
  "targets": { "pi": { "executable": "pi" } },
  "native": { "pi": { "baseAgentDir": "/Users/me/.pi/agent", "package": { "root": "/path/pi-coding-agent", "node": "/path/node" }, "providerModules": { "my-provider": "/path/to/provider-extension" } } }
}
```

- Allowed keys only: `stateRoot`, `sources.<id>.root/draftRoot`, `profiles.<id>.cwd`, per-profile native dirs and prompt files (`profiles.<id>.prompt.file`, `profiles.<id>.prompt.<pi|claude|codex|omp>.file`), `targets.<agent>.executable/prefixArgs`, `native.{pi.baseAgentDir, pi.package, pi.providerModules.<id>, claude.configDir, codex.codexHome}`. Grants, base/add/exclude, MCP, versions or observed state are refused (`BINDINGS_INVALID`).
- `host` must equal `HPROF_HOST` (else the machine hostname), or the command fails (`BINDINGS_WRONG_HOST`). A value set in both files is `BINDINGS_AMBIGUOUS`; a binding for an undeclared id is `BINDINGS_UNKNOWN_ID`; a required value set nowhere is `BINDINGS_MISSING`. All before any write or native start.
- Values are merged before validation, so every path/containment/draft rule applies to the resolved paths. Plans then include `pathOrigins` (manifest vs `bindings:<file>#<host>`); manifests used without bindings keep identical plans.
- Provider bindings are keyed by declared ID at the same manifest/profile scope; order does not resolve bindings. An unbound declaration blocks Pi (`blocked:provider-module-unbound`), but does not invalidate skill grants. The provider path and expected version are separate; provider config or credentials do not belong in bindings.
- Descriptors and `instructions` add an explicit `--bindings <file>` and say they depend on it.
- `hprof migrate <manifest> --split-bindings <host>` previews splitting a machine-local manifest into a portable manifest plus bindings file; `--write <portable> --write-bindings <bindings> --expect <preview-id>` creates both as new files.

## Library API

`src/index.ts` exports Effects (`loadManifest`, `planProfile`, `applyView`, `removeView`, `recoverView`, `rollbackView`, `launchProfile`, `inspectPi`, `previewMigration`, descriptors, schemas and tagged errors). It creates no runtime: the caller provides platform services (e.g. `BunServices.layer`) and runs and disposes the Effects with its own runtime. Descriptors take an explicit `SelfInvocation`. Caller-supplied plans are trusted local inputs, not a hostile multi-user API.
