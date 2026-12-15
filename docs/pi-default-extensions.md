# A default profile for every harness, plus Pi extension defaults

Three settings control the launch and Pi's extensions.

- **Ordinary `pi` defaults** live in Pi's settings, normally `~/.pi/agent/settings.json`.
- **Shared hprof Pi extensions** live in the manifest's `native.pi.providerModules`.
- **`hprof <harness>`** is shorthand for `hprof default <harness>`. Both launch
  the profile or alias named `default` in the registered manifest. The profile is harness-independent.
  Registration's `default.json` selects a manifest; it does not create a profile
  named `default`.

`hprof init --shared` creates a `default` profile and all four supported launch
targets in a new manifest. It registers the manifest on first setup. Use a
configuration proposal to add a missing profile to an existing manifest.

## 1. Choose the existing manifest

Use your registered manifest rather than creating a second configuration. The
registration record normally lives at `~/.config/hprof/default.json` (or the
file selected by `HPROF_CONFIG`) and contains its `manifest` path. Portable
configurations may also record a bindings file; retain `--bindings <file>` on
commands below.

For a genuinely new configuration only:

```sh
hprof init /absolute/path/profiles.json /absolute/path/hprof-state . --shared
```

This creates the default profile and Pi, Claude, Codex, and OMP target
declarations. It preserves any existing launch registration. Pass
`--no-register` to create only the manifest.

The v2 Pi SDK host also needs `native.pi.package.root` pointing to the installed
Pi SDK package and `native.pi.package.node` pointing to its Node executable.
See the [manifest contract](manifest.md#nativepi-manifest-level-and-per-profile-profile-fields-win)
for supported Pi versions, shared sign-in and local bindings. Do not copy auth files.

## 2. Declare a harness-independent `default` profile and Pi extensions

Copy the existing manifest to a separate proposal file. Merge the following
**fragment**, preserving all other sources, profiles, targets, native policy and
settings. Replace example paths with installed absolute paths; manifest paths
do not expand `~` or shell variables.

```json
{
  "profiles": {
    "default": {
      "purpose": "General-purpose work with shared base skills across supported harnesses",
      "cwd": ".",
      "add": [],
      "exclude": []
    }
  },
  "targets": {
    "pi": { "executable": "pi", "env": [] },
    "claude": { "executable": "claude", "env": [] },
    "codex": { "executable": "codex", "env": [] },
    "omp": { "executable": "omp", "env": [] }
  },
  "native": {
    "pi": {
      "providerModules": [
        { "id": "pi-bellwether", "path": "/installed/pi-bellwether/extensions/pi-bellwether.ts" },
        { "id": "pi-until", "path": "/installed/pi-until/extensions/pi-until.ts" },
        { "id": "pi-intercom", "path": "/installed/pi-intercom/index.ts" }
      ]
    }
  }
}
```

Despite its historical name, `providerModules` also loads ordinary Pi
extensions. Append to any existing manifest-level list, preserving provider
extensions needed by your models. Profiles inherit that list unless they declare
`native.pi.providerModules` themselves: a profile list **replaces**, not appends
to, the shared list, and `[]` opts out.

Use **extension file paths**, not package roots. With tested Pi 1.4.0, passing a
package root can also load its declared skills even with `noSkills`. File paths
preserve each profile's existing skill selection. File modules cannot use
hprof's directory-based package-version check; pin/review their installation
sources instead. Extensions are trusted code, not a security boundary.

The `default` profile inherits `(base ∪ add) − exclude`. Its empty `add` list
does not grant ordinary Pi's entire ambient skill catalog. Set shared skills
through the existing `base` list and approved sources/bindings.

**Keep `profiles.default.agents` omitted.** An explicit `agents` map is a
restriction: a Pi-only map would disable Claude, Codex and OMP. Ensure all four
implemented launch harnesses are declared in `targets`; new `--shared` manifests
already do this. Add missing targets without replacing existing custom executable,
`prefixArgs` or environment-name settings. Each binary must be installed and its
native identity must be usable. hprof does not install or sign in to harnesses.
Hermes and Antigravity are not implemented launch targets; this configuration
does not add support for them.

Alternatively, add
`"default"` to an existing profile's `aliases` list; do not declare both a profile
and an alias with that name. Reuse an existing `default` instead of replacing it.

### Optional model default

Each harness retains its native model and identity policy. The following override
is **Pi-only**, not a model setting for all harnesses. The shared Pi SDK host
inherits the ordinary Pi model preference. To override it
for this profile, add `settings` inside `profiles.default`, using a provider/model
available and authenticated in that Pi context:

```json
{
  "settings": {
    "pi": {
      "defaultProvider": "your-provider",
      "defaultModel": "your-model-id",
      "defaultThinkingLevel": "high"
    }
  }
}
```

This does not change ordinary Pi settings or other profiles. A one-launch
override, `hprof default pi --model 'provider/model-id'`, does not save a default.

## 3. Preview, apply and register

```sh
hprof configure /absolute/path/profiles.json --proposal /absolute/path/profiles.proposed.json --json
# Review the selections, target readiness, registration and diff above.
hprof configure /absolute/path/profiles.json --proposal /absolute/path/profiles.proposed.json --apply --expect '<previewId>' --json
```

Use the exact ID from the reviewed preview. A changed preview needs review again.
An approved configuration can also enable short launches when no registration
exists. If the preview
reports another registered manifest, or this one was saved with `--no-register`,
review registration separately:

```sh
hprof register /absolute/path/profiles.json --json
hprof register /absolute/path/profiles.json --apply --expect '<registrationPreviewId>' --json
```

Check without starting a model turn, then launch from your project directory:

```sh
hprof resolve /absolute/path/profiles.json default --json
hprof plan /absolute/path/profiles.json default pi strict --json
hprof default pi -- --help
hprof default pi
hprof default claude
hprof default codex
hprof default omp
# Equivalent shortcuts
hprof pi
hprof claude
hprof codex
hprof omp
```

These commands share the default profile's skill selection, not Pi's extension
runtime. Bellwether, pi-until and Intercom load only in Pi. Claude, Codex
and OMP retain their documented limited-curation/native-resource caveats, and
explicit native identity/readiness refusals still apply. Check their plans with
`hprof plan /absolute/path/profiles.json default <harness> degraded --json`.

Any number of sessions of one profile can run together, and a launch after
changing a profile's resources starts the new configuration beside the running
sessions. Existing sessions are not reconfigured. Explicit `apply`, `remove`
and `rollback` refuse with `VIEW_IN_USE` while a session runs. `VIEW_LOCKED` is
not permission to delete a lock: launches and `hprof recover` repair a lock only
after its owning process exits.

## 4. Enable the same extensions in ordinary `pi`

hprof deliberately does not import ordinary Pi's whole extension catalog or edit
its settings. To use the same three packages when running just `pi`, explicitly
configure Pi too. Review third-party sources and dependencies before installation.
The upstream packages are [Bellwether](https://github.com/joelhooks/pi-bellwether),
[pi-until](https://github.com/joelhooks/pi-until)
and [Intercom](https://www.npmjs.com/package/pi-intercom).

For packages not already installed, Pi supports `pi install <source>`, such as
`pi install git:github.com/joelhooks/pi-bellwether@<reviewed-commit>` or
`pi install npm:pi-intercom@<reviewed-version>`. This installs dependencies and
adds a declaration to ordinary Pi's settings. Reuse an existing installation;
there is no need for separate copies for hprof and ordinary Pi.

If these packages are already installed in a separate package store, instead
append their **extension file paths** to Pi's existing `extensions` array:

```json
{
  "extensions": [
    "/installed/pi-bellwether/extensions/pi-bellwether.ts",
    "/installed/pi-until/extensions/pi-until.ts",
    "/installed/pi-intercom/index.ts"
  ]
}
```

This is a settings fragment, not a replacement file. Preserve other entries,
preferences and packages. If a package already loads through Pi's `packages`
array, do not also add its extension file; for example, an existing
`npm:pi-intercom` declaration already enables Intercom. The ordinary agent dir
follows `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`.

Start a fresh `pi` process. A no-prompt startup smoke check sends no model prompt:

```sh
pi --print --no-session --offline </dev/null
hprof default pi -- --print --no-session --offline </dev/null
```

An exit-zero startup does not prove that every extension's external services are
configured. Existing unrelated extensions may still emit their own diagnostics.

## Why Muster is not a shared default

Muster is not included as a shared default; Intercom is used for agent messaging instead:

- Muster requires a separate, unreleased `pi-ratking` messaging dependency and a deployed Rat King mailbox for owner notifications; without it, notifications fail.
- Muster's `skill_find` tool searches ordinary Pi's whole skill catalog, ignoring the profile's `--no-skills` and `--skill` selection, so profile sessions can read ungranted skills.
- Muster launches its own `pi` command line, so its agents do not run as hprof profiles.

A profile that needs Muster can still declare it in its own `native.pi.providerModules` (with its messaging prerequisites configured).

## External prerequisites and security

Rat King is not needed for Intercom, pi-until, or Bellwether's pane controls and local watch fallback. Loading these files does not provision external terminal multiplexers, messaging identities, remote machines, or worker scripts.

Review current third-party dependencies before installing extensions; successful startup is not a security audit.
