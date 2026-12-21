// T3 supervision behavior (acceptance A19-A23 at implementation level): the ACTUAL reviewed T3 hook,
// prepared by `prepareT3Supervision`, loaded by REAL installed Pi 1.4.0 through hprof's guarded public
// SDK composition and stock `runRpcMode`, decides tool calls. A scripted no-network faux model emits
// tool calls; the test plays T3's side of the RPC confirm dialog. A source digest is not the check
// here: denials, auto-accepts and read-only attribution are observed through tool events and the
// filesystem. Synthetic HOME/T3 base/Pi base, fake local MCP endpoint and fake token canary only; no
// provider request, model turn, real T3 state or credentials. Skipped when Pi 1.4.0 or Node 24 is absent.
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { piSessionLibrarySource, PI_SESSION_LIBRARY_FILE } from "../../src/native/pi/session-host.ts"
import { prepareT3Supervision, T3_HOOK_FILENAME, type T3Supervision } from "../../src/integrations/t3/supervision.ts"
import { REVIEWED_T3_HOOKS } from "../../src/integrations/t3/supervision.ts"

const PI = path.join(os.homedir(), ".pi/agent/install/releases/1.4.0/node_modules/@earendil-works/pi-coding-agent")
const NODE = Bun.which("node")
const NODE24 = NODE !== null && /^v24\./.test(spawnSync(NODE, ["--version"], { encoding: "utf8" }).stdout)
const available = NODE24 && fs.existsSync(path.join(PI, "dist/index.js")) && process.platform === "darwin"
const FIXTURES = path.join(import.meta.dir, "..", "fixtures", "t3-supervision")
const CANARY = "t3sup-canary-token-91c4e7"
const scratch: Array<string> = []
const servers: Array<{ stop: (force?: boolean) => void }> = []
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true)
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

interface Setup {
  readonly root: string
  readonly home: string
  readonly work: string
  readonly outside: string
  readonly markers: string
  readonly invocation: string
  readonly agent: string
  readonly t3Hook: string
  readonly host: string
}

/** Synthetic world: T3's materialized hook at HOME/.t3/caches, caller worktree, private invocation root. */
const setupWorld = (hookSource: string): Setup => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-t3sup-hook-")))
  scratch.push(root)
  const dirs = Object.fromEntries(["home", "work", "outside", "markers", "base", "invocation/agent", "invocation/host"].map((d) => {
    fs.mkdirSync(path.join(root, d), { recursive: true, mode: 0o700 })
    return [d, path.join(root, d)]
  }))
  fs.writeFileSync(path.join(root, "base", "auth.json"), "{}\n")
  fs.writeFileSync(path.join(root, "base", "models.json"), "{\"providers\":{}}\n")
  const t3Hook = path.join(dirs.home!, ".t3", "caches", T3_HOOK_FILENAME)
  fs.mkdirSync(path.dirname(t3Hook), { recursive: true })
  fs.writeFileSync(t3Hook, hookSource)
  fs.writeFileSync(path.join(dirs.work!, "a.txt"), "hello\n")
  fs.writeFileSync(path.join(dirs.outside!, "secret.txt"), "outside\n")
  const host = path.join(root, "invocation", "host")
  fs.writeFileSync(path.join(host, PI_SESSION_LIBRARY_FILE), piSessionLibrarySource)
  fs.copyFileSync(path.join(FIXTURES, "driver.mjs"), path.join(host, "driver.mjs"))
  return {
    root, home: dirs.home!, work: dirs.work!, outside: dirs.outside!, markers: dirs.markers!,
    invocation: path.join(root, "invocation"), agent: path.join(root, "invocation", "agent"), t3Hook, host
  }
}

/** What T3 hands the facade for a real session, then hprof's preparation of it. */
const prepare = (s: Setup, t3Env: Record<string, string>): T3Supervision => {
  const outcome = Effect.runSync(prepareT3Supervision({
    hookPath: s.t3Hook,
    invocationRoot: s.invocation,
    callerCwd: s.work,
    environment: { HOME: s.home, PATH: "/usr/bin:/bin", T3_PI_MCP_EXTENSION_PATH: s.t3Hook, T3CODE_THREAD_ID: "thread-sup-1", ...t3Env },
    piVersion: "1.4.0",
    profileMcpServers: []
  }).pipe(Effect.result))
  if (!Result.isSuccess(outcome)) throw new Error(`preparation refused: ${outcome.failure.code}`)
  return outcome.success
}

interface Confirm { readonly title: string; readonly message: string }
interface Run {
  readonly confirms: ReadonlyArray<Confirm>
  readonly results: ReadonlyMap<string, { readonly isError: boolean; readonly text: string }>
  readonly notices: ReadonlyArray<string>
  readonly stdout: string
  readonly stderr: string
}

/**
 * One real-session process: minimal env + the prepared T3 additions (merged as the host will),
 * extensions [probe?, faux provider, hook]. `answer` plays T3's approval UI.
 */
const session = (s: Setup, options: {
  readonly hook: string
  readonly env: ReadonlyMap<string, string> | Record<string, string>
  readonly tools: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>
  readonly answer: (confirm: Confirm) => boolean
  readonly probeTools?: ReadonlyArray<string>
}): Promise<Run> => {
  const script = path.join(s.root, `script-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(script, JSON.stringify([{ tools: options.tools }, { text: "done" }]))
  const config = path.join(s.host, "config.json")
  fs.writeFileSync(config, JSON.stringify({
    piPackage: PI,
    baseAgentDir: path.join(s.root, "base"),
    extensions: [...(options.probeTools ? [path.join(FIXTURES, "probe.mjs")] : []), path.join(FIXTURES, "faux-provider.mjs"), options.hook]
  }))
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: s.home,
    PI_CODING_AGENT_DIR: s.agent,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    T3SUP_SCRIPT: script,
    T3SUP_MARKERS: s.markers,
    T3SUP_PROBE_TOOLS: (options.probeTools ?? []).join(","),
    ...(options.env instanceof Map ? Object.fromEntries(options.env) : options.env)
  }
  return new Promise((resolve, reject) => {
    const child = spawn(NODE!, [path.join(s.host, "driver.mjs"), config], { cwd: s.work, env, stdio: ["pipe", "pipe", "pipe"] })
    const confirms: Array<Confirm> = []
    const results = new Map<string, { isError: boolean; text: string }>()
    const notices: Array<string> = []
    let stdout = ""
    let stderr = ""
    let pending = ""
    let settled = false
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`session timed out; stderr: ${stderr}`)) }, 45_000)
    const send = (record: unknown) => child.stdin.write(`${JSON.stringify(record)}\n`)
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.stdout.on("data", (chunk) => {
      stdout += chunk
      pending += chunk
      for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
        const line = pending.slice(0, i)
        pending = pending.slice(i + 1)
        const event = JSON.parse(line)
        if (event.type === "extension_ui_request" && event.method === "confirm") {
          const confirm = { title: event.title as string, message: event.message as string }
          confirms.push(confirm)
          send({ type: "extension_ui_response", id: event.id, confirmed: options.answer(confirm) })
        } else if (event.type === "extension_ui_request" && event.method === "notify") {
          notices.push(event.message)
        } else if (event.type === "tool_execution_end") {
          results.set(event.toolCallId, { isError: event.isError === true, text: JSON.stringify(event.result) })
        } else if (event.type === "agent_settled") {
          settled = true
          child.kill("SIGTERM")
        }
      }
    })
    child.on("exit", () => {
      clearTimeout(timer)
      if (!settled) reject(new Error(`session ended before settling; stderr: ${stderr}`))
      else resolve({ confirms, results, notices, stdout, stderr })
    })
    setTimeout(() => send({ id: "prompt-1", type: "prompt", message: "go" }), 50)
  })
}

const result = (run: Run, index: number) => run.results.get(`call-${index}`)!
const titles = (run: Run) => run.confirms.map((c) => c.title).sort()
const marker = (s: Setup, name: string) => fs.existsSync(path.join(s.markers, name))
const deny = () => false

/** Every file under `dir` (recursively) whose text contains `needle`. */
const filesContaining = (dir: string, needle: string): Array<string> =>
  (fs.readdirSync(dir, { recursive: true }) as Array<string>)
    .map((rel) => path.join(dir, rel))
    .filter((file) => fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8").includes(needle))

/** A minimal fake T3 MCP endpoint on loopback: JSON-RPC initialize/tools/list/tools/call. */
const fakeT3Mcp = () => {
  const calls: Array<string> = []
  const bearers = new Set<string>()
  const tools = [
    { name: "t3_status", description: "status", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    { name: "t3_mutate", description: "mutate", inputSchema: { type: "object", properties: {} } }
  ]
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bearers.add(request.headers.get("authorization") ?? "")
      const body = await request.json() as { id?: number; method: string; params?: { name?: string } }
      if (body.id === undefined) return new Response(null, { status: 202 })
      const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result: value })
      if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-t3", version: "0" } })
      if (body.method === "tools/list") return reply({ tools })
      if (body.method === "tools/call") {
        calls.push(body.params?.name ?? "")
        return reply({ content: [{ type: "text", text: "ok" }] })
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { message: "unknown method" } })
    }
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls, bearers }
}

// Every reviewed rendering must enforce the same supervision; run the whole suite per hook.
for (const reviewed of REVIEWED_T3_HOOKS) describe.skipIf(!available)(`actual T3 hook ${reviewed.id} on Pi 1.4.0`, () => {
  const setup = (): Setup => setupWorld(reviewed.source)
  test("approval-required without MCP: builtin read passes, bash/write/edit ask and a denied tool never runs", async () => {
    const s = setup()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "approval-required" })
    expect(prepared.mcp).toBe("none")
    const run = await session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      answer: deny,
      tools: [
        { name: "bash", args: { command: `echo ran > ${path.join(s.markers, "bash")}` } },
        { name: "read", args: { path: "a.txt" } },
        { name: "write", args: { path: "new.txt", content: "x" } },
        { name: "edit", args: { path: "a.txt", edits: [{ oldText: "hello", newText: "changed" }] } }
      ]
    })
    expect(titles(run)).toEqual(["Allow bash?", "Allow edit?", "Allow write?"])
    expect(result(run, 0).isError && result(run, 2).isError && result(run, 3).isError).toBe(true)
    expect(result(run, 0).text).toContain("declined in T3 Code")
    expect(result(run, 1)).toEqual({ isError: false, text: expect.stringContaining("hello") })
    expect(marker(s, "bash")).toBe(false)
    expect(fs.existsSync(path.join(s.work, "new.txt"))).toBe(false)
    expect(fs.readFileSync(path.join(s.work, "a.txt"), "utf8")).toBe("hello\n")
    // The no-MCP branch of the hook ran (its tool_call registration precedes that early return).
    expect(run.notices.some((n) => n.includes("t3-code MCP unavailable"))).toBe(true)
  }, 60_000)

  test("auto-accept-edits: only workspace edits skip approval; outside, linked and bash still ask", async () => {
    const s = setup()
    fs.symlinkSync(path.join(s.outside, "secret.txt"), path.join(s.work, "link.txt"))
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "auto-accept-edits" })
    const run = await session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      // Approve bash only: the confirm is the gate, not a blanket block.
      answer: (c) => c.title === "Allow bash?",
      tools: [
        { name: "write", args: { path: "inside.txt", content: "in" } },
        { name: "write", args: { path: path.join(s.outside, "new.txt"), content: "out" } },
        { name: "edit", args: { path: "link.txt", edits: [{ oldText: "outside", newText: "pwned" }] } },
        { name: "bash", args: { command: `echo ran > ${path.join(s.markers, "bash")}` } }
      ]
    })
    expect(titles(run)).toEqual(["Allow bash?", "Allow edit?", "Allow write?"])
    expect(run.confirms.find((c) => c.title === "Allow write?")!.message).toContain(path.join(s.outside, "new.txt"))
    expect(result(run, 0).isError).toBe(false)
    expect(fs.readFileSync(path.join(s.work, "inside.txt"), "utf8")).toBe("in")
    expect(fs.existsSync(path.join(s.outside, "new.txt"))).toBe(false)
    expect(fs.readFileSync(path.join(s.outside, "secret.txt"), "utf8")).toBe("outside\n")
    expect(marker(s, "bash")).toBe(true)
  }, 60_000)

  test("full-access only when T3 says so explicitly: nothing asks", async () => {
    const s = setup()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "full-access" })
    const run = await session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      answer: deny,
      tools: [
        { name: "bash", args: { command: `echo ran > ${path.join(s.markers, "bash")}` } },
        { name: "write", args: { path: path.join(s.outside, "new.txt"), content: "out" } }
      ]
    })
    expect(run.confirms).toEqual([])
    expect(marker(s, "bash")).toBe(true)
    expect(fs.readFileSync(path.join(s.outside, "new.txt"), "utf8")).toBe("out")
  }, 60_000)

  test("lookalike and unknown extension tools ask, even under builtin or T3 names", async () => {
    const s = setup()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "approval-required" })
    const run = await session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      answer: deny,
      probeTools: ["read", "unknown_probe", "mcp__t3-code__lookalike"],
      tools: [
        { name: "read", args: { path: "a.txt" } },
        { name: "unknown_probe", args: {} },
        { name: "mcp__t3-code__lookalike", args: {} }
      ]
    })
    expect(titles(run)).toEqual(["Allow mcp__t3-code__lookalike?", "Allow read?", "Allow unknown_probe?"])
    for (const name of ["read", "unknown_probe", "mcp__t3-code__lookalike"]) expect(marker(s, `probe-${name}`)).toBe(false)
  }, 60_000)

  test("T3 MCP: read-only hint trusted only for the hook's own tools; token reaches only the session and the endpoint", async () => {
    const s = setup()
    const mcp = fakeT3Mcp()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "approval-required", T3_MCP_URL: mcp.url, T3_MCP_BEARER_TOKEN: CANARY })
    expect(prepared.mcp).toBe("t3-endpoint")
    const run = await session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      answer: deny,
      // A lookalike under a T3-style name is never in the hook's read-only set.
      probeTools: ["mcp__t3-code__t3_status_copy"],
      tools: [
        { name: "mcp__t3-code__t3_status", args: {} },
        { name: "mcp__t3-code__t3_mutate", args: {} },
        { name: "mcp__t3-code__t3_status_copy", args: {} }
      ]
    })
    expect(titles(run)).toEqual(["Allow mcp__t3-code__t3_mutate?", "Allow mcp__t3-code__t3_status_copy?"])
    expect(result(run, 0).isError).toBe(false)
    expect(mcp.calls).toEqual(["t3_status"])
    expect(marker(s, "probe-mcp__t3-code__t3_status_copy")).toBe(false)
    // Canary: the intended real session used it (bearer at the endpoint) ...
    expect([...mcp.bearers]).toEqual([`Bearer ${CANARY}`])
    // ... and it is in no output, generated file or private state.
    expect(run.stdout).not.toContain(CANARY)
    expect(run.stderr).not.toContain(CANARY)
    expect(filesContaining(s.root, CANARY)).toEqual([])
  }, 60_000)

  test("T3 MCP: another extension claiming a T3 tool name stops startup before any tool runs", async () => {
    // Pi 1.4.0 refuses duplicate extension tool names at load, so a same-name lookalike cannot
    // inherit the server's read-only hint: the host fails closed instead.
    const s = setup()
    const mcp = fakeT3Mcp()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "approval-required", T3_MCP_URL: mcp.url, T3_MCP_BEARER_TOKEN: CANARY })
    const started = session(s, {
      hook: prepared.extensionPath,
      env: prepared.environment,
      answer: deny,
      probeTools: ["mcp__t3-code__t3_status"],
      tools: [{ name: "mcp__t3-code__t3_status", args: {} }]
    })
    await expect(started).rejects.toThrow("conflicts with")
    expect(mcp.calls).toEqual([])
    expect(marker(s, "probe-mcp__t3-code__t3_status")).toBe(false)
  }, 60_000)

  test("control: attribution path differing from the loaded path loses read-only MCP trust", async () => {
    // Load the verified private copy but attribute T3's original path: the hook's exact sourceInfo.path
    // check now fails, so even the read-only tool asks. The prepared env (equal paths) is what grants it.
    const s = setup()
    const mcp = fakeT3Mcp()
    const prepared = prepare(s, { T3_PI_RUNTIME_MODE: "approval-required", T3_MCP_URL: mcp.url, T3_MCP_BEARER_TOKEN: CANARY })
    const env = new Map(prepared.environment)
    env.set("T3_PI_MCP_EXTENSION_PATH", s.t3Hook)
    const run = await session(s, { hook: prepared.extensionPath, env, answer: deny, tools: [{ name: "mcp__t3-code__t3_status", args: {} }] })
    expect(titles(run)).toEqual(["Allow mcp__t3-code__t3_status?"])
    expect(mcp.calls).toEqual([])
  }, 60_000)

  test("control: the hook without a mode runs everything unasked, which preparation refuses beforehand", async () => {
    const s = setup()
    const refusal = Effect.runSync(prepareT3Supervision({
      hookPath: s.t3Hook, invocationRoot: s.invocation, callerCwd: s.work, piVersion: "1.4.0", profileMcpServers: [],
      environment: { HOME: s.home, T3_PI_MCP_EXTENSION_PATH: s.t3Hook, T3CODE_THREAD_ID: "thread-sup-1" }
    }).pipe(Effect.result))
    expect(Result.isFailure(refusal) && refusal.failure.code).toBe("T3_SUPERVISION_MODE_MISSING")
    // Broken variant, bypassing preparation: the hook's own fallback is full-access.
    const run = await session(s, {
      hook: s.t3Hook,
      env: { T3_PI_MCP_EXTENSION_PATH: s.t3Hook, T3CODE_THREAD_ID: "thread-sup-1" },
      answer: deny,
      tools: [{ name: "bash", args: { command: `echo ran > ${path.join(s.markers, "bash")}` } }]
    })
    expect(run.confirms).toEqual([])
    expect(marker(s, "bash")).toBe(true)
  }, 60_000)
})
