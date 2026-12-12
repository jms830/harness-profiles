// Forwarded Pi arguments on the generated sdk-host, run against the REAL installed Pi 1.4.0
// (synthetic base/private/project/HOME, PI_OFFLINE=1). No model request is ever sent: a test
// extension handles the initial input (`input` → handled) and records what the session saw.
import { BunFileSystem } from "@effect/platform-bun"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { describePiContext, inspectPiContext, piLaunchContribution, type PiLaunchContribution, PROFILE_PROMPT_FILE, resolvePiPolicy } from "../../../src/native/pi/context.ts"

const PI = path.join(os.homedir(), ".pi/agent/install/releases/1.4.0/node_modules/@earendil-works/pi-coding-agent")
const NODE = Bun.which("node")
const available = NODE !== null && fs.existsSync(path.join(PI, "dist/index.js"))

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const skill = (name: string) => `---\nname: ${name}\ndescription: fixture skill ${name}\n---\n# ${name}\n`

/** Muster-like extension: registers a string flag and records the session it sees on the first input. */
const musterLike = (record: string) => `import { writeFileSync } from "node:fs";
export default function (pi) {
  pi.registerFlag("compact-at", { type: "string", description: "fixture flag" });
  pi.on("input", (event, ctx) => {
    writeFileSync(${JSON.stringify(record)}, JSON.stringify({
      text: event.text,
      flag: pi.getFlag("compact-at"),
      sessionId: ctx.sessionManager.getSessionId(),
      sessionFile: ctx.sessionManager.getSessionFile(),
      name: ctx.sessionManager.getSessionName(),
      systemPrompt: ctx.getSystemPrompt(),
      trusted: ctx.isProjectTrusted(),
      commands: pi.getCommands().map((c) => c.name),
      tools: pi.getActiveTools(),
    }));
    return { action: "handled" };
  });
}\n`
const loadMarker = (file: string) => `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(file)}, "1"); }\n`

const setup = async (prompt?: string) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-pi-args-")))
  roots.push(root)
  const base = path.join(root, "base")
  write(path.join(base, "models.json"), JSON.stringify({ providers: { fakeprov: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fake-key-not-real", models: [{ id: "fake-model" }, { id: "fake-private" }] } } }))
  write(path.join(base, "auth.json"), JSON.stringify({}))
  write(path.join(base, "settings.json"), JSON.stringify({ defaultProvider: "fakeprov", defaultModel: "fake-private" }))
  const proj = path.join(root, "proj")
  write(path.join(proj, "prompt.md"), "PROMPT_FILE_BODY\n")
  write(path.join(root, "canonical", "alpha", "SKILL.md"), skill("alpha"))
  write(path.join(root, "extra", "extra-skill", "SKILL.md"), skill("extra-skill"))
  write(path.join(root, "ext", "muster.mjs"), musterLike(path.join(root, "record.json")))
  write(path.join(root, "ext", "mcp-like.mjs"), loadMarker(path.join(root, "mcp-loaded")))

  const privateRoot = path.join(root, "state", "native")
  const policy = resolvePiPolicy({ baseAgentDir: base, package: { root: PI, node: NODE! }, providerModules: [] })
  const facts = await Effect.runPromise(inspectPiContext(policy, {}).pipe(Effect.provide(BunFileSystem.layer)))
  const description = describePiContext(policy, facts, {}, privateRoot)
  const generation = path.join(root, "state", "generations", "g1")
  // A stand-in for the profile's generated MCP module: loading it leaves a marker.
  const result = piLaunchContribution(description, {
    target: { executable: "pi", prefixArgs: [] },
    skills: ["alpha"],
    profilePreferences: {},
    mcp: { extensions: [path.join(root, "ext", "mcp-like.mjs")], builtins: [] },
    ...(prompt === undefined ? {} : { prompt })
  })
  if (Result.isFailure(result)) throw new Error(result.failure.message)
  const c: PiLaunchContribution = result.success
  for (const g of c.generated) write(path.join(generation, g.relative), g.content)
  fs.mkdirSync(path.join(generation, "skills"))
  fs.symlinkSync(path.join(root, "canonical", "alpha"), path.join(generation, "skills", "alpha"))
  write(path.join(privateRoot, "settings.json"), JSON.stringify(c.settings))
  write(path.join(generation, "settings.json"), JSON.stringify(c.settings))
  return { root, proj, privateRoot, generation, c, record: path.join(root, "record.json"), mcpMarker: path.join(root, "mcp-loaded") }
}

const host = (s: Awaited<ReturnType<typeof setup>>, args: ReadonlyArray<string>, stdin = "") =>
  new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    const env = { PATH: process.env.PATH!, HOME: path.join(s.root, "home"), TMPDIR: os.tmpdir(), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0", ...s.c.env }
    // The contribution's curated arguments (host module, profile prompt) with `{generated}` resolved, then the forwarded ones.
    const curated = s.c.args.map((a) => (typeof a === "string" ? a : path.join(s.generation, a.generated)))
    const child = spawn(s.c.executable, [...curated, ...args], { cwd: s.proj, env, stdio: ["pipe", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.stdin.end(stdin)
    const kill = setTimeout(() => child.kill("SIGKILL"), 30000)
    child.on("close", (code) => {
      clearTimeout(kill)
      resolve({ code, out, err })
    })
  })

/** Seed a persisted session in the private store with Pi's own SessionManager (one user message). */
const seedSession = (s: Awaited<ReturnType<typeof setup>>, id: string) => {
  const script = `const pi = await import(${JSON.stringify(`file://${path.join(PI, "dist/index.js")}`)});
const sm = pi.SessionManager.create(${JSON.stringify(s.proj)}, ${JSON.stringify(path.join(s.privateRoot, "sessions"))}, { id: ${JSON.stringify(id)} });
sm.appendMessage({ role: "user", content: [{ type: "text", text: "seed" }], timestamp: Date.now() });
process.stdout.write(sm.getSessionFile());`
  const r = Bun.spawnSync([NODE!, "--input-type=module", "-e", script], { stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(r.stderr.toString())
  return r.stdout.toString()
}

describe.skipIf(!available)("sdk-host forwarded Pi arguments (installed Pi 1.4.0)", () => {
  test("Muster argv reaches the session: id, name, appended prompt, extra skill, trust, extension flag, @file after --", async () => {
    const s = await setup()
    const r = await host(s, [
      "--session-id", "muster-0001", "--name", "worker-1", "--model", "fakeprov/fake-model", "--append-system-prompt", "APPENDED_MARKER",
      "-ns", "--skill", path.join(s.root, "extra", "extra-skill"), "--approve", "-e", path.join(s.root, "ext", "muster.mjs"),
      "--compact-at", "80000", "-p", "--", "@prompt.md", "and the message"
    ])
    expect(r.err).not.toContain("unsupported native flag")
    expect(r.code, r.err).toBe(0)
    const seen = JSON.parse(fs.readFileSync(s.record, "utf-8"))
    expect(seen.sessionId).toBe("muster-0001")
    expect(seen.sessionFile.startsWith(path.join(s.privateRoot, "sessions"))).toBe(true)
    expect(seen.name).toBe("worker-1")
    expect(seen.systemPrompt).toContain("APPENDED_MARKER")
    expect(seen.commands).toEqual(expect.arrayContaining(["skill:alpha", "skill:extra-skill"]))
    expect(seen.trusted).toBe(true)
    expect(seen.flag).toBe("80000")
    expect(seen.text).toContain("PROMPT_FILE_BODY")
    expect(seen.text).toContain("and the message")
  }, 60000)

  test("without --approve the private trust store decides (untrusted); --system-prompt and --no-tools apply", async () => {
    const s = await setup()
    const r = await host(s, ["-e", path.join(s.root, "ext", "muster.mjs"), "--system-prompt", "REPLACED_PROMPT", "--no-tools", "-p", "hi"])
    expect(r.code, r.err).toBe(0)
    const seen = JSON.parse(fs.readFileSync(s.record, "utf-8"))
    expect(seen.trusted).toBe(false)
    expect(seen.systemPrompt).toContain("REPLACED_PROMPT")
    expect(seen.tools).toEqual([])
  }, 60000)

  test("profile prompt: appended after Pi's default prompt from the generated file; forwarded appends follow it", async () => {
    const s = await setup("PROFILE_PROMPT_MARKER: review carefully.\n")
    const r = await host(s, ["-e", path.join(s.root, "ext", "muster.mjs"), "--append-system-prompt", "APPENDED_MARKER", "-p", "hi"])
    expect(r.code, r.err).toBe(0)
    const seen = JSON.parse(fs.readFileSync(s.record, "utf-8"))
    const prompt: string = seen.systemPrompt
    expect(prompt).toContain("You are an expert coding assistant operating inside pi")
    expect(prompt).toContain("PROFILE_PROMPT_MARKER: review carefully.")
    // The value is the generated file's body, not its path.
    expect(prompt).not.toContain(PROFILE_PROMPT_FILE)
    expect(prompt.indexOf("PROFILE_PROMPT_MARKER")).toBeLessThan(prompt.indexOf("APPENDED_MARKER"))
    expect(prompt.indexOf("operating inside pi")).toBeLessThan(prompt.indexOf("PROFILE_PROMPT_MARKER"))
  }, 60000)

  test("profile prompt survives a forwarded --system-prompt (replaces only Pi's default preamble)", async () => {
    const s = await setup("PROFILE_PROMPT_MARKER")
    const r = await host(s, ["-e", path.join(s.root, "ext", "muster.mjs"), "--system-prompt", "REPLACED_PROMPT", "-p", "hi"])
    expect(r.code, r.err).toBe(0)
    const prompt: string = JSON.parse(fs.readFileSync(s.record, "utf-8")).systemPrompt
    expect(prompt).toContain("REPLACED_PROMPT")
    expect(prompt).toContain("PROFILE_PROMPT_MARKER")
    expect(prompt).not.toContain("operating inside pi")
  }, 60000)

  test("an extension flag nothing registered fails with Pi's Unknown option before any request", async () => {
    const s = await setup()
    const r = await host(s, ["--compact-at", "80000", "-p", "hi"])
    expect(r.code).toBe(1)
    expect(r.err).toContain("Unknown option: --compact-at")
  }, 60000)

  test("refused options, subcommands and out-of-boundary values fail with the inventory reason", async () => {
    const s = await setup()
    for (const [args, message] of [
      [["--api-key", "sk-fake", "-p"], "pi option --api-key is refused: a credential in argv"],
      [["--api-key=sk-fake", "-p"], "pi option --api-key is refused"],
      [["--session-dir", "/tmp/elsewhere", "-p"], "pi option --session-dir is refused: moves session storage"],
      [["list"], "pi subcommand list is refused: package management"],
      [["auth", "check"], "pi subcommand auth is refused"],
      [["--session", "/tmp/other/session.jsonl", "-p"], "--session accepts a session id"],
      [["-e", "npm:some-ext", "-p"], "remote extension sources"],
      [["-e", "builtin:mcp", "-p"], "-e builtin:mcp is not available"]
    ] as const) {
      const r = await host(s, args)
      expect(r.code, `${args.join(" ")}: ${r.err}`).toBe(2)
      expect(r.err).toContain(message)
      expect(r.err).not.toContain("sk-fake")
    }
  }, 60000)

  test("--no-mcp drops the profile's MCP extension for the run", async () => {
    const s = await setup()
    expect((await host(s, ["-p"])).code).toBe(0)
    expect(fs.existsSync(s.mcpMarker)).toBe(true)
    fs.rmSync(s.mcpMarker)
    const r = await host(s, ["--no-mcp", "-p"])
    expect(r.code, r.err).toBe(0)
    expect(fs.existsSync(s.mcpMarker)).toBe(false)
  }, 60000)

  test("--session reopens an id from the private store; --continue resumes the latest", async () => {
    const s = await setup()
    const ext = ["-e", path.join(s.root, "ext", "muster.mjs")]
    const first = seedSession(s, "keep-0001")
    for (const args of [["--session", "keep-00"], ["-c"], ["--session-id", "keep-0001"]]) {
      const r = await host(s, [...ext, ...args, "-p", "again"])
      expect(r.code, r.err).toBe(0)
      const seen = JSON.parse(fs.readFileSync(s.record, "utf-8"))
      expect(seen.sessionFile).toBe(first)
      expect(seen.sessionId).toBe("keep-0001")
    }
    const forked = await host(s, [...ext, "--fork", "keep-0001", "-p", "fork"])
    expect(forked.code, forked.err).toBe(0)
    const fork = JSON.parse(fs.readFileSync(s.record, "utf-8"))
    expect(fork.sessionFile).not.toBe(first)
    expect(fork.sessionFile.startsWith(path.join(s.privateRoot, "sessions"))).toBe(true)
  }, 90000)

  test("--list-models and --export run without starting a session; --help lists host refusals", async () => {
    const s = await setup()
    const list = await host(s, ["--list-models", "fake"])
    expect(list.code, list.err).toBe(0)
    expect(list.out).toContain("fake-model")
    expect(fs.existsSync(path.join(s.privateRoot, "sessions"))).toBe(false)
    expect(list.err).not.toContain("Unknown option")

    const sessionFile = seedSession(s, "exp-0001")
    const html = path.join(s.root, "out.html")
    const exported = await host(s, ["--export", sessionFile, html])
    expect(exported.code, exported.err).toBe(0)
    expect(fs.readFileSync(html, "utf-8")).toContain("<html")

    const help = await host(s, ["-e", path.join(s.root, "ext", "muster.mjs"), "--help"])
    expect(help.code, help.err).toBe(0)
    expect(help.out).toContain("--append-system-prompt")
    expect(help.out).toContain("--compact-at")
    expect(help.out).toContain("--api-key: a credential in argv")
  }, 90000)
})
