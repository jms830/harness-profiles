// Profile system prompts (manifest v2 `profiles.<id>.prompt`): schema rules, the v1 gate,
// bindable file slots, plan-time resolution into the plan id, and value-safe human output.
import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { applyBindings, manifestOrigins, SelectedBindings, splitManifest } from "../../../src/domain/bindings.ts"
import { previewConfiguration } from "../../../src/workspace/configure.ts"
import { nativeInvocation } from "../../../src/launch/invocation.ts"
import { redactPromptText } from "../../../src/cli/workspace.ts"
import { validatePortable } from "../../../src/workspace/portable.ts"
import { loadManifest, validateManifestData } from "../../../src/domain/manifest.ts"
import { planProfile } from "../../../src/domain/plan.ts"
import { selectPrompt } from "../../../src/domain/prompt.ts"
import { NativeVersion } from "../../../src/native/compose.ts"
import { summarizePlan } from "../../../src/cli/plan.ts"
import { fixture } from "./fixture.ts"

const MARKER = "PROFILE-PROMPT-MARKER: answer like a careful reviewer."

const v2 = (prompt: unknown) => {
  const f = fixture()
  f.data.version = 2
  if (prompt !== undefined) f.data.profiles.dev.prompt = prompt
  f.save()
  return f
}
const issue = (data: unknown): string => {
  const r = validateManifestData(data)
  return Result.isFailure(r) ? `${r.failure.code}: ${r.failure.message}` : "OK"
}
const plan = async (file: string, agent: "pi" | "claude" | "codex" | "omp" = "pi") => {
  const program = Effect.flatMap(loadManifest(file), (manifest) => planProfile(manifest, "dev", agent, agent === "pi" ? "strict" : "degraded"))
  const versioned = agent === "omp" ? program.pipe(Effect.provideService(NativeVersion, { read: () => Effect.succeed("19.6.1") })) : program
  return Effect.runPromise(versioned.pipe(Effect.provide(BunServices.layer)))
}
const planFailure = async (file: string) => {
  const program = Effect.flatMap(loadManifest(file), (manifest) => planProfile(manifest, "dev", "pi", "strict"))
  const exit = await Effect.runPromise(Effect.result(program).pipe(Effect.provide(BunServices.layer)))
  return Result.isFailure(exit) ? exit.failure as { code: string; message: string } : undefined
}

describe("profile prompt manifest surface", () => {
  test("accepts inline text, a file, and per-harness values; v1 manifests refuse the field", () => {
    expect(issue(v2({ text: MARKER }).data)).toBe("OK")
    expect(issue(v2({ file: "/opt/prompts/reviewer.md" }).data)).toBe("OK")
    expect(issue(v2({ text: MARKER, claude: { file: "/opt/prompts/claude.md" }, codex: { text: "codex\n\tonly" } }).data)).toBe("OK")
    expect(issue(v2({ pi: { text: MARKER } }).data)).toBe("OK")
    const v1 = fixture()
    v1.data.profiles.dev.prompt = { text: MARKER }
    expect(issue(v1.data)).toContain("requires manifest version 2")
  })

  test("refuses ambiguous, empty and unsafe values without echoing them", () => {
    const cases: Array<[unknown, string]> = [
      [{ text: MARKER, file: "/opt/p.md" }, "at most one of text or file"],
      [{}, "expected text, file or a harness value"],
      [{ pi: {} }, "prompt.pi: set exactly one of text or file"],
      [{ claude: { text: "a", file: "/opt/p.md" } }, "prompt.claude: set exactly one of text or file"],
      [{ text: "   \n " }, "expected nonempty text"],
      [{ text: "line one\r\nline two" }, "carriage returns are not allowed"],
      [{ text: "bell\u0007" }, "control characters other than newline and tab"],
      [{ text: "lone \ud800 surrogate" }, "well-formed Unicode"],
      [{ text: "x".repeat(60_001) }, "longer than 60000 characters"],
      [{ file: "relative/prompt.md" }, "machine-local absolute path"],
      [{ hermes: { text: MARKER } }, ""]
    ]
    for (const [prompt, expected] of cases) {
      const message = issue(v2(prompt).data)
      expect(message).toStartWith("MANIFEST_INVALID")
      expect(message).toContain(expected)
      expect(message).not.toContain("PROFILE-PROMPT-MARKER")
    }
    // The cap counts code points, so 60,000 astral characters are accepted.
    expect(issue(v2({ text: "\u{1F600}".repeat(60_000) }).data)).toBe("OK")
  })

  test("a harness value replaces the shared one; OMP falls back to the shared value", () => {
    const spec = { text: "shared", claude: { text: "claude" } }
    expect(selectPrompt(spec, "claude")).toMatchObject({ origin: "claude", leaf: { text: "claude" } })
    expect(selectPrompt(spec, "pi")).toMatchObject({ origin: "shared" })
    expect(selectPrompt(spec, "omp")).toMatchObject({ origin: "shared" })
    expect(selectPrompt({ pi: { text: "pi" } }, "omp")).toBeUndefined()
    expect(selectPrompt({ pi: { text: "pi" } }, "codex")).toBeUndefined()
    expect(selectPrompt(undefined, "pi")).toBeUndefined()
  })

  test("prompt files are machine-local binding slots: split keeps a null declaration; re-apply round-trips", () => {
    const manifest = { version: 2, stateRoot: "/s", sources: {}, bindings: {}, base: [], targets: {}, profiles: { dev: { purpose: "p", cwd: "/w", add: [], exclude: [], prompt: { file: "/opt/shared.md", codex: { file: "/opt/codex.md" }, claude: { text: MARKER } } } } }
    const { portable, bindings } = splitManifest(manifest, "laptop") as { portable: any; bindings: any }
    expect(bindings.profiles.dev.prompt).toEqual({ file: "/opt/shared.md", codex: { file: "/opt/codex.md" } })
    // The portable manifest still declares the prompts (bound elsewhere), and carries no local path.
    expect(portable.profiles.dev.prompt).toEqual({ file: null, codex: { file: null }, claude: { text: MARKER } })
    expect(Object.keys(manifestOrigins(portable))).not.toContain("/profiles/dev/prompt/file")
    const resolved = applyBindings(portable, bindings, "bindings:/b.json#laptop")
    expect(Result.isSuccess(resolved) && resolved.success.data).toEqual(manifest)
    expect(Result.isSuccess(resolved) && resolved.success.origins["/profiles/dev/prompt/codex/file"]).toBe("bindings:/b.json#laptop")
    const twice = applyBindings(manifest, bindings, "bindings:/b.json#laptop")
    expect(Result.isFailure(twice) && twice.failure.code).toBe("BINDINGS_AMBIGUOUS")
  })

  test("a declared prompt file never silently disappears: missing binding or no bindings fail loudly", async () => {
    const manifest = { version: 2, stateRoot: "/s", sources: {}, bindings: {}, base: [], targets: {}, profiles: { dev: { purpose: "p", cwd: "/w", add: [], exclude: [], prompt: { file: "/opt/shared.md", claude: { text: MARKER } } } } }
    const { portable, bindings } = splitManifest(manifest, "laptop") as { portable: any; bindings: any }
    delete bindings.profiles.dev.prompt
    const missing = applyBindings(portable, bindings, "bindings:/b.json#laptop")
    expect(Result.isFailure(missing) && missing.failure).toMatchObject({ code: "BINDINGS_MISSING", message: expect.stringContaining("/profiles/dev/prompt/file") })
    // Loaded without bindings, the null declaration is refused (not read as "no shared prompt").
    expect(issue({ ...manifest, profiles: { dev: { ...manifest.profiles.dev, prompt: portable.profiles.dev.prompt } } })).toContain("needs its bindings file")
    // A file-only prompt splits to { file: null }, which portable validation (repo-init, setup) accepts.
    const fileOnly = splitManifest({ ...manifest, profiles: { dev: { ...manifest.profiles.dev, prompt: { file: "/opt/shared.md" } } } }, "laptop").portable as any
    expect(fileOnly.profiles.dev.prompt).toEqual({ file: null })
    const checked = await Effect.runPromise(Effect.result(validatePortable(fileOnly, true)))
    expect(Result.isSuccess(checked)).toBe(true)
  })

  test("human workspace previews redact prompt text; other values stay", () => {
    const preview = { diff: [{ after: { profiles: { dev: { purpose: "text stays", prompt: { text: MARKER, codex: { text: "codex secret-ish" } } } } } }] }
    const shown = JSON.stringify(redactPromptText(preview))
    expect(shown).not.toContain("PROFILE-PROMPT-MARKER")
    expect(shown).not.toContain("codex secret-ish")
    expect(shown).toContain(`<prompt text: ${MARKER.length} characters, sha256 `)
    expect(shown).toContain("text stays")
    // Serialized manifest text in a change (repo-init/configure before/after) is redacted too.
    const change = { changes: [{ file: "/r/profiles.json", before: null, after: JSON.stringify({ profiles: { dev: { prompt: { text: MARKER } } } }) }] }
    const text = JSON.stringify(redactPromptText(change))
    expect(text).not.toContain("PROFILE-PROMPT-MARKER")
    expect(text).toContain("<prompt text: ")
    expect(redactPromptText("{ not json \"prompt\"")).toBe("{ not json \"prompt\"")
    // A key spelled with JSON escapes is still a prompt.
    const escaped = `{"profiles":{"dev":{"\\u0070rompt":{"text":"${MARKER}"}}}}`
    expect(JSON.parse(escaped).profiles.dev.prompt.text).toBe(MARKER)
    expect(JSON.stringify(redactPromptText({ before: escaped }))).not.toContain("PROFILE-PROMPT-MARKER")
  })

  test("configure drops a bound prompt file the proposal no longer declares (removed or replaced inline)", async () => {
    const f = v2({ file: null })
    const promptFile = path.join(f.root, "prompt.md")
    fs.writeFileSync(promptFile, `${MARKER}\n`)
    const bindingsFile = path.join(f.root, "host.local.json")
    fs.writeFileSync(bindingsFile, JSON.stringify({ version: 1, host: "h", profiles: { dev: { prompt: { file: promptFile } } } }))
    const choice = { file: bindingsFile, selectedBy: "flag" as const, host: { label: "h", selectedBy: "env:HPROF_HOST" as const } }
    const previewWith = async (prompt: unknown) => {
      const data = structuredClone(f.data)
      if (prompt === undefined) delete data.profiles.dev.prompt
      else data.profiles.dev.prompt = prompt
      const file = path.join(f.root, `proposal-${Math.random().toString(36).slice(2)}.json`)
      fs.writeFileSync(file, JSON.stringify(data))
      const program = previewConfiguration(f.file, file).pipe(Effect.provideService(SelectedBindings, choice))
      return Effect.runPromise(program.pipe(Effect.provide(BunServices.layer)) as Effect.Effect<any>)
    }
    const removed = await previewWith(undefined)
    expect(removed.profiles.find((p: any) => p.id === "dev").action).toBe("edit")
    expect(JSON.parse(removed.changes.find((c: any) => c.file === bindingsFile).after).profiles.dev).toEqual({})
    const inline = await previewWith({ text: MARKER })
    expect(inline.profiles.find((p: any) => p.id === "dev").action).toBe("edit")
    // Still declared as bound: the binding stays.
    const kept = await previewWith({ file: null })
    expect(kept.changes.some((c: any) => c.file === bindingsFile)).toBe(false)
  })

  test("the merged-argument cap applies only on Linux (macOS and Windows have no per-argument limit)", async () => {
    const f = v2(undefined)
    const plan = { agent: "claude" as const, executable: "claude", prefixArgs: [], cwd: f.root, privateRoot: f.root, selected: [], environment: {} }
    const contribution = { env: {}, envNames: [], args: [], generated: [], readiness: { ok: true }, replaceBaseArgs: { executable: "claude", prefixArgs: [], args: ["--append-system-prompt", "p".repeat(100_000)] } }
    const forwarded = ["--append-system-prompt", "u".repeat(35_000)]
    const linux = nativeInvocation(plan, "/gen", forwarded, "linux", contribution)
    expect(Result.isFailure(linux) && linux.failure.code).toBe("LAUNCH_ARGUMENT_TOO_LARGE")
    expect(Result.isSuccess(nativeInvocation(plan, "/gen", forwarded, "darwin", contribution))).toBe(true)
  })
})

test("Windows rejects an oversized OMP command line before creating the view", async () => {
  const f = v2({ text: "x".repeat(40_000) })
  f.data.targets.omp = { executable: "omp.exe", env: [] }
  f.save()
  const p = await plan(f.file, "omp")
  const contribution = {
    env: {}, envNames: [], args: [], generated: [], readiness: { ok: true },
    replaceBaseArgs: { executable: "omp.exe", prefixArgs: [], args: ["launch", "--append-system-prompt", `${"x".repeat(40_000)}\n`] }
  }
  const windows = nativeInvocation(p, path.join(p.viewRoot, p.id), [], "win32", contribution)
  expect(Result.isFailure(windows) && windows.failure.code).toBe("LAUNCH_ARGUMENT_TOO_LARGE")
  expect(Result.isSuccess(nativeInvocation(p, path.join(p.viewRoot, p.id), [], "linux", contribution))).toBe(true)

  // Bun does not quote an argv value solely because it contains a line feed.
  const maxTextLength = 32_767 - "omp.exe launch --append-system-prompt \n".length - 1
  for (const length of [maxTextLength - 1, maxTextLength, maxTextLength + 1]) {
    const base = { ...contribution.replaceBaseArgs, args: ["launch", "--append-system-prompt", `${"x".repeat(length)}\n`] }
    const result = nativeInvocation(p, p.viewRoot, [], "win32", { ...contribution, replaceBaseArgs: base })
    expect(Result.isSuccess(result)).toBe(length <= maxTextLength)
  }

  const regular = { ...contribution, replaceBaseArgs: { executable: "omp.exe", prefixArgs: [], args: ["--append-system-prompt", "x".repeat(32_690)] } }
  expect(Result.isSuccess(nativeInvocation(p, p.viewRoot, ["short word"], "win32", regular))).toBe(true)
  const quoted = ` ${"\\\"".repeat(16)}`
  const long = nativeInvocation(p, p.viewRoot, [quoted], "win32", regular)
  expect(Result.isFailure(long) && long.failure.code).toBe("LAUNCH_ARGUMENT_TOO_LARGE")
})

describe("profile prompt planning", () => {
  test("the plan describes the prompt without its text, and the plan id follows the text", async () => {
    const without = await plan(v2(undefined).file)
    expect(without.prompt).toBeUndefined()
    const first = await plan(v2({ text: MARKER }).file)
    expect(first.prompt).toMatchObject({ origin: "shared", source: "inline", path: null, characters: MARKER.length })
    expect(first.prompt!.delivery).toContain("--append-system-prompt")
    const human = summarizePlan(first)
    expect(human).toContain(`prompt       prompt (inline): ${MARKER.length} characters`)
    expect(human).not.toContain("PROFILE-PROMPT-MARKER")
    expect(JSON.stringify(first.prompt)).not.toContain("PROFILE-PROMPT-MARKER")
    const edited = await plan(v2({ text: `${MARKER} Edited.` }).file)
    expect(edited.id).not.toBe(first.id)
  })

  test("OMP delivers a literal argument and includes the overlay in the generation plan", async () => {
    const withOmp = (prompt: unknown) => {
      const f = v2(prompt)
      f.data.targets.omp = { executable: path.join(f.root, "no-such-omp"), env: [] }
      f.save()
      return f
    }
    const shared = await plan(withOmp({ text: MARKER }).file, "omp")
    expect(shared.prompt).toMatchObject({ origin: "shared", source: "inline", characters: MARKER.length })
    expect(shared.prompt!.delivery).toContain("--append-system-prompt")
    expect(shared.nativeControls).toContain("--append-system-prompt <literal profile prompt; replaces APPEND_SYSTEM.md>")
    expect(shared.generated).toEqual([{ relative: "hprof-omp.yml", content: expect.stringContaining(JSON.stringify(path.join(shared.viewRoot, shared.id, "skills"))) }])
    expect(shared.launch && "args" in shared.launch ? shared.launch.args.slice(-2) : shared.launch).toEqual(["--append-system-prompt", `${MARKER}\n`])
    expect(shared.launch && "notices" in shared.launch && shared.launch.notices).toContain("hprof: the OMP profile prompt replaces project and user APPEND_SYSTEM.md; OMP's base prompt still applies.")
    expect(JSON.stringify(shared.prompt)).not.toContain("PROFILE-PROMPT-MARKER")
    const others = await plan(withOmp({ pi: { text: MARKER }, claude: { text: MARKER } }).file, "omp")
    expect(others.prompt).toBeUndefined()
    expect(others.generated?.map((file) => file.relative)).toEqual(["hprof-omp.yml"])
    expect(others.launch && "args" in others.launch ? others.launch.args : others.launch).not.toContain("--append-system-prompt")
    // prompt.omp replaces the shared value for OMP only.
    const own = await plan(withOmp({ text: MARKER, omp: { text: "OMP only." } }).file, "omp")
    expect(own.prompt).toMatchObject({ origin: "omp", characters: 9 })
    expect(own.launch && "args" in own.launch ? own.launch.args.slice(-2) : own.launch).toEqual(["--append-system-prompt", "OMP only.\n"])
  })

  test("a file is read at plan time: BOM dropped, edits change the plan id, the path is reported", async () => {
    const f = v2(undefined)
    const file = path.join(f.root, "prompt.md")
    fs.writeFileSync(file, `﻿${MARKER}\n`)
    f.data.profiles.dev.prompt = { file }
    f.save()
    const first = await plan(f.file)
    expect(first.prompt).toMatchObject({ source: "file", path: file, characters: MARKER.length + 1 })
    fs.writeFileSync(file, `${MARKER} Edited.\n`)
    const second = await plan(f.file)
    expect(second.id).not.toBe(first.id)
    expect(summarizePlan(second)).not.toContain("PROFILE-PROMPT-MARKER")
  })

  test("unreadable, non-UTF-8, unsafe and state-root files refuse the plan with typed, value-safe codes", async () => {
    const f = v2(undefined)
    const setFile = (file: string) => { f.data.profiles.dev.prompt = { file }; f.save() }
    setFile(path.join(f.root, "missing.md"))
    expect(await planFailure(f.file)).toMatchObject({ code: "PLAN_PROMPT_UNREADABLE" })
    setFile(path.join(f.root, "work"))
    expect(await planFailure(f.file)).toMatchObject({ code: "PLAN_PROMPT_UNREADABLE", message: expect.stringContaining("not a regular file") })
    const latin1 = path.join(f.root, "latin1.md")
    fs.writeFileSync(latin1, Buffer.from([0x63, 0x61, 0x66, 0xe9]))
    setFile(latin1)
    expect(await planFailure(f.file)).toMatchObject({ code: "PLAN_PROMPT_INVALID", message: expect.stringContaining("expected UTF-8 text") })
    const crlf = path.join(f.root, "crlf.md")
    fs.writeFileSync(crlf, `${MARKER}\r\n`)
    setFile(crlf)
    const refused = await planFailure(f.file)
    const message = String(refused?.message)
    expect(refused?.code).toBe("PLAN_PROMPT_INVALID")
    expect(message).toContain("carriage returns")
    expect(message).not.toContain("PROFILE-PROMPT-MARKER")
    fs.mkdirSync(f.data.stateRoot, { recursive: true })
    const inState = path.join(f.data.stateRoot, "prompt.md")
    fs.writeFileSync(inState, MARKER)
    setFile(inState)
    expect(await planFailure(f.file)).toMatchObject({ code: "PLAN_PROMPT_INVALID", message: expect.stringContaining("outside the state root") })
    // A link from outside into the state root is refused by its real path.
    const link = path.join(os.tmpdir(), `hprof-prompt-link-${process.pid}.md`)
    fs.rmSync(link, { force: true })
    fs.symlinkSync(inState, link)
    try {
      setFile(link)
      expect(await planFailure(f.file)).toMatchObject({ code: "PLAN_PROMPT_INVALID" })
    } finally {
      fs.rmSync(link, { force: true })
    }
  })
})
