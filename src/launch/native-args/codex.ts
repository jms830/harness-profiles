/**
 * Codex 0.171.0 argument inventory, from `codex --help`, `codex exec --help`, the
 * `exec` children and every passing subcommand's help (clap). The validator is not
 * scope-aware, so options are the union over those scopes; options that exist only
 * under refused subcommands are covered by the subcommand refusal.
 * Research: docs/research/arg-passthrough/codex-omp.md.
 *
 * clap accepts `--long value`, `--long=value`, `-Xvalue` and `-X=value`, does not
 * prefix-match long names, and dispatches a subcommand only on the first positional.
 */
import type { NativeArgInventory, OptionSpec, ValueVerdict } from "./types.ts"

const pass = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string, extra: Partial<OptionSpec> = {}): OptionSpec =>
  ({ names, arity, class: "pass", reason, ...extra })
const refuse = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string): OptionSpec =>
  ({ names, arity, class: "refuse", reason })

const UNPARSEABLE = "the key can't be read safely (quoted, empty or spaced segment); write a plain dotted key such as model or features.<name>"

/** First dotted segment of a `-c` key → why it breaks the profile boundary (research §3). */
const REFUSED_SEGMENTS: ReadonlyMap<string, string> = new Map([
  ...["skills", "project_doc_max_bytes", "project_doc_fallback_filenames"].map((k) =>
    [k, `${k} would replace hprof's own overlay (the last -c wins) and bring back ambient skills or AGENTS.md; change the hprof profile instead`] as const),
  ["mcp_servers", "MCP servers come from the profile's MCP selection; add the server there"],
  ...[
    "cli_auth_credentials_store", "forced_login_method", "forced_chatgpt_workspace_id", "mcp_oauth_credentials_store", "model_providers",
    "openai_base_url", "chatgpt_base_url", "experimental_realtime_ws_base_url", "experimental_realtime_webrtc_call_base_url",
    "experimental_thread_store_endpoint", "apps_mcp_product_sku"
  ].map((k) => [k, `${k} changes where the shared credential is stored or sent; configure providers and sign-in in ordinary codex`] as const),
  ...["profile", "profiles"].map((k) =>
    [k, `${k} selects another config layer; put the settings in the hprof profile or pass the individual keys with -c`] as const),
  ...["sqlite_home", "log_dir", "experimental_thread_store", "allow_symlinked_codex_home"].map((k) =>
    [k, `${k} moves state out of, or relaxes protection of, the profile's private Codex home; keep the default`] as const),
  ...["projects", "plugins", "marketplaces", "agents"].map((k) =>
    [k, `${k} re-enables project, plugin or agent config discovery that the profile suppresses; add skills and MCP through the profile`] as const)
])

/**
 * `-c key=value`: the key is the text before the first `=`, trimmed, as Codex reads it;
 * its first dotted segment decides. Messages name only known keys, never the value.
 */
export const codexConfigOverride = (override: string): ValueVerdict => {
  const eq = override.indexOf("=")
  if (eq === -1) return { class: "refuse", reason: "Invalid override (missing '='); write -c key=value" }
  const key = override.slice(0, eq).trim()
  const dot = key.indexOf(".")
  const seg0 = dot === -1 ? key : key.slice(0, dot)
  if (seg0 === "" || /["'\s]/.test(seg0)) return { class: "refuse", reason: UNPARSEABLE }
  const refused = REFUSED_SEGMENTS.get(seg0)
  if (refused !== undefined) return { class: "refuse", reason: refused }
  if (seg0 === "developer_instructions") {
    return dot === -1
      ? { class: "merge", rule: "codex-developer-instructions", reason: "combined with the profile's prompt and skill references (hprof's text first)" }
      : { class: "refuse", reason: "developer_instructions is a string; write -c developer_instructions=<text>" }
  }
  // Later quoted segments would be a parser differential (Codex treats quotes as part of the name).
  if (/["']/.test(key) || key.split(".").some((segment) => segment.trim() === "" || segment !== segment.trim())) {
    return { class: "refuse", reason: UNPARSEABLE }
  }
  return { class: "pass" }
}

const REMOTE = "the session runs on a remote app server with its own home, auth and config, so the profile does not apply; run hprof on that host"

export const codexInventory: NativeArgInventory = {
  agent: "codex",
  version: "0.171.0",
  captured: true,
  help: [
    { args: ["--help"] },
    { args: ["exec", "--help"] },
    { args: ["exec", "resume", "--help"] },
    { args: ["exec", "fork", "--help"] },
    { args: ["exec", "review", "--help"] },
    ...["review", "resume", "fork", "agents", "queue", "archive", "unarchive", "delete", "apply", "completion", "doctor", "debug", "sandbox", "features", "migrate-rollouts", "migrate-nfs-db"]
      .map((sub) => ({ args: [sub, "--help"] })),
    { args: ["debug", "prompt-input", "--help"] }
  ],
  syntax: { inlineValue: "all", unknownLong: "pass", subcommandAt: "first-positional", shortBundling: true },
  options: [
    // Every subcommand.
    { names: ["--config", "-c"], arity: "one", class: "pass", reason: "config override; decided per key", value: codexConfigOverride },
    pass(["--enable"], "one", "same as -c features.<name>=true; hprof sets no features"),
    pass(["--disable"], "one", "same as -c features.<name>=false; hprof sets no features"),
    pass(["--strict-config"], "none", "stricter config parsing"),
    refuse(["--remote"], "one", REMOTE),
    refuse(["--remote-auth-token-env"], "one", `only meaningful with --remote; ${REMOTE}`),
    refuse(["--profile", "-p"], "one", "layers an unowned <name>.config.toml from the profile's private home; put the settings in the hprof profile or pass them with -c"),
    // Root (interactive) and exec.
    // -i is variadic on root, exec, resume and fork but single-valued on `exec resume` / `exec fork`.
    // Variadic is the safe assumption: values stop at the next option-looking token either way, so no
    // option hides inside them, and at root (where a subcommand is recognised) clap swallows the same words.
    pass(["--image", "-i"], "variadic", "prompt attachment"),
    pass(["--model", "-m"], "one", "model choice"),
    pass(["--oss"], "none", "built-in local provider"),
    pass(["--local-provider"], "one", "local provider choice"),
    pass(["--sandbox", "-s"], "one", "sandbox mode"),
    pass(["--approve-for-me"], "none", "approval mode"),
    pass(["--dangerously-bypass-approvals-and-sandbox"], "none", "approval and sandbox mode"),
    pass(["--dangerously-bypass-hook-trust"], "none", "hook trust for this invocation only"),
    pass(["--cd", "-C"], "one", "working root"),
    pass(["--worktree"], "none", "managed git worktree"),
    pass(["--add-dir"], "one", "extra writable directory"),
    pass(["--ask-for-approval", "-a"], "one", "approval mode (root only)"),
    pass(["--search"], "none", "web search tool (root only)"),
    pass(["--no-alt-screen"], "none", "TUI display"),
    pass(["--no-daemon"], "none", "skips the background server"),
    // exec and its children.
    pass(["--thread-source"], "one", "metadata label"),
    pass(["--cyber-access-program"], "one", "request parameter"),
    pass(["--skip-git-repo-check"], "none", "allows a run outside a repo"),
    refuse(["--trust"], "none", "persists project trust in the profile's home, so later launches load that project's MCP servers, hooks and rules outside the selection; trust the project in ordinary codex"),
    pass(["--ephemeral"], "none", "no session persistence"),
    pass(["--ignore-user-config"], "none", "ignores the profile home's config.toml, which hprof doesn't write; hprof's -c overlays still apply"),
    pass(["--ignore-rules"], "none", "execpolicy mode"),
    pass(["--output-schema"], "one", "output shape file"),
    pass(["--color"], "one", "output colour"),
    pass(["--json"], "none", "output format"),
    pass(["--output-last-message", "-o"], "one", "output file"),
    // Session subcommands (resume, fork, queue, archive, delete): the store is the profile's private home.
    pass(["--last"], "none", "newest session in the profile's private home"),
    pass(["--all"], "none", "drops the cwd filter (resume, fork, doctor)"),
    pass(["--include-non-interactive"], "none", "picker filter"),
    pass(["--uncommitted"], "none", "review target"),
    pass(["--base"], "one", "review target"),
    pass(["--commit"], "one", "review target"),
    pass(["--title"], "one", "review title"),
    pass(["--thread"], "one", "session address (queue, migrate-rollouts)"),
    pass(["--message"], "one", "queued message"),
    pass(["--resume"], "none", "queue: resume the session after queueing"),
    pass(["--force"], "none", "delete without confirmation, profile sessions only"),
    // Utility subcommands.
    pass(["--network-only"], "none", "doctor scope"),
    pass(["--summary"], "none", "doctor output"),
    pass(["--no-color"], "none", "doctor output"),
    pass(["--ascii"], "none", "doctor output"),
    pass(["--permission-profile", "-P"], "one", "sandbox permission profile"),
    pass(["--include-managed-config"], "none", "sandbox config"),
    pass(["--allow-unix-socket"], "one", "sandbox socket allowance"),
    pass(["--log-denials"], "none", "sandbox logging"),
    pass(["--sandbox-state-json"], "one", "sandbox state"),
    pass(["--sandbox-state-readable-root"], "one", "sandbox state"),
    pass(["--sandbox-state-disable-network"], "none", "sandbox state"),
    pass(["--apply"], "none", "migrate-rollouts of the profile's own store"),
    pass(["--max-mib-per-second"], "one", "migrate-rollouts throttle"),
    pass(["--verbose"], "none", "migrate-rollouts output"),
    pass(["--staging-dir"], "one", "migrate-nfs-db staging"),
    pass(["--help", "-h"], "none", "informational"),
    pass(["--version", "-V"], "none", "informational")
  ],
  subcommands: [
    { names: ["exec", "e"], class: "pass", reason: "curated non-interactive launch" },
    { names: ["review"], class: "pass", reason: "agent run with the profile's config" },
    { names: ["resume", "fork"], class: "pass", reason: "sees only sessions in the profile's private home" },
    { names: ["agents", "queue", "archive", "unarchive", "delete"], class: "pass", reason: "session management confined to the profile's private home" },
    { names: ["apply", "a"], class: "pass", reason: "applies a Codex Cloud diff to the cwd; leaves the boundary alone" },
    { names: ["completion", "doctor", "debug", "features", "migrate-rollouts", "migrate-nfs-db", "help"], class: "pass", reason: "utility over the profile's private home" },
    { names: ["sandbox"], class: "pass", reason: "runs a command in Codex's sandbox with no agent context; the command's own arguments are not Codex options", commandAfter: true },
    { names: ["login", "logout"], class: "refuse", reason: "changes the shared credential every sharer uses; run ordinary codex login or logout" },
    { names: ["mcp"], class: "refuse", reason: "MCP servers come from the profile's MCP selection; add the server there" },
    { names: ["plugin"], class: "refuse", reason: "installs skill and MCP bundles outside the profile's selection; change the hprof profile" },
    { names: ["app-server", "remote-control"], class: "refuse", reason: "protocol clients can send config argv validation can't see; run ordinary codex" },
    { names: ["exec-server"], class: "refuse", reason: "standalone execution service with its own credentials; run ordinary codex" },
    { names: ["cloud"], class: "refuse", reason: "runs tasks remotely, outside the profile; run ordinary codex cloud" },
    { names: ["app"], class: "refuse", reason: "launches the Desktop app, outside hprof; run ordinary codex app" },
    { names: ["update"], class: "refuse", reason: "installer; run ordinary codex update" }
  ]
}
