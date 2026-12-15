// End-to-end through the public CLI: `hprof run` on a manifest v2 profile with
// the default shared identity (generated SDK host) runs the REAL installed Pi
// 1.4.0 in RPC mode against a synthetic base agent dir. No sign-in, no model
// request (PI_OFFLINE, fake provider on a closed port). Observes: private
// settings model + base catalog, selected skill only, selected MCP server only,
// base bytes/listing unchanged, lock released, private sessions.
import { afterEach, describe, expect, test } from "bun:test"
import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { FIXTURE_SERVER, NODE, PI_RELEASE, piUnavailableReason, readMarkers } from "../../fixtures/mcp/pi-rpc.ts"

const main = path.resolve(import.meta.dir, "../../../src/main.ts")
const unavailable = piUnavailableReason()
const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const snapshot = (dir: string) =>
  (fs.readdirSync(dir, { recursive: true }) as Array<string>).sort().map((f) => {
    const full = path.join(dir, f)
    return [f, fs.lstatSync(full).isDirectory() ? "<dir>" : fs.readFileSync(full, "utf8")]
  })
const skill = (name: string) => `---\nname: ${name}\ndescription: fixture skill ${name}\n---\n# ${name}\n`

const setup = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-e2e-")))
  roots.push(root)
  const base = path.join(root, "base")
  const markers = path.join(root, "markers.jsonl")
  write(path.join(base, "auth.json"), JSON.stringify({ fakeprov: { type: "api_key", key: "fake-key-not-real" } }))
  write(path.join(base, "models.json"), JSON.stringify({ providers: { fakeprov: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "fake-key-not-real", models: [{ id: "fake-model" }, { id: "fake-private" }] } } }))
  write(path.join(base, "models-store.json"), "{}")
  write(path.join(base, "settings.json"), JSON.stringify({ defaultProvider: "fakeprov", defaultModel: "fake-model", defaultThinkingLevel: "low" }))
  write(path.join(base, "mcp.json"), JSON.stringify({ mcpServers: { basesrv: { command: NODE, args: [FIXTURE_SERVER, "stdio", markers, "basesrv"] } } }))
  write(path.join(base, "skills", "base-skill", "SKILL.md"), skill("base-skill"))
  write(path.join(base, "AGENTS.md"), "BASE_AGENTS_MARKER\n")
  for (const name of ["alpha", "beta"]) write(path.join(root, "skills", name, "SKILL.md"), skill(name))
  fs.mkdirSync(path.join(root, "work"))
  fs.mkdirSync(path.join(root, "home"))
  const manifest = {
    version: 2,
    stateRoot: path.join(root, "state"),
    sources: { authored: { root: path.join(root, "skills"), origin: "authored", owner: "user" } },
    bindings: {},
    base: ["alpha"],
    profiles: { dev: { purpose: "End-to-end", cwd: path.join(root, "work"), add: [], exclude: [], settings: { pi: { defaultModel: "fake-private" } } } },
    targets: { pi: { executable: "pi", env: [] } },
    native: { pi: { baseAgentDir: base, package: { root: PI_RELEASE, node: NODE } } },
    mcp: {
      servers: {
        docs: { command: NODE, args: [FIXTURE_SERVER, "stdio", markers, "docs", "lookup"], exposure: "direct" },
        unused: { command: NODE, args: [FIXTURE_SERVER, "stdio", markers, "unused"] }
      },
      base: ["docs"]
    }
  }
  write(path.join(root, "profiles.json"), JSON.stringify(manifest, null, 2))
  return { root, base, markers, file: path.join(root, "profiles.json"), state: path.join(root, "state") }
}

/** Run `hprof run ... -- --mode rpc --no-session [extra]`, issue RPC commands through hprof's inherited stdio. */
const rpcThroughHprof = async (f: ReturnType<typeof setup>, extra: ReadonlyArray<string> = []) => {
  const env = { PATH: process.env.PATH!, HOME: path.join(f.root, "home"), TMPDIR: os.tmpdir() }
  const child = spawn(process.execPath, [main, "run", f.file, "dev", "pi", "strict", "--", "--mode", "rpc", "--no-session", ...extra], { cwd: os.tmpdir(), env, stdio: ["pipe", "pipe", "pipe"] })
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
      if (line) events.push(JSON.parse(line)) // stdout must be pure native protocol: any manager line would throw here
    }
  })
  const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`)
  const waitFor = async (id: string, ms = 20_000) => {
    for (const end = Date.now() + ms; Date.now() < end && exit === undefined; await Bun.sleep(50)) {
      const hit = events.find((e) => e.type === "response" && e.id === id)
      if (hit) return hit
    }
    return undefined
  }
  send({ id: "state", type: "get_state" })
  const state = await waitFor("state")
  send({ id: "models", type: "get_available_models" })
  const models = await waitFor("models")
  send({ id: "cmds", type: "get_commands" })
  const commands = await waitFor("cmds")
  await Bun.sleep(1500) // MCP background connection
  const view = path.join(f.state, "profiles", "dev", "pi")
  const leasesDuringRun = fs.existsSync(path.join(view, "leases")) ? fs.readdirSync(path.join(view, "leases")).length : 0
  const lockDuringRun = fs.existsSync(path.join(view, ".lock"))
  child.kill("SIGTERM")
  for (const end = Date.now() + 15_000; exit === undefined && Date.now() < end;) await Bun.sleep(50)
  return { state, models, commands, stderr, exit, leasesDuringRun, lockDuringRun }
}

describe.skipIf(unavailable !== undefined)("hprof run → generated SDK host → real Pi 1.4.0 (shared identity default)", () => {
  test("private settings model, base catalog, selected skill and MCP only; base untouched; lease released", async () => {
    const f = setup()
    const before = snapshot(f.base)
    const r = await rpcThroughHprof(f)
    expect(r.stderr).not.toContain("fake-key-not-real")
    expect(r.state?.success).toBe(true)
    expect(r.state.data.model.id).toBe("fake-private")
    expect(r.state.data.model.provider).toBe("fakeprov")
    expect(r.models.data.models.map((m: any) => m.id).sort()).toEqual(["fake-model", "fake-private"])
    const names = r.commands.data.commands.map((c: any) => c.name)
    expect(names).toContain("skill:alpha")
    expect(names).not.toContain("skill:beta")
    expect(names).not.toContain("skill:base-skill")
    const spawned = readMarkers(f.markers).filter((m) => m.event === "spawned").map((m) => m.label)
    expect(spawned).toContain("docs")
    expect(spawned).not.toContain("unused")
    expect(spawned).not.toContain("basesrv")
    expect(r.leasesDuringRun).toBe(1) // a session lease is held while Pi runs; the gate itself is free
    expect(r.lockDuringRun).toBe(false)
    // Termination: hprof forwards SIGTERM to the child and re-raises the native outcome.
    expect(r.exit).toBeDefined()
    expect(fs.existsSync(path.join(f.state, "profiles", "dev", "pi", ".lock"))).toBe(false)
    expect(fs.readdirSync(path.join(f.state, "profiles", "dev", "pi", "leases"))).toEqual([])
    // Base: identical bytes and listing (no auth.json rewrite, no models-store.json, no sessions).
    expect(snapshot(f.base)).toEqual(before)
    // Private agent dir holds the hprof-owned settings and Pi's private state only.
    const priv = path.join(f.state, "profiles", "dev", "pi", "native")
    const settings = JSON.parse(fs.readFileSync(path.join(priv, "settings.json"), "utf8"))
    expect(settings).toMatchObject({ defaultProvider: "fakeprov", defaultModel: "fake-private", defaultThinkingLevel: "low", packages: [], extensions: [] })
    expect(fs.existsSync(path.join(priv, "auth.json"))).toBe(false)
  }, 60_000)

  test("observed skill commands match the report's by-name-loadable count; hidden skills stay unlisted but loadable (A12)", async () => {
    const f = setup()
    // beta is selected but hidden from model listing (Pi disable-model-invocation).
    write(path.join(f.root, "skills", "beta", "SKILL.md"), "---\nname: beta\ndescription: hidden fixture skill\ndisable-model-invocation: true\n---\n# beta\n")
    const manifest = JSON.parse(fs.readFileSync(f.file, "utf8"))
    manifest.base = ["alpha", "beta"]
    fs.writeFileSync(f.file, JSON.stringify(manifest, null, 2))
    const report = JSON.parse(Bun.spawnSync([process.execPath, main, "report", f.file, "dev", "--json"], { cwd: os.tmpdir(), env: { PATH: process.env.PATH!, HOME: path.join(f.root, "home") }, stdout: "pipe" }).stdout.toString())
    expect(report.counts.selected).toBe(2)
    expect(report.counts.expectedListed).toBe(1)
    expect(report.counts.byNameLoadable).toBe(2)
    const r = await rpcThroughHprof(f)
    const skillCommands = r.commands.data.commands.filter((c: any) => c.source === "skill" || (typeof c.name === "string" && c.name.startsWith("skill:")))
    const observed = skillCommands.map((c: any) => c.name).sort()
    expect(observed).toEqual(["skill:alpha", "skill:beta"])
    expect(observed.length).toBe(report.counts.byNameLoadable)
  }, 60_000)

  // Both routes: the sdk-host skips config.mcpExtensions; the native CLI route omits the MCP `-e`
  // modules (conditionalArgs). Pi's own --no-mcp alone would leave the profile's servers running.
  for (const route of ["sdk-host", "isolated"] as const) {
    test(`--no-mcp drops the profile's MCP servers for the run (${route})`, async () => {
      const f = setup()
      if (route === "isolated") {
        const manifest = JSON.parse(fs.readFileSync(f.file, "utf8"))
        manifest.native.pi = { identity: "isolated" }
        manifest.targets.pi = { executable: NODE, prefixArgs: [path.join(PI_RELEASE, "dist/bundle/cli.js")], env: [] }
        fs.writeFileSync(f.file, JSON.stringify(manifest, null, 2))
      }
      const withMcp = await rpcThroughHprof(f)
      expect(withMcp.state?.success, withMcp.stderr).toBe(true)
      expect(readMarkers(f.markers).filter((m) => m.event === "spawned").map((m) => m.label)).toContain("docs")
      fs.rmSync(f.markers, { force: true })
      const r = await rpcThroughHprof(f, ["--no-mcp"])
      expect(r.state?.success, r.stderr).toBe(true)
      expect(readMarkers(f.markers)).toEqual([])
    }, 90_000)
  }

  test("missing base auth.json: run refused before any mutation, base listing unchanged, nothing spawned", () => {
    const f = setup()
    fs.rmSync(path.join(f.base, "auth.json"))
    const before = snapshot(f.base)
    const r = Bun.spawnSync([process.execPath, main, "run", f.file, "dev", "pi", "strict", "--", "--mode", "rpc", "--no-session"], { cwd: os.tmpdir(), env: { PATH: process.env.PATH!, HOME: path.join(f.root, "home") }, stdout: "pipe", stderr: "pipe" })
    expect(r.exitCode).toBe(1)
    expect(r.stdout.toString()).toBe("")
    expect(r.stderr.toString()).toContain("error[PI_BASE_AUTH_MISSING]")
    expect(snapshot(f.base)).toEqual(before)
    expect(fs.existsSync(f.state)).toBe(false)
    expect(readMarkers(f.markers)).toEqual([])
  })
})

if (unavailable !== undefined) test.skip(`real Pi e2e skipped: ${unavailable}`, () => {})
