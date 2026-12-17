// T3 real sessions through PRODUCTION `hprof t3-pi PROFILE pi -- --mode rpc [--session F] --extension HOOK`
// (acceptance A10/A15-A23/A26 at implementation level): the current registered profile, T3's reviewed
// hook prepared privately, selected profile MCP, the guarded SDK host and stock runRpcMode on the REAL
// installed Pi 1.4.0. A scripted no-network faux model (a declared provider module) emits real tool
// calls; the test plays T3's approval UI and owns the process group like T3 (TERM, ~1 s, KILL).
// Synthetic HOME/T3 base/Pi base, a loopback fake T3 MCP endpoint, a fake stdio MCP server and a
// canary token only: no provider request, real T3 state, credentials or settings.
// Skipped when Pi 1.4.0 or Node 24 is absent.
import { afterEach, describe, expect, test } from "bun:test"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { T3_HOOK_FILENAME } from "../../src/integrations/t3/supervision.ts"
import { T3_PI_HOOK_886F8E20 } from "../../src/integrations/t3/supervision-hook-886f8e20.ts"
import { main } from "./launch/helpers.ts"
import { available, CANARY, environment, hostFixture, type HostFixture, NODE, write } from "./t3/host-fixture.ts"

const FIXTURES = path.join(import.meta.dir, "..", "fixtures")
const TOKEN = "t3-real-canary-token-5d0b77"
const live: Array<ChildProcess> = []
const servers: Array<{ stop: (force?: boolean) => void }> = []
const strays: Array<number> = []
afterEach(() => {
  for (const child of live.splice(0)) {
    try {
      process.kill(-child.pid!, "SIGKILL")
    } catch {
      // already gone
    }
  }
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // already gone
    }
  }
  for (const server of servers.splice(0)) server.stop(true)
})

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (what: string, predicate: () => boolean, timeout = 20_000) => {
  const end = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await delay(25)
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}
const pgid = (pid: number) => Number(spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim())
const ppid = (pid: number) => Number(spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim())
/** Creation identity (ps lstart); "" once the process is gone. */
const started = (pid: number) => spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim()

interface Real extends HostFixture {
  readonly hook: string
  readonly script: string
  readonly work: string
  readonly outside: string
}

/** Host fixture + faux provider module, T3's materialized hook in HOME/.t3/caches and a selected stdio MCP server. */
const realFixture = (options: { readonly mcp?: Record<string, unknown> } = {}): Real => {
  const f = hostFixture({ ownership: true })
  const hook = path.join(f.home, ".t3", "caches", T3_HOOK_FILENAME)
  write(hook, T3_PI_HOOK_886F8E20)
  const script = path.join(f.root, "script.json")
  f.data.native.pi.providerModules.push({ path: path.join(FIXTURES, "t3-supervision", "faux-provider.mjs") })
  f.data.targets.pi.env = ["T3SUP_SCRIPT", "T3_CANARY"]
  f.data.mcp = {
    servers: options.mcp ?? {
      fakestdio: { command: NODE, args: [path.join(FIXTURES, "t3", "mcp-stdio-server.mjs")], env: { MARK_DIR: "${T3RS_MARKERS}" }, exposure: "direct" }
    },
    base: Object.keys(options.mcp ?? { fakestdio: true })
  }
  f.save()
  const work = f.caller
  write(path.join(work, "a.txt"), "hello\n")
  const outside = path.join(f.root, "outside")
  fs.mkdirSync(outside)
  return { ...f, hook, script, work, outside }
}

type Step = { readonly tools: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }> } | { readonly text: string }
interface Confirm { readonly title: string; readonly message: string }
interface Exit { readonly code: number | null; readonly signal: NodeJS.Signals | null; readonly stdout: string; readonly stderr: string }

const t3Env = (f: Real, extra: Record<string, string> = {}): Record<string, string> => ({
  ...environment(f),
  T3SUP_SCRIPT: f.script,
  T3RS_MARKERS: f.markers,
  T3_PI_RUNTIME_MODE: "approval-required",
  T3_PI_MCP_EXTENSION_PATH: f.hook,
  // The percent-encoded shape T3 gives delegate_task children.
  T3CODE_THREAD_ID: "thread:delegated-task:command%3Amcp%3Areal-1%3Adelegate-task%3Areal-1",
  // Stale T3 values that must never reach a probe or a real session's tools.
  T3_STALE_VALUE: "stale",
  ...extra
})

/** One production `hprof t3-pi` in its OWN process group (T3 owns it); `answer` plays T3's approval UI. */
const start = (f: Real, argv: ReadonlyArray<string>, env: Record<string, string>, answer: (c: Confirm) => boolean = () => false) => {
  const child = spawn(process.execPath, [main, "t3-pi", "ui-expert", "pi", "--", ...argv], { cwd: f.work, env, stdio: ["pipe", "pipe", "pipe"], detached: true })
  live.push(child)
  const events: Array<any> = []
  const confirms: Array<Confirm> = []
  const waiting = new Map<string, (message: any) => void>()
  let pending = ""
  let stdout = ""
  let stderr = ""
  child.stdout!.setEncoding("utf8")
  child.stdout!.on("data", (chunk: string) => {
    stdout += chunk
    pending += chunk
    for (let i = pending.indexOf("\n"); i >= 0; i = pending.indexOf("\n")) {
      const message = JSON.parse(pending.slice(0, i))
      pending = pending.slice(i + 1)
      if (message.type === "response" && waiting.has(message.id)) {
        waiting.get(message.id)!(message)
        waiting.delete(message.id)
        continue
      }
      events.push(message)
      if (message.type === "extension_ui_request" && message.method === "confirm") {
        const confirm = { title: message.title as string, message: message.message as string }
        confirms.push(confirm)
        child.stdin!.write(`${JSON.stringify({ type: "extension_ui_response", id: message.id, confirmed: answer(confirm) })}\n`)
      }
    }
  })
  child.stderr!.setEncoding("utf8")
  child.stderr!.on("data", (chunk: string) => { stderr += chunk })
  const exited = new Promise<Exit>((resolve) => child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr })))
  let serial = 0
  const send = (body: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
    const id = `t3-${++serial}`
    const timer = setTimeout(() => reject(new Error(`no response to ${String(body.type)}; stderr: ${stderr}`)), 30_000)
    waiting.set(id, (message) => { clearTimeout(timer); resolve(message) })
    child.stdin!.write(`${JSON.stringify({ id, ...body })}\n`)
  })
  const settled = (count = 1) => waitFor("agent_settled", () => events.filter((e) => e.type === "agent_settled").length >= count, 45_000)
  const results = () => new Map(events.filter((e) => e.type === "tool_execution_end").map((e) => [e.toolCallId as string, { isError: e.isError === true, text: JSON.stringify(e.result) }]))
  return { pid: child.pid!, send, events, confirms, settled, results, exited, close: () => { child.stdin!.end(); return exited }, stderr: () => stderr }
}
const script = (f: Real, steps: ReadonlyArray<Step>) => fs.writeFileSync(f.script, JSON.stringify(steps))
const marks = (f: Real, prefix: string) => fs.readdirSync(f.markers).filter((n) => n.startsWith(prefix)).map((n) => fs.readFileSync(path.join(f.markers, n), "utf8").trim().split(/\s+/).map(Number))
const filesContaining = (dir: string, needle: string): Array<string> =>
  (fs.readdirSync(dir, { recursive: true }) as Array<string>)
    .map((rel) => path.join(dir, rel))
    .filter((file) => fs.lstatSync(file).isFile() && fs.readFileSync(file, "utf8").includes(needle))
/** T3's stop: TERM the group, KILL it about one second later. */
const t3Stop = async (pid: number, exited: Promise<Exit>) => {
  process.kill(-pid, "SIGTERM")
  const outcome = await Promise.race([exited, delay(1000).then(() => undefined)])
  if (outcome === undefined) {
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      // the group is already empty
    }
  }
  return exited
}

/** A minimal loopback fake of T3's MCP endpoint. */
const fakeT3Mcp = () => {
  const calls: Array<string> = []
  const bearers = new Set<string>()
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      bearers.add(request.headers.get("authorization") ?? "")
      const body = await request.json() as { id?: number; method: string; params?: { name?: string } }
      if (body.id === undefined) return new Response(null, { status: 202 })
      const reply = (value: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result: value })
      if (body.method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-t3", version: "0" } })
      if (body.method === "tools/list") return reply({ tools: [{ name: "t3_status", description: "status", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } }] })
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

const REAL = (f: Real) => ["--mode", "rpc", "--extension", f.hook]

describe.skipIf(!available)("hprof t3-pi real sessions on installed Pi 1.4.0", () => {
  test("supervised tools, T3 and profile MCP, caller-group shell/MCP descendants, scrubbed env and a nonserialized token", async () => {
    const f = realFixture()
    const mcp = fakeT3Mcp()
    const bg = path.join(f.markers, "bg")
    script(f, [
      {
        tools: [
          { name: "bash", args: { command: `ps -o pgid= -p $$; sleep 300 & echo "$!" > ${bg}; ps -o pgid= -p $!; echo "hook=$T3_PI_MCP_EXTENSION_PATH"; env | grep -oE '^T3(CODE)?_[A-Z_]*=' | sort | tr '\\n' ' '` } },
          { name: "read", args: { path: "a.txt" } },
          { name: "write", args: { path: path.join(f.outside, "new.txt"), content: "out" } },
          { name: "mcp__t3-code__t3_status", args: {} },
          { name: "mcp__fakestdio__ping", args: {} }
        ]
      },
      { text: "done" }
    ])
    const client = start(f, REAL(f), t3Env(f, { T3_MCP_URL: mcp.url, T3_MCP_BEARER_TOKEN: TOKEN }), (c) => c.title !== "Allow write?")
    expect((await client.send({ type: "prompt", message: "go" })).success, client.stderr()).toBe(true)
    await client.settled()
    const results = client.results()
    // T3's hook decided: bash and the profile MCP tool asked and ran, the outside write was declined,
    // builtin read and the hook's own read-only T3 tool ran unasked.
    expect(client.confirms.map((c) => c.title).sort()).toEqual(["Allow bash?", "Allow mcp__fakestdio__ping?", "Allow write?"])
    expect(results.get("call-2")!.text).toContain("declined in T3 Code")
    expect(fs.existsSync(path.join(f.outside, "new.txt"))).toBe(false)
    expect(results.get("call-1")).toEqual({ isError: false, text: expect.stringContaining("hello") })
    expect(results.get("call-3")!.isError).toBe(false)
    expect(mcp.calls).toEqual(["t3_status"])
    expect([...mcp.bearers]).toEqual([`Bearer ${TOKEN}`])
    expect(results.get("call-4")!.text).toContain("pong")
    // The model's shell and its background child are in the caller's (T3's) group.
    const out = JSON.parse(results.get("call-0")!.text).content[0].text as string
    const [shellGroup, bgGroup] = out.trim().split("\n").slice(0, 2).map(Number)
    expect([shellGroup, bgGroup]).toEqual([client.pid, client.pid])
    // The loaded hook is the verified private copy, outside the caller cwd, and the env names it.
    const loaded = /hook=(\S+)/.exec(out)![1]!
    expect(loaded).not.toBe(f.hook)
    expect(loaded.startsWith(f.invocations + path.sep) && loaded.endsWith(path.join("t3-supervision", T3_HOOK_FILENAME))).toBe(true)
    expect(fs.readFileSync(loaded, "utf8")).toBe(T3_PI_HOOK_886F8E20)
    // Only the validated T3 values reach the session; stale and even declared-inherited T3_* names were scrubbed.
    expect(out.trim().split("\n").at(-1)!.trim().split(" ").sort()).toEqual(
      ["T3CODE_THREAD_ID=", "T3_MCP_BEARER_TOKEN=", "T3_MCP_URL=", "T3_PI_MCP_EXTENSION_PATH=", "T3_PI_RUNTIME_MODE="]
    )
    // The stdio MCP server and its grandchild are in the caller's group too.
    const [[server, grandchild]] = marks(f, "mcp-") as [[number, number]]
    expect([pgid(server), pgid(grandchild)]).toEqual([client.pid, client.pid])
    const background = Number(fs.readFileSync(bg, "utf8"))
    strays.push(background, server, grandchild)
    // The token is in no output, host file or private state.
    expect(filesContaining(f.root, TOKEN)).toEqual([])
    expect(client.stderr()).not.toContain(TOKEN)

    // T3 stops the thread: group TERM, then KILL. Nothing of the session survives.
    const exit = await t3Stop(client.pid, client.exited)
    expect(exit.stdout).not.toContain(TOKEN)
    await waitFor("group members gone", () => ![background, server, grandchild].some(alive), 5000)
  }, 120_000)

  test("T3's stop during a running tool that ignores TERM, with slow extension cleanup: TERM (twice) then the one-second KILL leaves no survivor; a later launch recovers the stale root", async () => {
    const f = realFixture()
    fs.writeFileSync(path.join(f.markers, "slow-shutdown"), "1")
    const tree = path.join(f.markers, "tree")
    script(f, [{ tools: [{ name: "bash", args: { command: `trap '' TERM; sleep 300 & echo "$$ $!" > ${tree}; wait` } }] }, { text: "done" }])
    const client = start(f, REAL(f), t3Env(f, { T3_PI_RUNTIME_MODE: "full-access" }))
    await client.send({ type: "prompt", message: "go" })
    await waitFor("the tool tree", () => fs.existsSync(tree) && fs.readFileSync(tree, "utf8").includes(" "))
    const [shell, sleeper] = fs.readFileSync(tree, "utf8").trim().split(" ").map(Number) as [number, number]
    const [[server, grandchild]] = marks(f, "mcp-") as [[number, number]]
    strays.push(shell, sleeper, server, grandchild)
    const hostPid = JSON.parse(fs.readFileSync(path.join(f.invocations, fs.readdirSync(f.invocations)[0]!, "host.json"), "utf8")).pid as number
    for (const pid of [shell, sleeper, server, grandchild, hostPid]) expect(pgid(pid)).toBe(client.pid)
    process.kill(-client.pid, "SIGTERM")
    await delay(100)
    process.kill(-client.pid, "SIGTERM")
    await delay(900)
    expect(alive(shell) && alive(sleeper)).toBe(true) // ignored TERM; hprof forwarded nothing
    process.kill(-client.pid, "SIGKILL")
    const exit = await client.exited
    expect(exit.signal).toBe("SIGKILL")
    await waitFor("no survivor", () => ![shell, sleeper, server, grandchild, hostPid].some(alive), 5000)
    // The KILL cut cleanup: the stale root stays until a later launch proves its owners dead.
    expect(fs.readdirSync(f.invocations).length).toBe(1)
    fs.rmSync(path.join(f.markers, "slow-shutdown"))
    const probe = start(f, ["--mode", "rpc", "--no-session", "--offline"], t3Env(f))
    await probe.send({ type: "get_state" })
    expect(fs.readdirSync(f.invocations).length).toBe(1)
    expect((await probe.close()).code).toBe(0)
    expect(fs.readdirSync(f.invocations)).toEqual([])
  }, 120_000)

  test("abort and timeout kill only the tool's own tree (host, MCP server and caller group live on); EOF then closes the MCP server and its child", async () => {
    const f = realFixture()
    const aborted = path.join(f.markers, "aborted")
    const timed = path.join(f.markers, "timed")
    script(f, [
      { tools: [{ name: "bash", args: { command: `sleep 300 & echo "$$ $!" > ${aborted}; wait` } }] },
      { tools: [{ name: "bash", args: { command: `sleep 300 & echo "$$ $!" > ${timed}; wait`, timeout: 1 } }] },
      { text: "done" }
    ])
    const client = start(f, REAL(f), t3Env(f), () => true)
    await client.send({ type: "prompt", message: "first" })
    await waitFor("the aborted tree", () => fs.existsSync(aborted) && fs.readFileSync(aborted, "utf8").includes(" "))
    const first = fs.readFileSync(aborted, "utf8").trim().split(" ").map(Number)
    const [[server, grandchild]] = marks(f, "mcp-") as [[number, number]]
    strays.push(...first, server, grandchild)
    await client.send({ type: "abort" })
    await client.settled(1)
    await waitFor("the aborted tree gone", () => !first.some(alive), 5000)
    expect(alive(server) && alive(grandchild)).toBe(true)
    expect((await client.send({ type: "get_state" })).success).toBe(true)

    await client.send({ type: "prompt", message: "second" })
    await client.settled(2)
    const second = fs.readFileSync(timed, "utf8").trim().split(" ").map(Number)
    strays.push(...second)
    const timeout = [...client.results().values()].at(-1)!
    expect(timeout.isError).toBe(true)
    expect(timeout.text).toContain("timed out")
    await waitFor("the timed-out tree gone", () => !second.some(alive), 5000)
    expect(alive(server) && alive(client.pid)).toBe(true)
    // Stock RPC bash (a trusted controller command, which pinned T3 never sends) also stays in the group.
    const rpcBash = await client.send({ type: "bash", command: "ps -o pgid= -p $$" })
    expect(Number(String(rpcBash.data.output).trim())).toBe(client.pid)

    const exit = await client.close()
    expect([exit.code, exit.signal]).toEqual([0, null])
    await waitFor("MCP server and child closed", () => !alive(server) && !alive(grandchild), 5000)
    expect(fs.readdirSync(f.invocations)).toEqual([])
  }, 120_000)

  test("normal EOF leaves no owned background survivor: model-tool and stock RPC background jobs (alive while the session runs) and an orphaned MCP descendant are stopped at final shutdown", async () => {
    const f = realFixture({ mcp: { fakestdio: { command: NODE, args: [path.join(FIXTURES, "t3", "mcp-stdio-server.mjs"), "--orphan"], env: { MARK_DIR: "${T3RS_MARKERS}" }, exposure: "direct" } } })
    script(f, [{ tools: [{ name: "bash", args: { command: "sleep 300 & echo HPROF_BG_PID=$!" } }] }, { text: "done" }])
    const client = start(f, REAL(f), t3Env(f, { T3_PI_RUNTIME_MODE: "full-access" }))
    expect((await client.send({ type: "prompt", message: "go" })).success, client.stderr()).toBe(true)
    await client.settled()
    const bgPid = (text: string) => Number(/HPROF_BG_PID=(\d+)/.exec(text)?.[1])
    const modelJob = bgPid(client.results().get("call-0")!.text)
    const rpcJob = bgPid(String((await client.send({ type: "bash", command: "sleep 300 & echo HPROF_BG_PID=$!" })).data.output))
    await waitFor("the orphaned MCP descendant", () => marks(f, "orphan-").length === 1)
    const [[orphan]] = marks(f, "orphan-") as [[number]]
    const jobs = [modelJob, rpcJob, orphan]
    expect(jobs.every((pid) => Number.isSafeInteger(pid) && pid > 1)).toBe(true)
    strays.push(...jobs)
    // Creation identity of each synthetic job: a later "alive" check must be the same incarnation.
    const born = new Map(jobs.map((pid) => [pid, started(pid)]))
    await delay(300)
    // Useful background work survives its (completed) shell while the session runs, in the caller's group.
    for (const pid of jobs) expect([started(pid), pgid(pid)]).toEqual([born.get(pid)!, client.pid])
    expect(ppid(orphan)).toBe(1)

    const exit = await client.close()
    expect([exit.code, exit.signal]).toEqual([0, null])
    await waitFor("no owned background survivor", () => jobs.every((pid) => started(pid) !== born.get(pid)), 5000)
    expect(fs.readdirSync(f.invocations)).toEqual([])
  }, 120_000)

  test("missing, invalid or unprovenanced T3 inputs and unhostable profile MCP refuse before any tool, file or session", async () => {
    const refused = (f: Real, env: Record<string, string>, code: string, argv = REAL(f)) => {
      const r = spawnSync(process.execPath, [main, "t3-pi", "ui-expert", "pi", "--", ...argv], { cwd: f.work, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
      expect([r.status, r.stdout]).toEqual([1, ""])
      expect(r.stderr).toContain(code)
      expect(r.stderr).not.toContain(TOKEN)
      expect(fs.existsSync(f.invocations) ? fs.readdirSync(f.invocations) : []).toEqual([])
      expect(fs.readdirSync(f.markers).filter((n) => n.startsWith("mcp-") || n === "module-start")).toEqual([])
    }
    const f = realFixture()
    refused(f, t3Env(f, { T3_PI_RUNTIME_MODE: "yolo" }), "T3_SUPERVISION_MODE_INVALID")
    refused(f, t3Env(f, { T3_PI_MCP_EXTENSION_PATH: path.join(f.home, ".t3", "caches", "other.ts") }), "T3_SUPERVISION_HOOK_PATH_MISMATCH")
    refused(f, t3Env(f, { T3_MCP_URL: "http://127.0.0.1:9/mcp" }), "T3_SUPERVISION_MCP_INVALID")
    // T3 started with another data directory (e.g. --base-dir) that hprof was not told about: no basename trust.
    refused(f, t3Env(f, { T3CODE_HOME: path.join(f.root, "elsewhere") }), "T3_SUPERVISION_HOOK_PROVENANCE")
    fs.appendFileSync(f.hook, "\n// edited\n")
    refused(f, t3Env(f, { T3_MCP_URL: "http://127.0.0.1:9/mcp", T3_MCP_BEARER_TOKEN: TOKEN }), "T3_SUPERVISION_HOOK_UNKNOWN")

    const reserved = realFixture({ mcp: { t3_code: { command: NODE, args: [path.join(FIXTURES, "t3", "mcp-stdio-server.mjs")], env: { MARK_DIR: "${T3RS_MARKERS}" } } } })
    refused(reserved, t3Env(reserved), "T3_SUPERVISION_MCP_RESERVED")
    const command = realFixture({ mcp: { cmdvalue: { command: NODE, args: [path.join(FIXTURES, "t3", "mcp-stdio-server.mjs")], env: { MARK_DIR: "!echo /tmp" }, allowCommandValues: true } } })
    refused(command, t3Env(command), "!command value")
  }, 120_000)

  test("bounded --tools selection, supervision kept across reload, owned fresh/resumed threads, and probes without any T3 value", async () => {
    const f = realFixture()
    script(f, [
      { tools: [{ name: "bash", args: { command: "echo should-not-run" } }, { name: "read", args: { path: "a.txt" } }] },
      { text: "done" },
      { tools: [{ name: "bash", args: { command: "echo after-reload" } }] },
      { text: "done" }
    ])
    // --tools read: the model's bash is not offered; read still runs unasked.
    const narrow = start(f, [...REAL(f), "--tools", "read"], t3Env(f), () => true)
    await narrow.send({ type: "prompt", message: "go" })
    await narrow.settled()
    const narrowResults = narrow.results()
    expect(narrowResults.get("call-0")!.isError).toBe(true)
    expect(narrowResults.get("call-0")!.text).not.toContain("should-not-run")
    expect(narrowResults.get("call-1")!.isError).toBe(false)
    expect(narrow.confirms).toEqual([])
    expect((await narrow.close()).code).toBe(0)

    // Default tools; after /reload the hook still gates bash. Two threads coexist, then one resumes.
    const a = start(f, REAL(f), t3Env(f), () => false)
    const b = start(f, REAL(f), t3Env(f, { T3CODE_THREAD_ID: "thread-real-2" }))
    const fileA = (await a.send({ type: "get_state" })).data.sessionFile as string
    const fileB = (await b.send({ type: "get_state" })).data.sessionFile as string
    expect(fileA).not.toBe(fileB)
    await a.send({ type: "prompt", message: "/fixture-persist thread a" })
    await waitFor("thread a on disk", () => fs.existsSync(fileA))
    await a.send({ type: "prompt", message: "/fixture-reload" })
    await a.send({ type: "prompt", message: "go" })
    await a.settled()
    expect(a.confirms.map((c) => c.title)).toEqual(["Allow bash?"])
    expect([...a.results().values()][0]!.text).toContain("declined in T3 Code")
    expect([(await a.close()).code, (await b.close()).code]).toEqual([0, 0])
    const resumed = start(f, ["--mode", "rpc", "--session", fileA, "--extension", f.hook], t3Env(f))
    expect((await resumed.send({ type: "get_state" })).data.sessionFile).toBe(fileA)
    expect((await resumed.close()).code).toBe(0)

    // Probes never see T3 values, stale or current.
    for (const argv of [["--mode", "rpc", "--no-session", "--offline"], ["--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-tools"]]) {
      const probe = start(f, argv, t3Env(f, { T3_MCP_URL: "http://127.0.0.1:9/mcp", T3_MCP_BEARER_TOKEN: TOKEN }))
      await probe.send({ type: "get_state" })
      expect((await probe.close()).code).toBe(0)
    }
    const starts = fs.readFileSync(path.join(f.markers, "module-start"), "utf8").trim().split("\n").map((l) => JSON.parse(l))
    const t3Names = (names: ReadonlyArray<string>) => names.filter((n) => /^T3(CODE)?_/.test(n))
    // Real sessions: only validated names. The inventory probe (module loaded): none at all.
    expect(starts.filter((s) => s.tools.length > 0).every((s) => t3Names(s.t3).every((n: string) => ["T3CODE_THREAD_ID", "T3_PI_MCP_EXTENSION_PATH", "T3_PI_RUNTIME_MODE"].includes(n)))).toBe(true)
    expect(t3Names(starts.at(-1)!.t3)).toEqual([])
    expect(starts.at(-1)!.canary).toBeNull()
    expect(filesContaining(f.root, TOKEN)).toEqual([])
  }, 150_000)
})
