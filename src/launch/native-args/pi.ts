/**
 * Pi 1.4.0 argument inventory, from `pi --no-extensions --help` (plain `--help`
 * also lists flags of whatever extensions this machine loads) and Pi's parser
 * (dist/cli/args.js). Research: docs/research/arg-passthrough/pi.md.
 *
 * Unknown long options are deferred: they are extension flags, which Pi checks
 * against the loaded extensions after they load (`Unknown option: --x`).
 */
import type { NativeArgInventory, OptionSpec, ValueVerdict } from "./types.ts"

const pass = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string, extra: Partial<OptionSpec> = {}): OptionSpec =>
  ({ names, arity, class: "pass", reason, ...extra })

/** Local paths and the in-process builtins only: remote sources install code at launch, which breaks offline. */
const extensionSource = (value: string): ValueVerdict => {
  if (/^(npm|git|github|gitlab|https?|ssh|git\+[a-z]+):/i.test(value) || /^[\w.-]+@[\w.-]+:/.test(value)) {
    return { class: "refuse", reason: "remote extension sources install code at launch and break offline; install it locally and pass -e <path>" }
  }
  if (value === "builtin:mcp") return { class: "refuse", reason: "MCP servers come from the profile's MCP selection; add the server there" }
  return { class: "merge", reason: "adds an extension to the profile's selection for this run" }
}

/** A session id stays in the profile's private store; a path can open any session file on the machine. */
const sessionTarget = (value: string): ValueVerdict =>
  value.includes("/") || value.includes("\\") || value.endsWith(".jsonl")
    ? { class: "refuse", reason: "a session file path can open sessions outside the profile's private session store; pass a session id" }
    : { class: "pass" }

export const piInventory: NativeArgInventory = {
  agent: "pi",
  version: "1.4.0",
  captured: true,
  help: [{ args: ["--no-extensions", "--help"], stopAt: "Extensions can register additional flags" }],
  syntax: { inlineValue: "unknown-only", unknownLong: "defer", subcommandAt: "first-arg", shortBundling: false },
  options: [
    pass(["--provider"], "one", "model choice"),
    pass(["--model"], "one", "model choice (`id[:thinking]`)"),
    { names: ["--api-key"], arity: "one", class: "refuse", reason: "a credential in argv overrides the profile's identity and lands in process listings; set the provider's API key env var or sign in with ordinary pi" },
    pass(["--system-prompt"], "one", "replaces Pi's default prompt; skills, extensions, context files and the profile prompt are unaffected"),
    pass(["--append-system-prompt"], "one", "Pi accumulates appended text, after the profile prompt when the profile sets one"),
    pass(["--mode"], "one", "output mode"),
    pass(["--print", "-p"], "none", "output mode"),
    pass(["--continue", "-c"], "none", "continues within the profile's private session store"),
    pass(["--resume", "-r"], "none", "picks from the profile's private session store"),
    pass(["--session"], "one", "session id within the profile's private store", { value: sessionTarget }),
    pass(["--session-id"], "one", "session identity within the profile's private store"),
    pass(["--fork"], "one", "reads the source session and writes the fork into the profile's private store"),
    { names: ["--session-dir"], arity: "one", class: "refuse", reason: "moves session storage out of the profile's private root; sessions always live in the profile" },
    pass(["--no-session"], "none", "ephemeral session"),
    pass(["--name", "-n"], "one", "session display name"),
    pass(["--models"], "one", "model cycling scope"),
    pass(["--no-tools", "-nt"], "none", "narrows tools"),
    pass(["--no-builtin-tools", "-nbt"], "none", "narrows tools"),
    pass(["--tools", "-t"], "one", "tool allowlist"),
    pass(["--exclude-tools", "-xt"], "one", "tool denylist"),
    pass(["--thinking"], "one", "thinking level"),
    { names: ["--extension", "-e"], arity: "one", class: "merge", reason: "adds an extension to the profile's selection for this run", value: extensionSource },
    pass(["--no-extensions", "-ne"], "none", "hprof already sets it"),
    { names: ["--no-mcp"], arity: "none", class: "merge", rule: "pi-no-mcp", reason: "drops the profile's MCP servers for this run (Pi's flag alone only disables built-in MCP)" },
    { names: ["--skill"], arity: "one", class: "merge", reason: "adds a skill to the profile's selection for this run" },
    pass(["--no-skills", "-ns"], "none", "hprof already sets it; explicit skills still load"),
    { names: ["--prompt-template"], arity: "one", class: "merge", reason: "adds a prompt template to the profile's selection for this run" },
    pass(["--no-prompt-templates", "-np"], "none", "hprof already sets it"),
    { names: ["--theme"], arity: "one", class: "merge", reason: "adds a theme to the profile's selection for this run" },
    pass(["--use-theme"], "one", "UI only"),
    pass(["--no-themes"], "none", "hprof already sets it"),
    pass(["--no-context-files", "-nc"], "none", "hprof already sets it"),
    pass(["--export"], "one", "exports a session file to HTML and exits"),
    pass(["--list-models"], "optional", "read-only"),
    pass(["--verbose"], "none", "startup UI"),
    pass(["--tui-mode"], "one", "UI only"),
    pass(["--approve", "-a"], "none", "trusts project-local settings and SYSTEM.md for this run; discovery of skills, extensions and context files stays off"),
    pass(["--no-approve", "-na"], "none", "hprof already sets it"),
    pass(["--offline"], "none", "hprof forces offline anyway"),
    pass(["--help", "-h"], "none", "informational"),
    pass(["--version", "-v"], "none", "informational")
  ],
  subcommands: [
    { names: ["install", "remove", "uninstall", "update", "list", "config"], class: "refuse", reason: "package management writes settings hprof owns; run ordinary pi" },
    { names: ["auth"], class: "refuse", reason: "identity commands; run ordinary pi auth" },
    { names: ["mcp"], class: "refuse", reason: "MCP servers come from the profile's MCP selection; run ordinary pi mcp" }
  ]
}
