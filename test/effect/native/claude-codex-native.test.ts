// End-to-end through the public CLI (`hprof run` / `hprof remove`) with REAL installed Claude Code
// and Codex binaries. Disposable HOME / config / project; fake keys; ANTHROPIC_BASE_URL and the
// Codex provider base_url point at a local capture endpoint that answers 400, so no real model
// request or sign-in happens. Claude's Keychain lookups hit a fake `security` first on PATH (the
// real Keychain is never queried). Each binary's suite is skipped when it is not installed.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { createServer, type Server } from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { CLAUDE, PROFILE_ONLY_CLAUDE } from "../support/claude-binaries.ts"

const main = path.resolve(import.meta.dir, "../../../src/main.ts")
const CODEX = path.join(os.homedir(), ".bun/bin/codex")
const codexAvailable = fs.existsSync(CODEX)

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const tmp = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-cc-e2e-")))
  roots.push(root)
  return root
}
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const snapshot = (dir: string) =>
  Object.fromEntries((fs.readdirSync(dir, { recursive: true }) as Array<string>).sort().map((f) => {
    const full = path.join(dir, f)
    const st = fs.lstatSync(full)
    return [f, st.isDirectory() ? "<dir>" : st.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : fs.readFileSync(full, "utf-8")]
  }))
const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker} skill ${name}\n---\n# ${name}\n`

// Capture endpoint: records Authorization + body, answers a non-retryable 400.
const captured: Array<{ authorization: string | null; body: any }> = []
let server: Server
let port = 0
beforeAll(async () => {
  server = createServer((req, res) => {
    let body = ""
    req.on("data", (d) => (body += d))
    req.on("end", () => {
      try { captured.push({ authorization: req.headers.authorization ?? null, body: JSON.parse(body) }) } catch {}
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "hprof test endpoint", code: "probe" } }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  port = (server.address() as { port: number }).port
})
afterAll(() => server?.close())

/** `hprof <args>` as an async child (the capture endpoint lives in this process). */
const hprof = async (args: ReadonlyArray<string>, env: Record<string, string>, cwd: string) => {
  captured.length = 0
  const child = Bun.spawn([process.execPath, main, ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { status, stdout, stderr }
}

const manifestFor = (root: string, agent: "claude" | "codex", extra: Record<string, unknown>) => {
  const file = path.join(root, "profiles.json")
  write(file, JSON.stringify({
    version: 2,
    stateRoot: path.join(root, "state"),
    sources: { authored: { root: path.join(root, "canonical"), origin: "authored", owner: "user" } },
    bindings: {},
    base: ["alpha"],
    profiles: { dev: { purpose: "Phase 7 e2e", cwd: path.join(root, "proj"), add: [], exclude: [], ...(extra.profile as object ?? {}) } },
    targets: { [agent]: extra.target },
    ...(extra.native ? { native: extra.native } : {})
  }, null, 2))
  return file
}

// Claude Code looks up its sign-in through `security` only on macOS.
const KEYCHAIN = process.platform === "darwin"

describe.skipIf(CLAUDE.length === 0)("hprof run: Claude Code shared-native-root (real binaries)", () => {
  const world = (executable: string, userSettings: Record<string, unknown> = { model: "base-model-marker" }) => {
    const root = tmp()
    const home = path.join(root, "home")
    write(path.join(root, "fakebin/security"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(path.join(root, "security.log"))}\nexit 44\n`)
    fs.chmodSync(path.join(root, "fakebin/security"), 0o755)
    write(path.join(home, ".claude/settings.json"), JSON.stringify(userSettings))
    write(path.join(home, ".claude/CLAUDE.md"), "USER_CLAUDEMD_MARKER\n")
    write(path.join(home, ".claude/skills/userskill/SKILL.md"), skill("userskill", "USER_SKILL_MARKER"))
    write(path.join(home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }))
    write(path.join(root, "proj/CLAUDE.md"), "PROJ_CLAUDEMD_MARKER\n")
    write(path.join(root, "proj/.claude/skills/projskill/SKILL.md"), skill("projskill", "PROJ_SKILL_MARKER"))
    write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "SELECTED_SKILL_MARKER"))
    const env: Record<string, string> = {
      PATH: `${path.join(root, "fakebin")}:${process.env.PATH}`, HOME: home, USER: "hprof-synthetic-account", TMPDIR: os.tmpdir(),
      ANTHROPIC_API_KEY: "sk-ant-fake-test", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"
    }
    const file = manifestFor(root, "claude", {
      target: { executable, env: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "DISABLE_AUTOUPDATER", "DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] }
    })
    return { root, home, env, file }
  }
  const services = (root: string) => fs.existsSync(path.join(root, "security.log")) ? fs.readFileSync(path.join(root, "security.log"), "utf-8") : ""

  for (const executable of CLAUDE) {
    test(`${path.basename(executable)}: ordinary Keychain item, base model read per launch, only the selected skill; remove keeps base`, async () => {
      const w = world(executable)
      const before = snapshot(path.join(w.home, ".claude"))
      const r = await hprof(["run", w.file, "dev", "claude", "degraded", "--", "-p", "probe", "--output-format", "stream-json", "--verbose"], w.env, w.root)
      expect(r.status).not.toBe(0) // the capture endpoint answers 400; the native status passes through
      const request = captured.find((c) => c.body?.messages)
      expect(request).toBeDefined()
      expect(request!.body.model).toBe("base-model-marker")
      const text = JSON.stringify(request!.body)
      expect(text).toContain("SELECTED_SKILL_MARKER")
      for (const ambient of ["USER_CLAUDEMD_MARKER", "PROJ_CLAUDEMD_MARKER", "USER_SKILL_MARKER", "PROJ_SKILL_MARKER"]) expect(text).not.toContain(ambient)
      const init = r.stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).find((e) => e?.subtype === "init")
      expect(init.skills).toContain("hprof-dev:alpha")
      if (KEYCHAIN) {
        expect(services(w.root)).toContain("-s Claude Code-credentials")
        expect(services(w.root)).toContain("-a hprof-synthetic-account")
      }
      expect(services(w.root)).not.toMatch(/Claude Code-credentials-[0-9a-f]{8}/)
      expect(snapshot(path.join(w.home, ".claude"))["settings.json"]).toBe(before["settings.json"])
      // `/model` in ordinary Claude rewrites the base `model`: the next launch uses it with no settings
      // contract change, no remove step and no new generation, so sessions with different models share a view.
      const args = ["run", w.file, "dev", "claude", "degraded", "--", "-p", "probe", "--output-format", "stream-json", "--verbose"]
      write(path.join(w.home, ".claude/settings.json"), JSON.stringify({ model: "base-model-second" }))
      captured.length = 0
      const again = await hprof(args, w.env, w.root)
      expect(again.stderr).not.toMatch(/VIEW_/)
      expect(captured.find((c) => c.body?.messages)?.body.model).toBe("base-model-second")
      expect(fs.readdirSync(path.join(w.root, "state/profiles/dev/claude/generations"))).toHaveLength(1)
      captured.length = 0
      const forwarded = await hprof([...args, "--model", "forwarded-model-marker"], w.env, w.root) // a forwarded --model still wins
      expect(forwarded.stderr).not.toMatch(/VIEW_/)
      expect(captured.find((c) => c.body?.messages)?.body.model).toBe("forwarded-model-marker")
      write(path.join(w.home, ".claude/settings.json"), before["settings.json"]!)
      const removed = await hprof(["remove", w.file, "dev", "claude"], w.env, w.root)
      expect(removed.status).toBe(0)
      expect(fs.readdirSync(path.join(w.root, "state/profiles/dev/claude/generations"))).toEqual([])
      expect(snapshot(path.join(w.home, ".claude"))["settings.json"]).toBe(before["settings.json"])
    }, 120000)
  }

  test.skipIf(PROFILE_ONLY_CLAUDE.length === 0)("profile-only Claude: configured skip-permissions reaches the native permission mode", async () => {
    const w = world(PROFILE_ONLY_CLAUDE[0]!)
    const data = JSON.parse(fs.readFileSync(w.file, "utf8"))
    data.native = { claude: { dangerouslySkipPermissions: true } }
    write(w.file, JSON.stringify(data))
    const r = await hprof(["run", w.file, "dev", "claude", "degraded", "--", "-p", "probe", "--output-format", "stream-json", "--verbose"], w.env, w.root)
    expect(captured.some((c) => c.body?.messages)).toBe(true)
    const init = r.stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).find((e) => e?.subtype === "init")
    expect(init?.permissionMode).toBe("bypassPermissions")
    if (KEYCHAIN) expect(services(w.root)).toContain("-a hprof-synthetic-account")
  }, 120000)

  test("an ordinary CLAUDE_CONFIG_DIR is reproduced exactly (same hashed Keychain item as ordinary sessions)", async () => {
    const w = world(CLAUDE[0]!)
    const ordinary = path.join(w.root, "ordinary-claude")
    write(path.join(ordinary, "settings.json"), JSON.stringify({ model: "ordinary-dir-model" }))
    const env = { ...w.env, CLAUDE_CONFIG_DIR: ordinary }
    await hprof(["run", w.file, "dev", "claude", "degraded", "--", "-p", "probe", "--output-format", "stream-json", "--verbose"], env, w.root)
    expect(captured.find((c) => c.body?.messages)?.body.model).toBe("ordinary-dir-model")
    if (!KEYCHAIN) return
    const hashed = /Claude Code-credentials-[0-9a-f]{8}/.exec(services(w.root))?.[0]
    expect(hashed).toBeDefined()
    // An ordinary session with the same CLAUDE_CONFIG_DIR asks for the same item.
    fs.rmSync(path.join(w.root, "security.log"))
    // Async: the capture endpoint lives in this process.
    await Bun.spawn([CLAUDE[0]!, "-p", "probe"], { cwd: path.join(w.root, "proj"), env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited
    expect(services(w.root)).toContain(hashed!)
  }, 120000)

  test("identity-bearing user settings: launch refused before any view or spawn", async () => {
    const w = world(CLAUDE[0]!, { apiKeyHelper: "/opt/helper.sh", model: "m" })
    const r = await hprof(["run", w.file, "dev", "claude", "degraded", "--", "-p", "probe"], w.env, w.root)
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("CLAUDE_IDENTITY_IN_USER_SETTINGS")
    expect(captured).toEqual([])
    expect(fs.existsSync(path.join(w.root, "state/profiles/dev/claude/generations"))).toBe(false)
  }, 60000)
})

describe.skipIf(!codexAvailable)("hprof run: Codex private-home-file-link (real 0.171.0)", () => {
  const world = () => {
    const root = tmp()
    const base = path.join(root, "base-codex")
    write(path.join(base, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-proj-fakeHprofTestKey" }, null, 2))
    write(path.join(base, "config.toml"), [
      'model = "base-model-marker"', 'model_provider = "capture"',
      "[model_providers.capture]", 'name = "capture"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', "requires_openai_auth = true", ""
    ].join("\n"))
    write(path.join(base, "AGENTS.md"), "BASE_AGENTS_MARKER\n")
    fs.mkdirSync(path.join(root, "proj"), { recursive: true })
    Bun.spawnSync(["git", "init", "-q", path.join(root, "proj")])
    write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "SELECTED_SKILL_MARKER"))
    fs.mkdirSync(path.join(root, "home"))
    const env = { PATH: process.env.PATH!, HOME: path.join(root, "home"), TMPDIR: os.tmpdir() }
    const file = manifestFor(root, "codex", {
      target: { executable: CODEX, env: [] },
      native: { codex: { codexHome: base } },
      profile: { settings: { codex: { model: "profile-model-marker" } } }
    })
    return { root, base, env, file, privateAuth: path.join(root, "state/profiles/dev/codex/native/auth.json") }
  }

  test("first Codex apply creates the auth reference without changing generation identity", async () => {
    const w = world()
    const args = [w.file, "dev", "codex", "degraded", "--json"]
    const initial = JSON.parse((await hprof(["plan", ...args], w.env, w.root)).stdout)
    expect(initial.nativeContext.auth.reference.state).toBe("missing")
    const apply = async () => JSON.parse((await hprof(["apply", ...args], w.env, w.root)).stdout)
    expect((await apply()).unchanged).toBe(false)
    const next = JSON.parse((await hprof(["plan", ...args], w.env, w.root)).stdout)
    expect(next.nativeContext.auth.reference.state).toBe("owned-link")
    expect(next.id).toBe(initial.id)
    expect((await apply()).unchanged).toBe(true)
    fs.unlinkSync(w.privateAuth)
    const drift = await hprof(["apply", ...args], w.env, w.root)
    expect(drift.stderr).toContain("VIEW_DRIFT")
    expect(fs.existsSync(w.privateAuth)).toBe(false)
  })

  test("owned auth.json link sends the base credential with profile overlays; remove unlinks only", async () => {
    const w = world()
    const before = snapshot(w.base)
    const r = await hprof(["run", w.file, "dev", "codex", "degraded", "--", "exec", "probe"], w.env, path.join(w.root, "proj"))
    expect(r.status).not.toBe(0)
    const request = captured.find((c) => c.body?.model)
    expect(request).toBeDefined()
    expect(request!.authorization).toBe("Bearer sk-proj-fakeHprofTestKey")
    expect(request!.body.model).toBe("profile-model-marker")
    const text = JSON.stringify(request!.body)
    expect(text).toContain(path.join(w.root, "canonical/alpha/SKILL.md"))
    expect(text).not.toContain("BASE_AGENTS_MARKER")
    expect(fs.readlinkSync(w.privateAuth)).toBe(path.join(w.base, "auth.json"))
    const after = snapshot(w.base)
    expect(after["auth.json"]).toBe(before["auth.json"])
    expect(after["config.toml"]).toBe(before["config.toml"])
    expect((await hprof(["remove", w.file, "dev", "codex"], w.env, w.root)).status).toBe(0)
    expect(fs.existsSync(w.privateAuth)).toBe(false)
    expect(snapshot(w.base)["auth.json"]).toBe(before["auth.json"])
  }, 120000)

  test("a profile login/logout that replaced the reference is refused and preserved (run and remove)", async () => {
    const w = world()
    await hprof(["run", w.file, "dev", "codex", "degraded", "--", "exec", "probe"], w.env, path.join(w.root, "proj"))
    fs.unlinkSync(w.privateAuth)
    write(w.privateAuth, JSON.stringify({ OPENAI_API_KEY: "sk-proj-private" }))
    const r = await hprof(["run", w.file, "dev", "codex", "degraded", "--", "exec", "probe"], w.env, path.join(w.root, "proj"))
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("CODEX_AUTH_REFERENCE_REPLACED")
    expect(captured).toEqual([])
    const removed = await hprof(["remove", w.file, "dev", "codex"], w.env, w.root)
    expect(removed.status).not.toBe(0)
    expect(removed.stderr).toContain("VIEW_DRIFT")
    expect(fs.readFileSync(w.privateAuth, "utf-8")).toContain("sk-proj-private")
  }, 120000)

  test("missing base auth.json: refused, nothing created in base or private root", async () => {
    const w = world()
    fs.rmSync(path.join(w.base, "auth.json"))
    const before = snapshot(w.base)
    const r = await hprof(["run", w.file, "dev", "codex", "degraded", "--", "exec", "probe"], w.env, path.join(w.root, "proj"))
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain("CODEX_BASE_AUTH_MISSING")
    expect(snapshot(w.base)).toEqual(before)
    expect(fs.existsSync(w.privateAuth)).toBe(false)
  }, 60000)
})
