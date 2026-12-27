// Artifact-level real native observations for the Phase 7/12 adapters (Phase 9 crit 2, Phase 12
// crit 7): the COMPILED hprof binary (scripts/build.ts), copied under a new name to another
// directory and run from an unrelated cwd with poison .env/.env.local/bunfig.toml, launches
//   - OMP 19.4.1 (local install; startup available_commands_update only, --offline, no prompt),
//   - the installed Claude Code (local 400 capture endpoint, fake key, fake `security`),
//   - Codex 0.171.0 (capture endpoint as the provider, synthetic file-store auth.json),
// through `<binary> run …`. No real Keychain, credentials, sign-in or model request; disposable
// HOME/config/project everywhere. Each adapter is skipped with an explicit reason when its binary
// is missing.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { createServer, type Server } from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { CLAUDE, PROFILE_ONLY_CLAUDE } from "../support/claude-binaries.ts"

const repo = path.resolve(import.meta.dir, "../../..")
const OMP = process.env.HPROF_OMP_BIN ?? "/tmp/hprof-omp/npm/node_modules/.bin/omp"
const PROFILE_ONLY = PROFILE_ONLY_CLAUDE
const CODEX = path.join(os.homedir(), ".bun/bin/codex")
const skipReasons = {
  omp: fs.existsSync(OMP) ? undefined : `no OMP 19.4.1 at ${OMP} (set HPROF_OMP_BIN to a disposable install)`,
  claude: CLAUDE.length > 0 ? undefined : "no claude on PATH (set HPROF_CLAUDE_BIN)",
  codex: fs.existsSync(CODEX) ? undefined : `no Codex 0.171.0 at ${CODEX}`
}
for (const [adapter, reason] of Object.entries(skipReasons)) if (reason) console.warn(`[adapters-artifact] ${adapter} skipped: ${reason}`)
if (!skipReasons.claude && PROFILE_ONLY.length === 0) console.warn("[adapters-artifact] Claude profile-only cases skipped: the installed claude is older than 2.1.333")
const anyAvailable = Object.values(skipReasons).some((r) => r === undefined)

const dirs: Array<string> = []
const temp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}
const write = (file: string, body: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body, null, 2))
}
const snapshot = (dir: string) =>
  (fs.readdirSync(dir, { recursive: true }) as Array<string>).sort().map((f) => {
    const full = path.join(dir, f)
    const st = fs.lstatSync(full)
    return [f, st.isDirectory() ? "<dir>" : st.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : fs.readFileSync(full, "utf8")]
  })
const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker} skill ${name}\n---\n# ${name}\n`

let binary = ""
let cwd = ""
let poisonMarker = ""
let server: Server
let port = 0
const captured: Array<{ authorization: string | null; body: any }> = []

beforeAll(async () => {
  if (!anyAvailable) return
  const exe = process.platform === "win32" ? ".exe" : ""
  const out = path.join(temp("hprof-adapters-build-"), `hprof${exe}`)
  const build = Bun.spawnSync([process.execPath, path.join(repo, "scripts/build.ts"), "--outfile", out], { stdout: "pipe", stderr: "pipe" })
  if (build.exitCode !== 0) throw new Error(build.stderr.toString())
  binary = path.join(temp("hprof-adapters-relocated-"), `renamed-profiles-tool${exe}`)
  fs.copyFileSync(out, binary)
  fs.chmodSync(binary, 0o755)
  fs.rmSync(path.dirname(out), { recursive: true, force: true })
  cwd = temp("hprof-adapters-cwd-")
  poisonMarker = path.join(cwd, "POISON-PRELOADED")
  // Startup autoload poison: none of this may reach hprof or the native child.
  write(path.join(cwd, ".env"), "CLAUDE_CONFIG_DIR=/poison\nCODEX_HOME=/poison\nPI_CONFIG_FILES=/poison.yml\nHPROF_BINDINGS=/poison.json\nHPROF_HOST=poison\n")
  write(path.join(cwd, ".env.local"), "CLAUDE_CONFIG_DIR=/poison-local\n")
  write(path.join(cwd, "bunfig.toml"), 'preload = ["./poison.ts"]\n')
  write(path.join(cwd, "poison.ts"), `require("fs").writeFileSync(${JSON.stringify(poisonMarker)}, "1")\n`)
  server = createServer((req, res) => {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      try { captured.push({ authorization: req.headers.authorization ?? null, body: JSON.parse(body) }) } catch {}
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "hprof artifact test endpoint", code: "probe" } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  port = (server.address() as { port: number }).port
}, 180_000)
afterAll(() => {
  server?.close()
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

/** Run the relocated artifact from the poisoned cwd; ordinary skill discovery can use the native executable directly. */
const artifact = async (args: ReadonlyArray<string>, env: Record<string, string>, opts: { untilJson?: (record: any) => boolean; executable?: string; cwd?: string } = {}) => {
  captured.length = 0
  const child = Bun.spawn([opts.executable ?? binary, ...args], { cwd: opts.cwd ?? cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  let stdout = ""
  let hit: any
  const decoder = new TextDecoder()
  const reader = (async () => {
    for await (const chunk of child.stdout) {
      stdout += decoder.decode(chunk, { stream: true })
      if (opts.untilJson && hit === undefined) {
        for (const line of stdout.split("\n")) {
          try {
            const record = JSON.parse(line)
            if (opts.untilJson(record)) {
              hit = record
              child.stdin.end()
              break
            }
          } catch {}
        }
      }
    }
  })()
  if (!opts.untilJson) child.stdin.end()
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000)
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), reader])
  clearTimeout(timer)
  if (hit === undefined && opts.untilJson) child.stdin.end()
  return { status, stdout, stderr, hit }
}
const commonPoisonChecks = (r: { stderr: string }) => {
  expect(fs.existsSync(poisonMarker)).toBe(false)
  expect(r.stderr).not.toContain("poison")
}

describe.skipIf(skipReasons.omp !== undefined || !anyAvailable)("compiled hprof → real OMP 19.4.1", () => {
  const world = () => {
    const root = temp("hprof-adapters-omp-")
    const home = path.join(root, "home")
    write(path.join(home, ".omp/agent/models.yml"), "providers:\n  fakeprov:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    apiKey: HPROF_FAKE_KEY\n    models:\n      - id: fake-model\n        name: Fake\n")
    write(path.join(home, ".omp/agent/skills/alpha/SKILL.md"), skill("alpha", "NATIVE_ALPHA"))
    write(path.join(home, ".omp/agent/skills/beta/SKILL.md"), skill("beta", "NATIVE_BETA"))
    write(path.join(root, "proj/.git/HEAD"), "ref: refs/heads/main\n")
    write(path.join(root, "proj/.omp/skills/project-only/SKILL.md"), skill("project-only", "PROJECT"))
    write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "CANONICAL_ALPHA"))
    write(path.join(root, "canonical/private-one/SKILL.md"), skill("private-one", "CANONICAL_PRIVATE"))
    write(path.join(root, "canonical/ungranted/SKILL.md"), skill("ungranted", "CANONICAL_UNGRANTED"))
    const file = path.join(root, "profiles.json")
    write(file, {
      version: 2,
      stateRoot: path.join(root, "state"),
      sources: { authored: { root: path.join(root, "canonical"), origin: "authored", owner: "user" } },
      bindings: {},
      base: ["alpha", "private-one"],
      profiles: { dev: { purpose: "OMP artifact", cwd: path.join(root, "proj"), add: [], exclude: [] } },
      targets: { omp: { executable: OMP, env: ["HPROF_FAKE_KEY"] } }
    })
    return { root, home, file, env: { PATH: process.env.PATH!, HOME: home, TMPDIR: os.tmpdir(), HPROF_FAKE_KEY: "fake-key-not-real" } }
  }
  const rpc = ["--mode", "rpc", "--no-session", "--no-ui", "--offline"]

  test("granted canonical skills only (cwd project/native/ungranted excluded); stdout is native protocol; status passes through", async () => {
    const w = world()
    const before = snapshot(path.join(w.home, ".omp/agent/skills"))
    const r = await artifact(["run", w.file, "dev", "omp", "degraded", "--", ...rpc], w.env, { untilJson: (rec) => rec.type === "available_commands_update" })
    expect(r.hit, r.stderr).toBeDefined()
    const skills = r.hit.commands.filter((c: any) => c.source === "skill")
    expect(skills.map((c: any) => c.name).sort()).toEqual(["skill:alpha", "skill:private-one"])
    expect(skills.find((c: any) => c.name === "skill:alpha").description).toContain("CANONICAL_ALPHA")
    for (const line of r.stdout.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
    expect(r.status).toBe(0) // OMP exits 0 when its RPC stdin closes; hprof mirrors it
    expect(fs.existsSync(path.join(w.home, ".omp/profiles"))).toBe(false)
    expect(snapshot(path.join(w.home, ".omp/agent/skills"))).toEqual(before)
    commonPoisonChecks(r)
  }, 180_000)

  test("a harness-independent profile launches real OMP by name without opt-in flags", async () => {
    const w = world()
    const env = { ...w.env, HPROF_CONFIG: path.join(w.root, "registered.json") }
    const preview = await artifact(["register", w.file, "--json"], env)
    expect(preview.status, preview.stderr).toBe(0)
    const saved = await artifact(["register", w.file, "--apply", "--expect", JSON.parse(preview.stdout).previewId], env)
    expect(saved.status, saved.stderr).toBe(0)
    const r = await artifact(["dev", "omp", "--", ...rpc], env, { untilJson: (rec) => rec.type === "available_commands_update" })
    expect(r.hit, r.stderr).toBeDefined()
    expect(r.hit.commands.filter((c: any) => c.source === "skill").map((c: any) => c.name).sort()).toEqual(["skill:alpha", "skill:private-one"])
    expect(r.stderr).toContain("CURATION_LIMITED")
    expect(r.status).toBe(0)
  }, 120_000)

  test("a grant OMP would not load is refused before any view or native session", async () => {
    const w = world()
    write(path.join(w.home, ".omp/agent/config.yml"), "skills:\n  ignoredSkills:\n    - private-one\n")
    const r = await artifact(["run", w.file, "dev", "omp", "degraded", "--", ...rpc], w.env)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("OMP_GRANT_UNAVAILABLE")
    expect(r.stdout).toBe("")
    expect(fs.existsSync(path.join(w.root, "state/profiles/dev/omp/generations"))).toBe(false)
    commonPoisonChecks(r)
  }, 120_000)
})

// Claude Code looks up its sign-in through `security` only on macOS.
const KEYCHAIN = process.platform === "darwin"

describe.skipIf(skipReasons.claude !== undefined || !anyAvailable)("compiled hprof → real Claude Code", () => {
  const world = (executable: string) => {
    const root = temp("hprof-adapters-claude-")
    const home = path.join(root, "home")
    write(path.join(root, "fakebin/security"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(path.join(root, "security.log"))}\nexit 44\n`)
    fs.chmodSync(path.join(root, "fakebin/security"), 0o755)
    write(path.join(home, ".claude/settings.json"), { model: "base-model-marker" })
    write(path.join(home, ".claude/CLAUDE.md"), "USER_CLAUDEMD_MARKER\n")
    write(path.join(home, ".claude/skills/userskill/SKILL.md"), skill("userskill", "USER_SKILL_MARKER"))
    write(path.join(home, ".claude.json"), { hasCompletedOnboarding: true })
    write(path.join(root, "proj/CLAUDE.md"), "PROJ_CLAUDEMD_MARKER\n")
    write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "SELECTED_MARKER"))
    write(path.join(root, "canonical/beta/SKILL.md"), skill("beta", "UNSELECTED_MARKER"))
    const names = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]
    const file = path.join(root, "profiles.json")
    write(file, {
      version: 2,
      stateRoot: path.join(root, "state"),
      sources: { authored: { root: path.join(root, "canonical"), origin: "authored", owner: "user" } },
      bindings: {},
      base: ["alpha"],
      profiles: { dev: { purpose: "Claude artifact", cwd: path.join(root, "proj"), add: [], exclude: [] } },
      targets: { claude: { executable, env: names } }
    })
    const env = {
      PATH: `${path.join(root, "fakebin")}:${process.env.PATH}`, HOME: home, TMPDIR: os.tmpdir(),
      ANTHROPIC_API_KEY: "sk-ant-fake-artifact", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
    }
    return { root, home, file, env, keychain: () => fs.existsSync(path.join(root, "security.log")) ? fs.readFileSync(path.join(root, "security.log"), "utf8") : "" }
  }

  for (const customRoot of [false, true]) {
    test(`README skill installation loads /hprof in ordinary Claude Code (${customRoot ? "custom config" : "default config"}), without Pi`, async () => {
      const executable = CLAUDE[0]!
      const w = world(executable)
      const env = { ...w.env, ...(customRoot ? { CLAUDE_CONFIG_DIR: path.join(w.root, "custom-claude") } : {}) }
      const section = fs.readFileSync(path.join(repo, "README.md"), "utf8").split("### Claude Code")[1]?.split("### Pi")[0]
      const install = section?.match(/```sh\n([\s\S]*?)```/)?.[1]
      expect(install, "README must provide a runnable Claude Code skill installation").toBeDefined()
      const bindir = path.join(w.root, "bin"); fs.mkdirSync(bindir)
      fs.symlinkSync(binary, path.join(bindir, "hprof"))
      const installEnv = { ...env, PATH: `${bindir}:${env.PATH}` }
      const installed = Bun.spawnSync(["sh", "-c", install!], { cwd: w.root, env: installEnv, stdout: "pipe", stderr: "pipe" })
      expect(installed.exitCode, installed.stderr.toString()).toBe(0)
      const config = customRoot ? path.join(w.root, "custom-claude") : path.join(w.home, ".claude")
      const skillFile = path.join(config, "skills/hprof/SKILL.md")
      const content = fs.readFileSync(skillFile, "utf8")
      expect(content.trimEnd()).toBe(fs.readFileSync(path.join(repo, "skills/hprof/SKILL.md"), "utf8").trimEnd())
      const repeated = Bun.spawnSync(["sh", "-c", install!], { cwd: w.root, env: installEnv, stdout: "pipe", stderr: "pipe" })
      expect(repeated.exitCode).not.toBe(0)
      expect(fs.readFileSync(skillFile, "utf8")).toBe(content)
      const r = await artifact(["-p", "/hprof", "--output-format", "stream-json", "--verbose"], env, { executable, cwd: path.join(w.root, "proj") })
      const request = captured.find((c) => c.body?.messages)
      expect(request, r.stderr).toBeDefined()
      const messages = JSON.stringify(request!.body.messages)
      expect(messages).toContain("# Harness Profiles assistant")
      expect(messages).toContain("hprof configure <manifest>")
      expect(r.status).toBe(1) // The local capture endpoint deliberately returns 400; no live model is contacted.
      expect(fs.existsSync(path.join(w.home, ".pi"))).toBe(false)
    }, 120_000)
  }

  test.skipIf(PROFILE_ONLY.length === 0)("Claude-only first setup configures and launches a named profile without a Pi package or auth", async () => {
    const w = world(PROFILE_ONLY[0]!)
    const env = { ...w.env, HPROF_CONFIG: path.join(w.root, "registered.json") }
    const file = path.join(w.root, "first-profiles.json")
    const init = await artifact(["init", file, path.join(w.root, "state"), ".", "--shared", "--json"], env)
    expect(init.status, init.stderr).toBe(0)
    const registration = fs.readFileSync(env.HPROF_CONFIG, "utf8")
    expect(JSON.parse(registration)).toEqual({ version: 1, manifest: file })
    const proposed = JSON.parse(fs.readFileSync(w.file, "utf8"))
    expect(proposed.profiles.dev.agents).toBeUndefined()
    const proposal = path.join(w.root, "proposal.json"); write(proposal, proposed)
    const args = ["configure", file, "--proposal", proposal, "--json"]
    const preview = await artifact(args, env)
    expect(preview.status, preview.stderr).toBe(0)
    const report = JSON.parse(preview.stdout)
    expect(report.profiles.find((p: any) => p.id === "dev").targets.find((t: any) => t.agent === "claude")).toMatchObject({ status: "works with limitations", enabled: true })
    expect(fs.readFileSync(env.HPROF_CONFIG, "utf8")).toBe(registration)
    const applied = await artifact([...args, "--apply", "--expect", report.previewId], env)
    expect(applied.status, applied.stderr).toBe(0)
    expect(JSON.parse(applied.stdout).registration.registered).toBe(true)
    expect(JSON.parse(fs.readFileSync(file, "utf8")).targets.pi).toBeUndefined()
    const r = await artifact(["dev", "claude", "--", "-p", "Review the UI", "--output-format", "stream-json", "--verbose"], env)
    expect(JSON.stringify(captured.find((c) => c.body?.messages)?.body), r.stderr).toContain("SELECTED_MARKER")
    expect(r.status).toBe(1) // Expected local 400, not a paid model request.
    expect(r.stderr).not.toContain("CLAUDE_SKILL_SCOPE")
    expect(r.stderr).not.toContain("CURATION_LIMITED")
    expect(fs.existsSync(path.join(w.home, ".pi"))).toBe(false)
  }, 120_000)

  for (const executable of PROFILE_ONLY) {
    test(`${path.basename(executable)}: only the profile skill catalog reaches the model; ordinary sign-in stays native`, async () => {
      const w = world(executable)
      const project = path.join(w.root, "proj")
      write(path.join(w.home, ".claude/projects", project.replace(/[^A-Za-z0-9]/g, "-"), "memory/MEMORY.md"), "UNSELECTED_MEMORY_MARKER")
      const settings = fs.readFileSync(path.join(w.home, ".claude/settings.json"), "utf8")
      const r = await artifact(["run", w.file, "dev", "claude", "degraded", "--", "-p", "Review this UI", "--output-format", "stream-json", "--verbose"], w.env)
      const request = captured.find((c) => c.body?.messages)
      expect(request, r.stderr).toBeDefined()
      const blocks = request!.body.messages.flatMap((message: any) => message.content ?? [])
      const catalog = blocks.flatMap((block: any) => typeof block.text === "string"
        ? [...block.text.matchAll(/The following skills are available for use with the Skill tool:\s*\n((?:- [^\n]*(?:\n|$))+)/g)].map((match) => match[1]) : [])
        .flatMap((listing: string) => listing.split("\n").filter((line: string) => line.startsWith("- ")).map((line: string) => line.slice(2).split(": ")[0]))
      expect(catalog).toEqual(["hprof-dev:alpha"])
      const init = r.stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.subtype === "init")
      expect(init.plugins.map((plugin: any) => plugin.name)).toEqual(["hprof-dev"])
      const text = JSON.stringify(request!.body)
      for (const marker of ["UNSELECTED_MEMORY_MARKER", "USER_CLAUDEMD_MARKER", "PROJ_CLAUDEMD_MARKER", "USER_SKILL_MARKER", "UNSELECTED_MARKER"]) expect(text).not.toContain(marker)
      if (KEYCHAIN) expect(w.keychain()).toContain("-s Claude Code-credentials")
      expect(w.keychain()).not.toMatch(/Claude Code-credentials-[0-9a-f]{8}/)
      expect(fs.readFileSync(path.join(w.home, ".claude/settings.json"), "utf8")).toBe(settings)
      expect(r.status).toBe(1) // Expected local 400; no real model request.
      // Selected native skill commands remain usable; no replacement auth or instructions-only route.
      fs.appendFileSync(path.join(w.root, "canonical/alpha/SKILL.md"), "\nPROFILE_SKILL_BODY_MARKER\n")
      const explicit = await artifact(["run", w.file, "dev", "claude", "degraded", "--", "-p", "/hprof-dev:alpha", "--output-format", "stream-json", "--verbose"], w.env)
      expect(JSON.stringify(captured.find((c) => c.body?.messages)?.body), explicit.stderr).toContain("PROFILE_SKILL_BODY_MARKER")
    }, 120_000)
  }

  for (const executable of CLAUDE) {
    test(`${path.basename(executable)}: literal argv, profile cwd, ordinary Keychain item (CLAUDE_CONFIG_DIR untouched), selected skill only`, async () => {
      const w = world(executable)
      const prompt = 'literal $(touch NEVER) & ; "quoted" -- after'
      const before = fs.readFileSync(path.join(w.home, ".claude/settings.json"), "utf8")
      const r = await artifact(["run", w.file, "dev", "claude", "degraded", "--", "-p", prompt, "--output-format", "stream-json", "--verbose"], w.env)
      const request = captured.find((c) => c.body?.messages)
      expect(request, r.stderr).toBeDefined()
      const text = JSON.stringify(request!.body)
      expect(text).toContain(JSON.stringify(prompt).slice(1, -1)) // the prompt arrives verbatim
      expect(fs.existsSync(path.join(cwd, "NEVER"))).toBe(false)
      expect(fs.existsSync(path.join(w.root, "proj/NEVER"))).toBe(false)
      expect(text).toContain(path.join(w.root, "proj")) // Claude's environment context names the profile cwd
      expect(request!.body.model).toBe("base-model-marker")
      expect(text).toContain("SELECTED_MARKER")
      for (const ambient of ["UNSELECTED_MARKER", "USER_CLAUDEMD_MARKER", "PROJ_CLAUDEMD_MARKER", "USER_SKILL_MARKER"]) expect(text).not.toContain(ambient)
      if (KEYCHAIN) expect(w.keychain()).toContain("-s Claude Code-credentials")
      expect(w.keychain()).not.toMatch(/Claude Code-credentials-[0-9a-f]{8}/)
      for (const line of r.stdout.split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
      expect(r.status).toBe(1) // Claude's own exit status for the endpoint's 400, mirrored by hprof
      expect(fs.readFileSync(path.join(w.home, ".claude/settings.json"), "utf8")).toBe(before)
      commonPoisonChecks(r)
    }, 120_000)
  }
})

describe.skipIf(skipReasons.codex !== undefined || !anyAvailable)("compiled hprof → real Codex 0.171.0", () => {
  /** Portable manifest + host-labelled bindings file (all machine-local paths, incl. native.codex.codexHome). */
  const world = (store?: string) => {
    const root = temp("hprof-adapters-codex-")
    const base = path.join(root, "base-codex")
    write(path.join(base, "auth.json"), { OPENAI_API_KEY: "sk-proj-fakeArtifactKey" })
    write(path.join(base, "config.toml"), [
      'model = "base-model-marker"', 'model_provider = "capture"', ...(store ? [`cli_auth_credentials_store = "${store}"`] : []),
      "[model_providers.capture]", 'name = "capture"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', "requires_openai_auth = true", ""
    ].join("\n"))
    fs.mkdirSync(path.join(root, "proj"), { recursive: true })
    Bun.spawnSync(["git", "init", "-q", path.join(root, "proj")])
    write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "SELECTED_MARKER"))
    fs.mkdirSync(path.join(root, "home"))
    const portable = path.join(root, "profiles.portable.json")
    write(portable, {
      version: 2,
      sources: { authored: { origin: "authored", owner: "user" } },
      bindings: {},
      base: ["alpha"],
      profiles: { dev: { purpose: "Codex artifact + bindings", add: [], exclude: [], settings: { codex: { model: "profile-model-marker" } } } },
      targets: { codex: { env: [] } }
    })
    const bindings = path.join(root, "artifact-host.bindings.json")
    write(bindings, {
      version: 1,
      host: "artifact-host",
      stateRoot: path.join(root, "state"),
      sources: { authored: { root: path.join(root, "canonical") } },
      profiles: { dev: { cwd: path.join(root, "proj") } },
      targets: { codex: { executable: CODEX } },
      native: { codex: { codexHome: base } }
    })
    const env = { PATH: process.env.PATH!, HOME: path.join(root, "home"), TMPDIR: os.tmpdir(), HPROF_HOST: "artifact-host" }
    return { root, base, portable, bindings, env, privateAuth: path.join(root, "state/profiles/dev/codex/native/auth.json") }
  }

  test("--bindings: owned auth.json link sends the base credential, profile model and cwd; base untouched", async () => {
    const w = world()
    const before = snapshot(w.base)
    const r = await artifact(["--bindings", w.bindings, "run", w.portable, "dev", "codex", "degraded", "--", "exec", "probe"], w.env)
    const request = captured.find((c) => c.body?.model)
    expect(request, r.stderr).toBeDefined()
    expect(request!.authorization).toBe("Bearer sk-proj-fakeArtifactKey")
    expect(request!.body.model).toBe("profile-model-marker")
    const text = JSON.stringify(request!.body)
    expect(text).toContain(path.join(w.root, "proj")) // Codex environment context: the bound profile cwd
    expect(text).toContain(path.join(w.root, "canonical/alpha/SKILL.md"))
    expect(fs.readlinkSync(w.privateAuth)).toBe(path.join(w.base, "auth.json"))
    expect(r.status).not.toBe(0) // Codex's own failure status for the endpoint's 400
    const after = snapshot(w.base).filter(([f]) => f === "auth.json" || f === "config.toml")
    expect(after).toEqual(before.filter(([f]) => f === "auth.json" || f === "config.toml"))
    const plan = JSON.parse(Bun.spawnSync([binary, "--bindings", w.bindings, "plan", w.portable, "dev", "codex", "degraded", "--json"], { cwd, env: w.env, stdout: "pipe" }).stdout.toString())
    expect(plan.nativeContext).toMatchObject({ route: "private-home-file-link", base: { home: w.base } })
    commonPoisonChecks(r)
  }, 120_000)

  test("Codex selected and empty profiles exclude ambient skill catalogs and project instructions", async () => {
    for (const selected of [true, false]) {
      const w = world()
      if (!selected) {
        const manifest = JSON.parse(fs.readFileSync(w.portable, "utf8")); manifest.base = []; write(w.portable, manifest)
      }
      write(path.join(w.env.HOME, ".agents/skills/ambient/SKILL.md"), skill("ambient", "UNSELECTED_HOME_SKILL_MARKER"))
      write(path.join(w.root, "proj/.agents/skills/project-skill/SKILL.md"), skill("project-skill", "UNSELECTED_PROJECT_SKILL_MARKER"))
      write(path.join(w.root, "proj/AGENTS.md"), "UNSELECTED_PROJECT_AGENTS_MARKER\n")
      const before = snapshot(w.base)
      const r = await artifact(["--bindings", w.bindings, "run", w.portable, "dev", "codex", "degraded", "--", "exec", "Inspect the profile skills"], w.env)
      const request = captured.find((c) => c.body?.model)
      expect(request, r.stderr).toBeDefined()
      const text = JSON.stringify(request!.body)
      expect(text.includes(path.join(w.root, "canonical/alpha/SKILL.md"))).toBe(selected)
      for (const marker of ["UNSELECTED_HOME_SKILL_MARKER", "UNSELECTED_PROJECT_SKILL_MARKER", "UNSELECTED_PROJECT_AGENTS_MARKER"]) expect(!text.includes(marker), `Unselected context reached the model: ${marker}`).toBe(true)
      expect(request!.authorization).toBe("Bearer sk-proj-fakeArtifactKey")
      expect(snapshot(w.base).filter(([f]) => f === "auth.json" || f === "config.toml")).toEqual(before.filter(([f]) => f === "auth.json" || f === "config.toml"))
      expect(r.status).not.toBe(0) // Expected local 400; no paid model call.
    }
  }, 120_000)

  test("a harness-independent profile launches real Codex by name without opt-in flags", async () => {
    const w = world()
    const env = { ...w.env, HPROF_CONFIG: path.join(w.root, "registered.json") }
    const before = snapshot(w.base)
    const args = ["--bindings", w.bindings, "register", w.portable, "--json"]
    const preview = await artifact(args, env)
    expect(preview.status, preview.stderr).toBe(0)
    const saved = await artifact([...args, "--apply", "--expect", JSON.parse(preview.stdout).previewId], env)
    expect(saved.status, saved.stderr).toBe(0)
    const r = await artifact(["dev", "codex", "--", "exec", "probe"], env)
    expect(captured.find((c) => c.body?.model)?.body.model, r.stderr).toBe("profile-model-marker")
    expect(r.stderr).toContain("CODEX_SKILL_SCOPE")
    expect(r.stderr).not.toContain("CURATION_LIMITED")
    expect(r.status).not.toBe(0) // Expected local 400, not a paid model request.
    expect(snapshot(w.base).filter(([f]) => f === "auth.json" || f === "config.toml")).toEqual(before.filter(([f]) => f === "auth.json" || f === "config.toml"))
  }, 120_000)

  test("keyring credential store is refused before spawn (no request, no link)", async () => {
    const w = world("keyring")
    const r = await artifact(["--bindings", w.bindings, "run", w.portable, "dev", "codex", "degraded", "--", "exec", "probe"], w.env)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("CODEX_KEYRING_PER_HOME")
    expect(captured).toEqual([])
    expect(fs.existsSync(w.privateAuth)).toBe(false)
    commonPoisonChecks(r)
  }, 60_000)

  test("a bindings file for another host fails before any write or native start", async () => {
    const w = world()
    const r = await artifact(["--bindings", w.bindings, "run", w.portable, "dev", "codex", "degraded", "--", "exec", "probe"], { ...w.env, HPROF_HOST: "other-host" })
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("BINDINGS_WRONG_HOST")
    expect(captured).toEqual([])
    expect(fs.existsSync(path.join(w.root, "state"))).toBe(false)
  }, 60_000)
})
