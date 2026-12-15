// Artifact-level real native observations (Phase 9): the COMPILED hprof binary (scripts/build.ts),
// copied under a new name to another directory and run from an unrelated cwd containing poison
// .env/.env.local/bunfig.toml, launches the REAL installed Pi 1.4.0 for three v2 identity routes:
//   shared (default sdk-host), isolated, and base-agent-dir (experimental).
// Synthetic base/HOME/project only, PI_OFFLINE via hprof, fake provider on a closed port, localhost
// MCP fixtures: no sign-in, no model request, no real configuration read. Skips with a reason when
// Pi 1.4.0 or node is unavailable.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  FIXTURE_SERVER,
  type HttpFixture,
  NODE,
  PI_RELEASE,
  piUnavailableReason,
  readMarkers,
  startHttpFixture
} from "../../fixtures/mcp/pi-rpc.ts"

const repo = path.resolve(import.meta.dir, "../../..")
const unavailable = piUnavailableReason()
if (unavailable) console.warn(`[real-pi-artifact] skipped: ${unavailable}`)

const dirs: Array<string> = []
const fixtures: Array<HttpFixture> = []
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
    return [f, fs.lstatSync(full).isDirectory() ? "<dir>" : fs.readFileSync(full, "utf8")]
  })
const skill = (name: string) => `---\nname: ${name}\ndescription: fixture skill ${name}\n---\n# ${name}\n`

let binary = ""
let cwd = ""
let poisonMarker = ""

beforeAll(() => {
  if (unavailable) return
  const out = path.join(temp("hprof-artifact-build-"), "hprof")
  const build = Bun.spawnSync([process.execPath, path.join(repo, "scripts/build.ts"), "--outfile", out], { stdout: "pipe", stderr: "pipe" })
  if (build.exitCode !== 0) throw new Error(build.stderr.toString())
  binary = path.join(temp("hprof-artifact-relocated-"), "renamed-profiles-tool")
  fs.copyFileSync(out, binary)
  fs.chmodSync(binary, 0o755)
  fs.rmSync(path.dirname(out), { recursive: true, force: true })
  cwd = temp("hprof-artifact-cwd-")
  poisonMarker = path.join(cwd, "POISON-PRELOADED")
  // Startup autoload poison: none of this may reach hprof or the native child.
  write(path.join(cwd, ".env"), "PI_CODING_AGENT_DIR=/poison\nPI_OFFLINE=0\nHPROF_POISON=1\n")
  write(path.join(cwd, ".env.local"), "PI_CODING_AGENT_DIR=/poison-local\n")
  write(path.join(cwd, "bunfig.toml"), 'preload = ["./poison.ts"]\n')
  write(path.join(cwd, "poison.ts"), `require("fs").writeFileSync(${JSON.stringify(poisonMarker)}, "1")\n`)
}, 180_000)
afterAll(() => {
  for (const f of fixtures) f.stop()
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

type Kind = "shared" | "isolated" | "experimental"

/** One synthetic world per route; `store` is the MCP OAuth store the route must use. */
const world = async (kind: Kind) => {
  const root = temp(`hprof-artifact-${kind}-`)
  const base = path.join(root, "base")
  const state = path.join(root, "state")
  const markers = path.join(root, "markers.jsonl")
  const privateDir = path.join(state, "profiles", "dev", "pi", "native")
  const store = kind === "experimental" ? "base" : "private"
  const selHttp = await startHttpFixture(markers, "sel-http", path.join(root, "sel.port"), { requireBearer: `synthetic-${store}-sel` })
  const exclHttp = await startHttpFixture(markers, "excl-http", path.join(root, "excl.port"), { requireBearer: `synthetic-${store}-excl` })
  fixtures.push(selHttp, exclHttp)
  const tokens = (tag: string) => ({
    [`mcp__sel_http|${new URL(selHttp.url)}`]: { tokens: { access_token: `synthetic-${tag}-sel`, token_type: "Bearer" } },
    [`mcp__excl_http|${new URL(exclHttp.url)}`]: { tokens: { access_token: `synthetic-${tag}-excl`, token_type: "Bearer" } }
  })
  const stdio = (label: string, ...tools: Array<string>) => ({ command: NODE!, args: [FIXTURE_SERVER, "stdio", markers, label, ...tools] })

  write(path.join(base, "auth.json"), { fakeprov: { type: "api_key", key: "fake-key-not-real" } })
  write(path.join(base, "models.json"), { providers: { fakeprov: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fake-key-not-real", models: [{ id: "fake-model" }, { id: "fake-private" }] } } })
  if (kind === "shared") write(path.join(base, "models-store.json"), {})
  write(path.join(base, "settings.json"), { defaultProvider: "fakeprov", defaultModel: "fake-model", defaultThinkingLevel: "low" })
  write(path.join(base, "mcp.json"), { mcpServers: { basesrv: stdio("basesrv"), "excl-http": { url: exclHttp.url } } })
  write(path.join(base, "mcp-auth.json"), tokens("base"))
  write(path.join(base, "skills", "base-skill", "SKILL.md"), skill("base-skill"))
  write(path.join(base, "AGENTS.md"), "BASE_AGENTS_MARKER\n")
  for (const name of ["alpha", "beta"]) write(path.join(root, "skills", name, "SKILL.md"), skill(name))
  fs.mkdirSync(path.join(root, "work"))
  fs.mkdirSync(path.join(root, "home"))

  const manifest = {
    version: 2,
    stateRoot: state,
    sources: { authored: { root: path.join(root, "skills"), origin: "authored", owner: "user" } },
    bindings: {},
    base: ["alpha"],
    profiles: {
      dev: {
        purpose: `Artifact ${kind}`,
        cwd: path.join(root, "work"),
        add: [],
        exclude: [],
        settings: { pi: { defaultModel: "fake-private" } },
        mcp: { add: [], exclude: ["excl-http"] },
        ...(kind === "isolated" ? { native: { pi: { identity: "isolated" } } } : kind === "experimental" ? { native: { pi: { route: "base-agent-dir" } } } : {})
      }
    },
    targets: { pi: { executable: NODE!, prefixArgs: [path.join(PI_RELEASE, "dist/bundle/cli.js")], env: [] } },
    native: { pi: { baseAgentDir: base, package: { root: PI_RELEASE, node: NODE! } } },
    mcp: {
      servers: {
        docs: { ...stdio("docs", "lookup"), exposure: "direct" },
        unused: stdio("unused"),
        "sel-http": { url: selHttp.url, exposure: "direct" },
        "excl-http": { url: exclHttp.url, exposure: "direct" }
      },
      base: ["docs", "sel-http", "excl-http"]
    }
  }
  const file = path.join(root, "profiles.json")
  write(file, manifest)
  const env = { PATH: process.env.PATH ?? "", HOME: path.join(root, "home"), TMPDIR: os.tmpdir() }
  if (store === "private") {
    // Realistic order: the profile view exists (apply), then an in-profile `/mcp login` leaves
    // the private MCP OAuth store. hprof never writes that file; a pre-seeded state root is
    // refused as unowned (VIEW_UNOWNED).
    const applied = Bun.spawnSync([binary, "apply", file, "dev", "pi", "strict"], { cwd, env, stdout: "pipe", stderr: "pipe" })
    if (applied.exitCode !== 0) throw new Error(`apply: ${applied.stderr.toString()}`)
    write(path.join(privateDir, "mcp-auth.json"), tokens("private"))
  }
  return {
    root,
    base,
    state,
    file,
    env,
    privateDir,
    lock: path.join(state, "profiles", "dev", "pi", ".lock"),
    spawned: () => [...new Set(readMarkers(markers).filter((m) => m.event === "spawned").map((m) => m.label))].sort(),
    requests: (label: string) => readMarkers(markers).filter((m) => m.label === label && m.event === "request").map((m) => m.authorization)
  }
}

/** `<binary> run <manifest> dev pi strict -- --mode rpc --no-session`; RPC through hprof's inherited stdio. */
const rpcThroughArtifact = async (w: Awaited<ReturnType<typeof world>>) => {
  const child = spawn(binary, ["run", w.file, "dev", "pi", "strict", "--", "--mode", "rpc", "--no-session"], { cwd, env: w.env, stdio: ["pipe", "pipe", "pipe"] })
  const events: Array<any> = []
  let stderr = ""
  let buffer = ""
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined
  child.once("exit", (code, signal) => (exit = { code, signal }))
  child.stderr.on("data", (c) => (stderr += c))
  child.stdout.on("data", (c) => {
    buffer += c
    for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
      const line = buffer.slice(0, i).trim()
      buffer = buffer.slice(i + 1)
      if (line) events.push(JSON.parse(line)) // stdout must be pure native protocol
    }
  })
  const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`)
  const response = async (id: string, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end && exit === undefined; await Bun.sleep(50)) {
      const hit = events.find((e) => e.type === "response" && e.id === id)
      if (hit) return hit
    }
    return undefined
  }
  send({ id: "state", type: "get_state" })
  const state = await response("state")
  send({ id: "models", type: "get_available_models" })
  const models = await response("models")
  send({ id: "cmds", type: "get_commands" })
  const commands = await response("cmds")
  await Bun.sleep(1500) // MCP background connections
  send({ id: "mcp", type: "prompt", message: "/mcp" })
  await response("mcp", 10_000)
  await Bun.sleep(300)
  const lockDuringRun = fs.existsSync(w.lock)
  const leases = path.join(path.dirname(w.lock), "leases")
  const leasesDuringRun = fs.existsSync(leases) ? fs.readdirSync(leases).length : 0
  child.kill("SIGTERM")
  for (const end = Date.now() + 15_000; exit === undefined && Date.now() < end;) await Bun.sleep(50)
  const notifications = events.filter((e) => e.type === "extension_ui_request" && e.method === "notify").map((e) => String(e.message))
  return {
    state,
    models,
    commands: (commands?.data?.commands ?? []) as Array<{ name: string; sourceInfo?: { path?: string } }>,
    mcpStatus: notifications.find((n) => /^[A-Za-z0-9_-]+: /.test(n)),
    stderr,
    exit,
    lockDuringRun,
    leasesDuringRun
  }
}

const expectCommonCuration = (w: Awaited<ReturnType<typeof world>>, r: Awaited<ReturnType<typeof rpcThroughArtifact>>, store: string) => {
  expect(r.stderr).not.toContain("fake-key-not-real")
  expect(r.stderr).not.toContain("poison")
  expect(fs.existsSync(poisonMarker)).toBe(false)
  const names = r.commands.map((c) => c.name)
  expect(names).toContain("skill:alpha")
  expect(names).not.toContain("skill:beta")
  expect(names).not.toContain("skill:base-skill")
  expect(r.commands.filter((c) => c.name === "mcp").map((c) => path.basename(c.sourceInfo?.path ?? ""))).toEqual(["hprof-mcp.mjs"])
  // Selected MCP only; the auth-required selected server uses the route's store; the excluded
  // server whose credentials are in that store is never contacted; base/unselected never spawn.
  expect(r.mcpStatus).toBe("docs: connected, 1 tools (direct)\nsel-http: connected, 1 tools (direct)")
  expect(w.spawned()).toEqual(["docs"])
  expect(w.requests("sel-http").length).toBeGreaterThan(0)
  expect(new Set(w.requests("sel-http"))).toEqual(new Set([`Bearer synthetic-${store}-sel`]))
  expect(w.requests("excl-http")).toEqual([])
  // Session lease held (gate free) while the native child ran; SIGTERM forwarded, Pi's 143 mirrored, lease released.
  expect(r.leasesDuringRun).toBe(1)
  expect(r.lockDuringRun).toBe(false)
  expect(r.exit).toEqual({ code: 143, signal: null })
  expect(fs.existsSync(w.lock)).toBe(false)
  expect(fs.readdirSync(path.join(path.dirname(w.lock), "leases"))).toEqual([])
}

describe.skipIf(unavailable !== undefined)("compiled hprof artifact → real Pi 1.4.0 (renamed, relocated, poisoned cwd)", () => {
  test("shared identity (sdk-host): private-settings model over base catalog, selected skill/MCP only, private MCP OAuth, base untouched", async () => {
    const w = await world("shared")
    const before = snapshot(w.base)
    const r = await rpcThroughArtifact(w)
    expect(r.state?.success, r.stderr).toBe(true)
    expect(r.state.data.model).toMatchObject({ provider: "fakeprov", id: "fake-private" })
    expect(r.models.data.models.map((m: any) => m.id).sort()).toEqual(["fake-model", "fake-private"])
    expectCommonCuration(w, r, "private")
    expect(snapshot(w.base)).toEqual(before)
    expect(fs.existsSync(path.join(w.privateDir, "auth.json"))).toBe(false)
  }, 90_000)

  test("legacy changelog-only drift restarts twice and keeps the selected skills and base identity", async () => {
    const w = await world("shared")
    const managed = path.join(w.privateDir, "settings.json")
    const original = fs.readFileSync(managed, "utf8")
    const base = snapshot(w.base)
    fs.writeFileSync(managed, JSON.stringify({ ...JSON.parse(original), lastChangelogVersion: "1.4.0" }, null, 2) + "\n")
    for (let i = 0; i < 2; i++) {
      const r = await rpcThroughArtifact(w)
      expect(r.state?.success, r.stderr).toBe(true)
      expect(r.commands.map((c) => c.name)).toContain("skill:alpha")
      expect(fs.readFileSync(managed, "utf8")).toBe(original)
      expect(JSON.parse(fs.readFileSync(path.join(w.privateDir, "pi-runtime/settings.json"), "utf8")).lastChangelogVersion).toBe("1.4.0")
      expect(snapshot(w.base)).toEqual(base)
    }
  }, 90_000)

  test.skipIf(process.platform === "win32" || !Bun.which("python3"))("interactive startup can restart and list skills without mutating owned settings", async () => {
    const w = await world("shared")
    const managed = path.join(w.privateDir, "settings.json")
    const runtime = path.join(w.privateDir, "pi-runtime", "settings.json")
    const original = fs.readFileSync(managed, "utf8")
    const base = snapshot(w.base)
    const child = Bun.spawn(["python3", path.join(repo, "test/fixtures/native-context/interactive-startup.py"), managed, runtime,
      binary, "run", w.file, "dev", "pi", "strict", "--", "--offline"], {
      cwd, env: { ...w.env, TERM: "xterm-256color" }, stdout: "pipe", stderr: "pipe"
    })
    const [status, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    expect(status, error).toBe(0)
    const restarted = Bun.spawnSync([binary, "run", w.file, "dev", "pi", "strict", "--", "--offline", "--print"], {
      cwd, env: w.env, stdin: "ignore", stdout: "pipe", stderr: "pipe"
    })
    expect(restarted.exitCode, restarted.stderr.toString()).toBe(0)
    expect(JSON.parse(output).markerLocation).toBe("runtime")
    expect(fs.readFileSync(managed, "utf8")).toBe(original)
    expect(JSON.parse(fs.readFileSync(runtime, "utf8")).lastChangelogVersion).toBe("1.4.0")
    const listed = await rpcThroughArtifact(w)
    expect(listed.state?.success, listed.stderr).toBe(true)
    expect(listed.commands.map((c) => c.name)).toContain("skill:alpha")
    expect(snapshot(w.base)).toEqual(base)
  }, 90_000)

  test("isolated identity: native Pi CLI on the private agent dir, selected skill/MCP only, private MCP OAuth, base untouched", async () => {
    const w = await world("isolated")
    const before = snapshot(w.base)
    const r = await rpcThroughArtifact(w)
    expect(r.state?.success, r.stderr).toBe(true)
    // Fresh identity: the base catalog/provider is not visible, so the profile model cannot resolve.
    expect(r.state.data.model?.provider).not.toBe("fakeprov")
    expect(r.models.data.models.filter((m: any) => m.provider === "fakeprov")).toEqual([])
    expectCommonCuration(w, r, "private")
    expect(snapshot(w.base)).toEqual(before)
  }, 90_000)

  test("base-agent-dir (EXPERIMENTAL): readiness labelled, selected MCP only with base MCP OAuth, base settings bytes unchanged", async () => {
    const w = await world("experimental")
    const plan = Bun.spawnSync([binary, "plan", w.file, "dev"], { cwd, env: w.env, stdout: "pipe", stderr: "pipe" })
    expect(plan.exitCode, plan.stderr.toString()).toBe(0)
    expect(plan.stdout.toString()).toMatch(/identity +shared via base-agent-dir \(EXPERIMENTAL\); readiness ready/)
    const planJson = JSON.parse(Bun.spawnSync([binary, "plan", w.file, "dev", "--json"], { cwd, env: w.env, stdout: "pipe" }).stdout.toString())
    expect(planJson.nativeContext).toMatchObject({ route: "base-agent-dir", experimental: true })
    const watched = ["settings.json", "auth.json", "models.json", "mcp.json", "mcp-auth.json"]
    const bytes = () => watched.map((f) => fs.readFileSync(path.join(w.base, f), "utf8"))
    const before = bytes()
    const listing = (fs.readdirSync(w.base, { recursive: true }) as Array<string>).sort()
    const r = await rpcThroughArtifact(w)
    expect(r.state?.success, r.stderr).toBe(true)
    expect(r.state.data.model).toMatchObject({ provider: "fakeprov", id: "fake-private" })
    expectCommonCuration(w, r, "base")
    expect(bytes()).toEqual(before)
    // Experimental means native writes land in the base: Pi 1.4.0 adds its models-store.json and nothing else here.
    expect((fs.readdirSync(w.base, { recursive: true }) as Array<string>).sort().filter((f) => !listing.includes(f))).toEqual(["models-store.json"])
  }, 90_000)
})

if (unavailable !== undefined) test.skip(`real Pi artifact tests skipped: ${unavailable}`, () => {})
