// `hprof report` counts per adapter versus what the REAL native binary shows at startup, through
// the public CLI. The report itself starts no process (observed stays unknown); these tests launch
// the native harness separately with `hprof run` and compare.
// - OMP 19.4.1: startup RPC available_commands_update, source:"skill" commands (no prompt, offline).
// - Claude Code: stream-json init `skills` (plugin skills) and the captured request body (local 400
//   endpoint, fake key, fake `security`; no real Keychain, sign-in or model request).
// - Codex: selected skills are reference text, so the report keeps listed/by-name unknown.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { createServer, type Server } from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { CLAUDE } from "../support/claude-binaries.ts"

const main = path.resolve(import.meta.dir, "../../../src/main.ts")
const OMP = process.env.HPROF_OMP_BIN ?? "/tmp/hprof-omp/npm/node_modules/.bin/omp"
if (!fs.existsSync(OMP)) console.warn(`reporting/adapters-native: OMP part skipped — no OMP 19.4.1 at ${OMP} (set HPROF_OMP_BIN)`)

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const skill = (name: string, marker: string, extra = "") => `---\nname: ${name}\ndescription: ${marker} skill ${name}\n${extra}---\n# ${name}\n`
const tmp = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-report-native-")))
  roots.push(root)
  return root
}
/** Canonical source: two listed skills, one disable-model-invocation, one hide (OMP-only key). */
const canonical = (root: string) => {
  write(path.join(root, "canonical/plain/SKILL.md"), skill("plain", "PLAIN_MARKER"))
  write(path.join(root, "canonical/other/SKILL.md"), skill("other", "OTHER_MARKER"))
  write(path.join(root, "canonical/dmi/SKILL.md"), skill("dmi", "DMI_MARKER", "disable-model-invocation: true\n"))
  write(path.join(root, "canonical/hidden/SKILL.md"), skill("hidden", "HIDDEN_MARKER", "hide: true\n"))
}
const manifest = (root: string, agent: string, target: Record<string, unknown>, base: Array<string>) => {
  const file = path.join(root, "profiles.json")
  write(file, JSON.stringify({
    version: 2,
    stateRoot: path.join(root, "state"),
    sources: { authored: { root: path.join(root, "canonical"), origin: "authored", owner: "user" } },
    bindings: {},
    base,
    profiles: { dev: { purpose: "report vs observed", cwd: path.join(root, "proj"), add: [], exclude: [] } },
    targets: { [agent]: target }
  }, null, 2))
  return file
}
const report = (file: string, agent: string, env: Record<string, string>) => {
  const r = Bun.spawnSync([process.execPath, main, "report", file, "dev", agent, "degraded", "--json"], { env, stdout: "pipe", stderr: "pipe" })
  expect(r.exitCode).toBe(0)
  return JSON.parse(r.stdout.toString())
}

describe.skipIf(!fs.existsSync(OMP))("report vs real OMP 19.4.1 startup", () => {
  test("byNameLoadable = observed skill commands; expectedListed excludes hide/disable-model-invocation", async () => {
    const root = tmp()
    canonical(root)
    const home = path.join(root, "home")
    write(path.join(home, ".omp/agent/models.yml"), "providers:\n  fakeprov:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    apiKey: HPROF_FAKE_KEY\n    models:\n      - id: fake-model\n        name: Fake\n")
    write(path.join(home, ".omp/agent/skills/native-only/SKILL.md"), skill("native-only", "NATIVE"))
    write(path.join(home, ".omp/agent/commands/skill:fake.md"), "---\ndescription: not a skill\n---\nfake\n")
    write(path.join(root, "proj/.git/HEAD"), "ref: refs/heads/main\n")
    const file = manifest(root, "omp", { executable: OMP, env: ["HPROF_FAKE_KEY"] }, ["plain", "other", "dmi", "hidden"])
    const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: os.tmpdir(), HPROF_FAKE_KEY: "fake-key-not-real" }
    const r = report(file, "omp", env)
    expect(r.counts).toEqual({ selected: 4, expectedListed: 2, byNameLoadable: 4, observed: expect.stringContaining("unknown") })
    expect(Object.fromEntries(r.skills.map((s: any) => [s.name, s.visibility]))).toEqual({ dmi: "by-name-only", hidden: "by-name-only", other: "listed", plain: "listed" })

    const child = Bun.spawn([process.execPath, main, "run", file, "dev", "omp", "degraded", "--", "--mode", "rpc", "--no-session", "--no-ui", "--offline"], { cwd: root, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    let out = ""
    let update: any = null
    const decoder = new TextDecoder()
    for await (const chunk of child.stdout) {
      out += decoder.decode(chunk, { stream: true })
      for (const line of out.split("\n")) {
        try {
          const rec = JSON.parse(line)
          if (rec.type === "available_commands_update" && update === null) {
            update = rec
            child.stdin.end()
          }
        } catch {}
      }
    }
    await child.exited
    const skills = update.commands.filter((c: any) => c.source === "skill").map((c: any) => c.name).sort()
    expect(skills).toEqual(["skill:dmi", "skill:hidden", "skill:other", "skill:plain"])
    expect(skills.length).toBe(r.counts.byNameLoadable)
  }, 180_000)
})

describe.skipIf(CLAUDE.length === 0)("report vs real Claude Code init skills and request", () => {
  let server: Server
  let port = 0
  const captured: Array<any> = []
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        try { captured.push(JSON.parse(body)) } catch {}
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "hprof test endpoint" } }))
      })
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = (server.address() as { port: number }).port
  })
  afterAll(() => server?.close())

  for (const executable of CLAUDE) {
    test(`${path.basename(executable)}: byNameLoadable = init plugin skills; expectedListed = skills in the model request`, async () => {
      const root = tmp()
      canonical(root)
      const home = path.join(root, "home")
      write(path.join(root, "fakebin/security"), "#!/bin/sh\nexit 44\n")
      fs.chmodSync(path.join(root, "fakebin/security"), 0o755)
      write(path.join(home, ".claude/settings.json"), "{}")
      write(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }))
      fs.mkdirSync(path.join(root, "proj"), { recursive: true })
      const names = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]
      const file = manifest(root, "claude", { executable, env: names }, ["plain", "other", "dmi"])
      const env = {
        PATH: `${path.join(root, "fakebin")}:${process.env.PATH}`, HOME: home, TMPDIR: os.tmpdir(),
        ANTHROPIC_API_KEY: "sk-ant-fake-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
      }
      const r = report(file, "claude", env)
      expect(r.counts).toEqual({ selected: 3, expectedListed: 2, byNameLoadable: 3, observed: expect.stringContaining("unknown") })
      captured.length = 0
      const child = Bun.spawn([process.execPath, main, "run", file, "dev", "claude", "degraded", "--", "-p", "probe", "--output-format", "stream-json", "--verbose"], { cwd: root, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [stdout] = await Promise.all([new Response(child.stdout).text(), child.exited])
      const init = stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).find((e) => e?.subtype === "init")
      const plugin = (init.skills as Array<string>).filter((s) => s.startsWith("hprof-dev:")).sort()
      expect(plugin).toEqual(["hprof-dev:dmi", "hprof-dev:other", "hprof-dev:plain"])
      expect(plugin.length).toBe(r.counts.byNameLoadable)
      const request = JSON.stringify(captured.find((c) => c.messages) ?? {})
      const listed = ["PLAIN_MARKER", "OTHER_MARKER", "DMI_MARKER"].filter((m) => request.includes(m))
      expect(listed).toEqual(["PLAIN_MARKER", "OTHER_MARKER"])
      expect(listed.length).toBe(r.counts.expectedListed)
    }, 120_000)
  }
})

describe("report keeps unsupported semantics unknown", () => {
  test("codex: reference-text skills leave listed and by-name counts unknown", () => {
    const root = tmp()
    canonical(root)
    fs.mkdirSync(path.join(root, "proj"), { recursive: true })
    const file = manifest(root, "codex", { executable: "/nonexistent/codex", env: [] }, ["plain", "dmi"])
    const r = report(file, "codex", { PATH: process.env.PATH!, HOME: path.join(root, "home"), TMPDIR: os.tmpdir() })
    expect(r.counts).toEqual({ selected: 2, expectedListed: "unknown", byNameLoadable: "unknown", observed: expect.stringContaining("unknown") })
    expect(r.skills.every((s: any) => s.visibility === "unknown")).toBe(true)
  })
})
