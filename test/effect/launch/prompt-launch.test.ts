// Profile prompts at the launch seam: curated prompt arguments (as the v2 compositions emit them)
// combined with forwarded prompt flags through nativeInvocation. Append channels combine; a
// forwarded replace flag passes through and never displaces the profile prompt.
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { defaultContribution, type LaunchContribution, nativeInvocation } from "../../../src/launch/invocation.ts"
import { extensionNotice } from "../../../src/launch/lifetime.ts"
import { fixture } from "../domain/fixture.ts"
import { current } from "../views/helpers.ts"

const PROFILE = "PROFILE_PROMPT_MARKER"
const composed = (executable: string, args: ReadonlyArray<string>): LaunchContribution =>
  ({ ...defaultContribution, replaceBaseArgs: { executable, prefixArgs: [], args } })
const invoke = async (agent: "pi" | "claude" | "codex", contribution: LaunchContribution, forwarded: ReadonlyArray<string>) => {
  const plan = { ...(await current(fixture())), agent }
  return Result.getOrThrow(nativeInvocation(plan, "/gen", forwarded, "linux", contribution))
}
const occurrences = (args: ReadonlyArray<string>, flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []))

describe("Claude Code v2 launch with a profile prompt", () => {
  const claude = (prompt?: string) => composed("claude", [
    "--setting-sources", "", "--settings", "/gen/settings.json", "--plugin-dir", "/gen",
    ...(prompt === undefined ? [] : ["--append-system-prompt", prompt]),
    "--strict-mcp-config"
  ])

  test("a forwarded append is merged after the profile prompt; a forwarded replace passes through beside it", async () => {
    const inv = await invoke("claude", claude(PROFILE), ["--append-system-prompt", "FORWARDED", "--system-prompt", "REPLACE", "-p", "hi"])
    expect(occurrences(inv.args, "--append-system-prompt")).toEqual([`${PROFILE}\n\nFORWARDED`])
    expect(occurrences(inv.args, "--system-prompt")).toEqual(["REPLACE"])
    expect(inv.args.slice(-4)).toEqual(["--system-prompt", "REPLACE", "-p", "hi"])
    expect(extensionNotice(inv)).toContain("--append-system-prompt (appended after the profile's own system prompt text)")
    expect(extensionNotice(inv)).not.toContain("FORWARDED")
  })

  test("a forwarded --system-prompt-file and --append-system-prompt-file pass through; the profile append stays", async () => {
    const inv = await invoke("claude", claude(PROFILE), ["--system-prompt-file", "/tmp/replace.md", "--append-system-prompt-file", "/tmp/more.md"])
    expect(occurrences(inv.args, "--append-system-prompt")).toEqual([PROFILE])
    expect(inv.args.slice(-4)).toEqual(["--system-prompt-file", "/tmp/replace.md", "--append-system-prompt-file", "/tmp/more.md"])
  })

  test("a merged value over the native argument limit is refused by name, value-safe; unmerged arguments are not checked", async () => {
    const plan = { ...(await current(fixture())), agent: "claude" as const }
    const big = nativeInvocation(plan, "/gen", ["--append-system-prompt", "U".repeat(32_000)], "linux", claude(`${PROFILE}${"p".repeat(100_000)}`))
    expect(Result.isFailure(big) && big.failure.code).toBe("LAUNCH_ARGUMENT_TOO_LARGE")
    const message = Result.isFailure(big) ? big.failure.message : ""
    expect(message).toContain("--append-system-prompt")
    expect(message).not.toContain(PROFILE)
    expect(message).not.toContain("UUUU")
    // No merge (no profile prompt): hprof does not police the caller's own argument sizes.
    expect(Result.isSuccess(nativeInvocation(plan, "/gen", ["--append-system-prompt", "U".repeat(140_000)], "linux", claude()))).toBe(true)
  })

  test("no profile prompt: a forwarded append is the only one and passes unchanged", async () => {
    const inv = await invoke("claude", claude(), ["--append-system-prompt", "FORWARDED"])
    expect(occurrences(inv.args, "--append-system-prompt")).toEqual(["FORWARDED"])
  })
})

describe("Codex launch with a profile prompt", () => {
  const overlay = `developer_instructions=${JSON.stringify(`${PROFILE}\n\nOperator-selected canonical skill references: "/canon/alpha/SKILL.md".`)}`
  const codex = composed("codex", ["-c", "project_doc_max_bytes=0", "-c", overlay])
  const instructions = (args: ReadonlyArray<string>) => {
    const values = occurrences(args, "-c").filter((v) => v!.startsWith("developer_instructions="))
    expect(values).toHaveLength(1)
    return JSON.parse(values[0]!.slice("developer_instructions=".length)) as string
  }

  test("every forwarded spelling collapses into the one overlay, caller's last value after hprof's text", async () => {
    const inv = await invoke("codex", codex, ["-c", 'developer_instructions="first"', "--config", "developer_instructions='last'", "exec", "hi"])
    const text = instructions(inv.args)
    expect(text.startsWith(`${PROFILE}\n\nOperator-selected`)).toBe(true)
    expect(text.endsWith("\n\nlast")).toBe(true)
    expect(text).not.toContain("first")
    expect(inv.args.slice(-2)).toEqual(["exec", "hi"])
  })

  test("caller TOML escapes are decoded as Codex would read them (\\U, \\u, \\t)", async () => {
    const inv = await invoke("codex", codex, ["-c", 'developer_instructions="smile \\U0001F600 \\u00e9\\tend"'])
    expect(instructions(inv.args).endsWith("\n\nsmile \u{1F600} \u00e9\tend")).toBe(true)
  })

  test("caller text with a lone surrogate still yields valid TOML (U+FFFD, never a \\ud escape)", async () => {
    const inv = await invoke("codex", codex, ["-c", "developer_instructions=bad \ud800 text"])
    const raw = occurrences(inv.args, "-c").find((v) => v!.startsWith("developer_instructions="))!
    expect(raw).not.toMatch(/\\ud[89ab]/i)
    expect(instructions(inv.args).endsWith("bad � text")).toBe(true)
  })
})

describe("Pi launch with a profile prompt", () => {
  test("forwarded prompt flags follow the curated append pair untouched (Pi accumulates appends)", async () => {
    const pi = composed("pi", ["--no-skills", "--append-system-prompt", "/gen/hprof-profile-prompt.md"])
    const inv = await invoke("pi", pi, ["--append-system-prompt", "FORWARDED", "--system-prompt", "REPLACE"])
    expect(occurrences(inv.args, "--append-system-prompt")).toEqual(["/gen/hprof-profile-prompt.md", "FORWARDED"])
    expect(occurrences(inv.args, "--system-prompt")).toEqual(["REPLACE"])
  })
})
