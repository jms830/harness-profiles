/**
 * Claude Code 2.1.340 argument inventory, from `claude --help` (commander).
 * Hidden options only where documented outside `--help`: the official CLI
 * reference and the `--bare`/`--permission-prompts` help text, or a flag spec
 * with its arity in the binary for the resume variants. Binary-only flags that
 * touch settings, plugins, MCP, env or transport are refused by name, because
 * options the inventory doesn't list are forwarded (an upgrade may add them).
 * Research: docs/research/arg-passthrough/claude-code.md.
 *
 * Commander arity: `<x>` = one, `[x]` = optional, `<x...>` = variadic; `--opt=value`
 * works for every valued option. Subcommands dispatch on the first operand, even
 * after `--`, so every subcommand name is refused wherever it is the first positional.
 */
import type { NativeArgInventory, OptionSpec } from "./types.ts"

const pass = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string, extra: Partial<OptionSpec> = {}): OptionSpec =>
  ({ names, arity, class: "pass", reason, ...extra })
const refuse = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string, extra: Partial<OptionSpec> = {}): OptionSpec =>
  ({ names, arity, class: "refuse", reason, ...extra })

const APPEND_RULE = "claude-append-system-prompt"
const CLOUD = "the session runs in the cloud where the profile's settings, plugin and MCP are not applied; run a local session"

export const claudeInventory: NativeArgInventory = {
  agent: "claude",
  version: "2.1.340",
  captured: true,
  help: [{ args: ["--help"] }],
  syntax: { inlineValue: "all", unknownLong: "pass", subcommandAt: "first-positional", shortBundling: true },
  options: [
    // Model and effort.
    pass(["--model"], "one", "per-session model; beats the generated settings model, as intended"),
    pass(["--fallback-model"], "one", "model fallback list"),
    pass(["--effort"], "one", "effort level"),
    // Agents.
    pass(["--agent"], "one", "picks an agent loaded under the profile's sources"),
    pass(["--agents"], "one", "explicit inline agent definitions, not ambient discovery"),
    // Permissions and tools: modes and narrowing; settings deny rules still win.
    pass(["--permission-mode"], "one", "permission mode"),
    pass(["--dangerously-skip-permissions"], "none", "permission mode"),
    pass(["--allow-dangerously-skip-permissions"], "none", "permission mode cycle"),
    pass(["--permission-prompts"], "one", "who answers prompts in print mode"),
    pass(["--permission-prompt-tool"], "one", "names a tool on an MCP server the profile already loads", { hidden: true }),
    pass(["--allowedTools", "--allowed-tools"], "variadic", "allow rules; the profile's deny rules still win"),
    pass(["--disallowedTools", "--disallowed-tools"], "variadic", "narrows tools"),
    pass(["--tools"], "variadic", "narrows built-in tools"),
    pass(["--restricted"], "none", "narrows tools; user/project/local settings are already off and --settings still applies"),
    pass(["--disable-slash-commands"], "none", "disables all skills and commands, the profile's included; it only narrows"),
    pass(["--add-dir"], "variadic", "extra working directories"),
    // System prompt. hprof passes its own --append-system-prompt (v1: skill references; v2: the profile
    // prompt, when set), so a user one is combined with it. Without one, the user's passes through.
    { names: ["--append-system-prompt"], arity: "one", class: "merge", rule: APPEND_RULE, reason: "appended after the profile's own system prompt text" },
    { names: ["--append-system-prompt-file"], arity: "one", class: "merge", rule: APPEND_RULE, reason: "appended after the profile's own system prompt text", hidden: true },
    pass(["--system-prompt"], "one", "replaces the default prompt only; plugin skills, settings and MCP are unaffected"),
    pass(["--system-prompt-file"], "one", "replaces the default prompt only; plugin skills, settings and MCP are unaffected", { hidden: true }),
    pass(["--system-prompt-snapshot"], "one", "system prompt recording policy"),
    pass(["--exclude-dynamic-system-prompt-sections"], "none", "prompt layout"),
    // Profile-owned sources.
    refuse(["--settings"], "one", "replaces the profile's generated settings file (last one wins); put the settings in the hprof profile"),
    refuse(["--setting-sources"], "one", "turns user/project/local settings discovery back on; put the settings in the hprof profile"),
    refuse(["--mcp-config"], "variadic", "MCP servers come from the profile's MCP selection; add the server there"),
    pass(["--strict-mcp-config"], "none", "hprof always sets it"),
    { names: ["--plugin-dir"], arity: "one", class: "merge", reason: "adds a local plugin next to the profile's own plugin for this run" },
    refuse(["--plugin-url"], "one", "fetches unpinned remote plugin code at launch; download it and pass a local --plugin-dir"),
    refuse(["--bare"], "none", "bare mode never reads OAuth or the Keychain, which breaks the profile's identity; run ordinary claude --bare"),
    refuse(["--safe-mode"], "none", "drops the profile's selected skills and plugins; run ordinary claude --safe-mode"),
    // Print mode and output.
    pass(["--print", "-p"], "none", "non-interactive output"),
    pass(["--output-format"], "one", "output format"),
    pass(["--input-format"], "one", "input format"),
    pass(["--json-schema"], "one", "structured output"),
    pass(["--max-budget-usd"], "one", "spend cap"),
    pass(["--max-turns"], "one", "turn cap", { hidden: true }),
    pass(["--include-partial-messages"], "none", "stream output shape"),
    pass(["--include-hook-events"], "none", "stream output shape"),
    pass(["--replay-user-messages"], "none", "stream output shape"),
    pass(["--forward-subagent-text"], "none", "stream output shape"),
    pass(["--prompt-suggestions"], "optional", "output feature"),
    pass(["--no-session-persistence"], "none", "writes no transcript"),
    // Sessions. Resume decisions were made by the user: resume, continue and fork pass.
    pass(["--session-id"], "one", "names a fresh session"),
    pass(["--name", "-n"], "one", "session display name"),
    pass(["--resume", "-r"], "optional", "resumes a session under the profile's settings, plugin and MCP"),
    pass(["--continue", "-c"], "none", "continues the most recent session under the profile's settings, plugin and MCP"),
    pass(["--fork-session"], "none", "forks the resumed session into a new id"),
    pass(["--from-pr"], "optional", "resumes a PR-linked session"),
    pass(["--resume-session-at"], "one", "resume variant: resumes at a given message", { hidden: true }),
    pass(["--rewind-files"], "one", "resume variant: rewinds files to a given message", { hidden: true }),
    // Leaving the process: the profile is not applied where the session runs.
    refuse(["--teleport"], "optional", `pulls a cloud session into this process; ${CLOUD}`),
    refuse(["--cloud"], "optional", CLOUD),
    refuse(["--environment"], "one", CLOUD),
    refuse(["--desktop"], "none", "hands the session to Claude Desktop, where the profile is not applied; run ordinary claude --desktop"),
    refuse(["--bg", "--background"], "none", "the background supervisor outlives hprof's launch lock and may drop its arguments; run the session in the foreground"),
    refuse(["--exec"], "one", "runs a background shell job, not a profile session; run the command directly", { hidden: true }),
    refuse(["--tmux"], "none", "re-executes Claude in tmux, whose environment can differ from the profile's; start tmux yourself and run hprof inside it"),
    // Binary-only (no help line; docs/research/arg-passthrough/claude-code.md §2). Each redirects
    // settings, plugins, MCP, the environment or the transport the profile curates.
    refuse(["--managed-settings"], "one", "injects settings over the profile's generated settings; put them in the profile", { hidden: true }),
    refuse(["--project-config-root"], "one", "moves where project settings and context are read from; run hprof from that directory", { hidden: true }),
    refuse(["--forward-home-settings"], "one", "forwards the user's home settings into the session, past --setting-sources; use the profile's settings", { hidden: true }),
    refuse(["--instruction-dirs"], "one", "adds instruction directories the profile doesn't curate; add the skills to the profile", { hidden: true }),
    refuse(["--only-plugins"], "one", "replaces the plugin set, including the profile's own plugin; select skills in the profile", { hidden: true }),
    refuse(["--plugin-dir-no-mcp"], "one", "loads a plugin outside the profile's selection; use --plugin-dir, which is reported", { hidden: true }),
    refuse(["--channels"], "variadic", "connects MCP channel servers outside the profile's strict MCP set; add the servers to the profile", { hidden: true }),
    refuse(["--dangerously-load-development-channels"], "variadic", "loads development MCP channels outside the profile's strict MCP set", { hidden: true }),
    refuse(["--sdk-url"], "one", "routes the session through another transport, where the launch report and lock don't apply; run claude directly", { hidden: true }),
    refuse(["--env", "-e"], "variadic", "sets environment for the session past hprof's environment policy; set it in the profile's env names", { hidden: true }),
    refuse(["--setenv"], "optional", "sets environment for the session past hprof's environment policy", { hidden: true }),
    refuse(["--profile"], "one", "selects a native Claude profile, which would replace the hprof profile; choose the hprof profile instead", { hidden: true }),
    refuse(["--remote"], "optional", CLOUD, { hidden: true }),
    pass(["--remote-control"], "optional", "remote steering of this local session"),
    pass(["--remote-control-session-name-prefix"], "one", "remote control naming"),
    pass(["--worktree", "-w"], "optional", "working tree choice in the same process"),
    // UI, integrations and diagnostics.
    pass(["--ide"], "none", "IDE connection"),
    pass(["--chrome"], "none", "built-in Chrome integration"),
    pass(["--no-chrome"], "none", "built-in Chrome integration"),
    pass(["--debug", "-d"], "optional", "debug categories"),
    pass(["--debug-file"], "one", "debug log path"),
    pass(["--verbose"], "none", "verbose output"),
    pass(["--ax-screen-reader"], "none", "UI"),
    pass(["--brief"], "none", "tool toggle"),
    pass(["--autocompact"], "one", "compaction window"),
    pass(["--betas"], "variadic", "API beta headers"),
    pass(["--file"], "variadic", "downloads files at startup through the user's own auth"),
    pass(["--help", "-h"], "none", "informational"),
    pass(["--version", "-v"], "none", "informational")
  ],
  subcommands: [
    { names: ["auth", "setup-token"], class: "refuse", reason: "identity commands change the sign-in every ordinary session shares; run ordinary claude" },
    { names: ["install", "update", "upgrade"], class: "refuse", reason: "installer commands; run ordinary claude" },
    { names: ["mcp", "plugin", "plugins", "auto-mode", "import", "accept-program"], class: "refuse", reason: "writes user-level configuration hprof doesn't own; run ordinary claude, or change the hprof profile" },
    { names: ["purge"], class: "refuse", reason: "deletes shared Claude Code data; run ordinary claude purge" },
    { names: ["agents", "attach", "logs", "stop", "kill", "rm", "respawn", "daemon"], class: "refuse", reason: "background-session supervisor, not a profile session; run ordinary claude" },
    { names: ["doctor", "gateway", "ultrareview"], class: "refuse", reason: "diagnostics, gateway and cloud review are not profile sessions; run ordinary claude" }
  ]
}
