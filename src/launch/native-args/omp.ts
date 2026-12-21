/**
 * OMP 19.4.1 argument inventory. OMP is not installed and no help was captured
 * (docs/research/arg-passthrough/codex-omp.md §6), so this is an allowlist of what
 * hprof already records: the forwardable options (docs/implementation/effect-rewrite/omp.md)
 * and the subcommand words from OMP's cli-commands.ts (OMP_SUBCOMMANDS). Anything else is
 * refused, as before; `--opt=value` is refused for these options, as before.
 */
import { OMP_SUBCOMMANDS } from "../../native/omp/context.ts"
import type { NativeArgInventory, OptionSpec } from "./types.ts"

const pass = (names: ReadonlyArray<string>, arity: OptionSpec["arity"], reason: string): OptionSpec =>
  ({ names, arity, class: "pass", reason })

export const ompInventory: NativeArgInventory = {
  agent: "omp",
  version: "19.4.1",
  captured: false,
  help: [],
  syntax: { inlineValue: "unknown-only", unknownLong: "refuse", subcommandAt: "first-positional", shortBundling: false },
  options: [
    pass(["--model"], "one", "model choice"),
    pass(["--thinking"], "one", "thinking level"),
    pass(["--mode"], "one", "output mode"),
    {
      names: ["--session-id"],
      arity: "one",
      class: "merge",
      reason: "opens a named session scoped to the profile and working directory",
      value: (id) => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) && id.length === 36
        ? { class: "pass" }
        : { class: "refuse", reason: "expected a lowercase UUID" }
    },
    pass(["--print", "-p"], "none", "non-interactive output"),
    pass(["--no-session"], "none", "ephemeral session"),
    pass(["--offline"], "none", "offline mode"),
    pass(["--no-ui"], "none", "UI"),
    pass(["--help", "-h"], "none", "informational"),
    pass(["--version", "-v"], "none", "informational"),
    { names: ["--append-system-prompt"], arity: "one", class: "refuse", reason: "OMP keeps only the last --append-system-prompt, so a forwarded one would replace the profile prompt; put the text in the profile's prompt" }
  ],
  subcommands: [{
    names: OMP_SUBCOMMANDS,
    class: "refuse",
    reason: "native subcommands are not curated fresh launches; run ordinary omp"
  }]
}
