// End-to-end through the public CLI (`hprof run` / `hprof remove`) with REAL OMP 19.4.1 on a
// synthetic ordinary context (disposable HOME with ~/.omp, fake provider on a closed port, fake
// env-named key). Observes the startup RPC `available_commands_update` only; no prompt is sent,
// so no model request. OMP is not installed globally on this machine: set HPROF_OMP_BIN to an
// `omp` from a disposable install of @oh-my-pi/pi-coding-agent@19.4.1 (see omp.md).
import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ompSessionDirectory } from "../../../src/launch/lifetime.ts"

const main = path.resolve(import.meta.dir, "../../../src/main.ts")
const OMP = process.env.HPROF_OMP_BIN ?? "/tmp/hprof-omp/npm/node_modules/.bin/omp"
const available = fs.existsSync(OMP)
if (!available) console.warn(`omp-native: skipped — no OMP 19.4.1 binary at ${OMP} (set HPROF_OMP_BIN)`)

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const skill = (name: string, marker: string, extra = "") => `---\nname: ${name}\ndescription: ${marker} skill ${name}\n${extra}---\n# ${name}\n`

const world = (opts: { mcp?: boolean } = {}) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-omp-e2e-")))
  roots.push(root)
  const home = path.join(root, "home")
  write(path.join(home, ".omp/agent/models.yml"), "providers:\n  fakeprov:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    apiKey: HPROF_FAKE_KEY\n    models:\n      - id: fake-model\n        name: Fake\n")
  write(path.join(home, ".omp/agent/skills/alpha/SKILL.md"), skill("alpha", "NATIVE_ALPHA"))
  write(path.join(home, ".omp/agent/skills/beta/SKILL.md"), skill("beta", "NATIVE_BETA"))
  write(path.join(home, ".omp/agent/commands/skill:fake.md"), "---\ndescription: not a skill\n---\nfake\n")
  write(path.join(root, "proj/.git/HEAD"), "ref: refs/heads/main\n")
  write(path.join(root, "canonical/alpha/SKILL.md"), skill("alpha", "CANONICAL_ALPHA"))
  write(path.join(root, "canonical/private-one/SKILL.md"), skill("private-one", "CANONICAL_PRIVATE"))
  write(path.join(root, "canonical/ungranted/SKILL.md"), skill("ungranted", "CANONICAL_UNGRANTED"))
  const file = path.join(root, "profiles.json")
  write(file, JSON.stringify({
    version: 2,
    stateRoot: path.join(root, "state"),
    sources: { authored: { root: path.join(root, "canonical"), origin: "authored", owner: "user" } },
    bindings: {},
    base: ["alpha", "private-one"],
    profiles: { dev: { purpose: "OMP e2e", cwd: path.join(root, "proj"), add: [], exclude: [] } },
    targets: { omp: { executable: OMP, env: ["HPROF_FAKE_KEY"] } },
    ...(opts.mcp ? { mcp: { servers: { docs: { command: "node", args: ["/opt/docs.mjs"] } }, base: ["docs"] } } : {})
  }, null, 2))
  const env = { PATH: process.env.PATH!, HOME: home, TMPDIR: os.tmpdir(), HPROF_FAKE_KEY: "fake-key-not-real" }
  return { root, home, file, env }
}

/** `hprof run ... omp degraded -- <args>`: read stdout until the startup update, then close stdin. */
const run = async (w: ReturnType<typeof world>, native: ReadonlyArray<string>) => {
  const child = Bun.spawn([process.execPath, main, "run", w.file, "dev", "omp", "degraded", "--", ...native], { cwd: w.root, env: w.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  let out = ""
  let update: any = null
  const decoder = new TextDecoder()
  const reader = (async () => {
    for await (const chunk of child.stdout) {
      out += decoder.decode(chunk, { stream: true })
      for (const line of out.split("\n")) {
        try {
          const record = JSON.parse(line)
          if (record.type === "available_commands_update" && update === null) {
            update = record
            child.stdin.end()
          }
        } catch {}
      }
    }
  })()
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000)
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text(), reader])
  clearTimeout(timer)
  if (update === null) child.stdin.end()
  const commands: Array<{ name: string; source: string; description?: string }> = update?.commands ?? []
  return {
    status,
    stderr,
    sawUpdate: update !== null,
    skills: commands.filter((c) => c.source === "skill").map((c) => c.name).sort(),
    descriptions: Object.fromEntries(commands.filter((c) => c.source === "skill").map((c) => [c.name, c.description ?? ""])),
    nonSkillPrefixed: commands.filter((c) => c.source !== "skill" && c.name.startsWith("skill:")).map((c) => c.name)
  }
}

test("apply and run share an OMP generation and deliver only the validated literal prompt", () => {
  const w = world()
  const manifest = JSON.parse(fs.readFileSync(w.file, "utf8"))
  const shim = path.join(w.root, "omp-fixture.mjs")
  const prompt = "@fixture.md"
  write(path.join(w.root, "proj", prompt), "fixture content that must not be loaded")
  write(shim, `
    import { existsSync } from "node:fs"
    const args = process.argv.slice(2)
    if (args.includes("--version")) console.log("19.6.1")
    else console.log(JSON.stringify({ route: args[0], forwarded: args.at(-1), literal: args[args.indexOf("--append-system-prompt") + 1], overlay: existsSync(args[args.indexOf("--config") + 1]) }))
  `)
  manifest.base = []
  manifest.profiles.dev.prompt = { text: prompt }
  manifest.targets.omp = { executable: process.execPath, prefixArgs: [shim], env: [] }
  write(w.file, JSON.stringify(manifest))
  const cli = (command: string) => Bun.spawnSync([process.execPath, main, command, w.file, "dev", "omp", "degraded", ...(command === "run" ? ["--", "spot"] : [])], { cwd: w.root, env: w.env, stdout: "pipe", stderr: "pipe" })
  const applied = cli("apply")
  expect(applied.exitCode).toBe(0)
  const launched = cli("run")
  expect(launched.exitCode).toBe(0)
  expect(JSON.parse(launched.stdout.toString())).toEqual({ route: "launch", forwarded: "spot", literal: `${prompt}\n`, overlay: true })
  expect(launched.stderr.toString()).toContain("replaces project and user APPEND_SYSTEM.md")
  write(shim, 'console.log("omp/19.6.1-rc.1")')
  const prerelease = cli("run")
  expect(prerelease.exitCode).not.toBe(0)
  expect(prerelease.stderr.toString()).toContain("OMP_PROMPT_UNQUALIFIED")
  expect(prerelease.stderr.toString()).toContain("19.6.1-rc.1")
  write(shim, 'console.log("wrapper 19.6.1\\nomp/20.0.0")')
  const ambiguous = cli("run")
  expect(ambiguous.exitCode).not.toBe(0)
  expect(ambiguous.stderr.toString()).toContain("OMP_PROMPT_UNQUALIFIED")
  expect(ambiguous.stderr.toString()).toContain("selected version: unknown")
})

describe.skipIf(!available)("hprof run: OMP 19.4.1 ordinary context with the native positive filter", () => {
  test("exactly the granted canonical skills; ungranted additions never appear; remove leaves ~/.omp alone", async () => {
    const w = world()
    const r = await run(w, ["--mode", "rpc", "--no-session", "--no-ui", "--offline"])
    expect(r.sawUpdate).toBe(true)
    expect(r.skills).toEqual(["skill:alpha", "skill:private-one"])
    expect(r.descriptions["skill:alpha"]).toContain("CANONICAL_ALPHA") // the canonical copy won the bare name
    expect(r.nonSkillPrefixed).toEqual(["skill:fake"]) // a skill:-prefixed command that is not a skill
    const generations = path.join(w.root, "state/profiles/dev/omp/generations")
    const [generation] = fs.readdirSync(generations)
    expect(fs.readFileSync(path.join(generations, generation!, "hprof-omp.yml"), "utf-8")).toContain(JSON.stringify(path.join(generations, generation!, "skills")))
    // Ordinary context: no profile created, no shell alias, no hprof file in ~/.omp.
    expect(fs.existsSync(path.join(w.home, ".omp/profiles"))).toBe(false)
    expect(fs.existsSync(path.join(w.home, ".zshrc"))).toBe(false)

    write(path.join(w.root, "canonical/newskill/SKILL.md"), skill("newskill", "CANONICAL_NEW"))
    const again = await run(w, ["--mode", "rpc", "--no-session", "--no-ui", "--offline"])
    expect(again.skills).toEqual(["skill:alpha", "skill:private-one"])

    const before = (fs.readdirSync(path.join(w.home, ".omp/agent"), { recursive: true }) as Array<string>).filter((f) => f.startsWith("skills")).sort()
    const removed = Bun.spawnSync([process.execPath, main, "remove", w.file, "dev", "omp"], { cwd: w.root, env: w.env, stdout: "pipe", stderr: "pipe" })
    expect(removed.exitCode).toBe(0)
    expect(fs.readdirSync(generations)).toEqual([])
    expect((fs.readdirSync(path.join(w.home, ".omp/agent"), { recursive: true }) as Array<string>).filter((f) => f.startsWith("skills")).sort()).toEqual(before)
  }, 180_000)

  test("a grant OMP would not load (ignoredSkills in the ordinary settings) refuses before launch", async () => {
    const w = world()
    write(path.join(w.home, ".omp/agent/config.yml"), "skills:\n  ignoredSkills:\n    - private-one\n")
    const r = await run(w, ["--mode", "rpc", "--no-session", "--no-ui", "--offline"])
    expect(r.status).not.toBe(0)
    expect(r.sawUpdate).toBe(false)
    expect(r.stderr).toContain("OMP_GRANT_UNAVAILABLE")
    expect(r.stderr).toContain("private-one")
    expect(fs.existsSync(path.join(w.root, "state/profiles/dev/omp/generations"))).toBe(false)
  }, 120_000)

  test("curated overrides and requested MCP fail explicitly", async () => {
    const w = world()
    const flag = await run(w, ["--skills=beta"])
    expect(flag.status).not.toBe(0)
    expect(flag.stderr).toContain("LAUNCH_FLAG_REFUSED")
    const m = world({ mcp: true })
    const mcp = await run(m, ["--mode", "rpc"])
    expect(mcp.status).not.toBe(0)
    expect(mcp.stderr).toContain("OMP_MCP_UNSUPPORTED")
  }, 120_000)
})

describe("hprof run: scoped OMP session IDs", () => {
  const sessionId = "12345678-1234-4234-abcd-123456789abc"
  const setup = (version: string) => {
    const w = world()
    const manifest = JSON.parse(fs.readFileSync(w.file, "utf8"))
    const shim = path.join(w.root, "omp-session-fixture.mjs")
    write(shim, `
      import { existsSync, writeFileSync } from "node:fs"
      import { join } from "node:path"
      const args = process.argv.slice(2)
      if (args.includes("--version")) console.log(${JSON.stringify(version)})
      else {
        const separator = args.indexOf("--")
        const options = separator < 0 ? args : args.slice(0, separator)
        const take = (flag) => options.includes(flag) ? options[options.indexOf(flag) + 1] : null
        const scope = take("--session-dir")
        const id = take("--session-id")
        const record = scope && id ? join(scope, id + ".json") : null
        const resumed = record !== null && existsSync(record)
        const ephemeral = options.includes("--no-session")
        const outsideScope = id !== null && ["ordinary", "live"].some(
          (kind) => existsSync(join(process.env.HOME, kind + "-" + id))
        )
        if (ephemeral && resumed || !resumed && outsideScope) {
          console.error("Session id is already in use")
          process.exit(1)
        }
        if (record !== null && !resumed && !ephemeral) writeFileSync(record, process.cwd())
        console.log(JSON.stringify({ route: args[0], forwarded: args.at(-1), cwd: process.cwd(), explicitCwd: take("--cwd"), scope, id, resumed }))
      }
    `)
    manifest.base = []
    manifest.targets.omp = { executable: process.execPath, prefixArgs: [shim], env: [] }
    write(w.file, JSON.stringify(manifest))
    const runCli = (...native: string[]) => Bun.spawnSync(
      [process.execPath, main, "run", w.file, "dev", "omp", "degraded", "--", ...native],
      { cwd: w.root, env: w.env, stdout: "pipe", stderr: "pipe" }
    )
    const runJson = (...native: string[]) => {
      const result = runCli(...native)
      expect(result.exitCode).toBe(0)
      return JSON.parse(result.stdout.toString())
    }
    return { ...w, manifest, runCli, runJson }
  }

  test("case-sensitive Windows projects get distinct session directories", () => {
    const privateRoot = "C:\\hprof\\native"
    expect(ompSessionDirectory(privateRoot, "C:\\Projects\\Alpha")).not.toBe(
      ompSessionDirectory(privateRoot, "C:\\Projects\\alpha")
    )
  })

  test("an unused ID can run ephemerally, and an existing ID is refused", () => {
    const w = setup("19.4.2")
    const freshSession = w.runJson("--session-id", sessionId, "--no-session")
    expect(freshSession).toMatchObject({ id: sessionId, resumed: false })
    expect(fs.existsSync(path.join(freshSession.scope, `${sessionId}.json`))).toBe(false)
    expect(w.runJson("--session-id", sessionId)).toMatchObject({ resumed: false })
    const existing = w.runCli("--session-id", sessionId, "--no-session")
    expect(existing.exitCode).not.toBe(0)
    expect(existing.stderr.toString()).toContain("already in use")
  })

  test("ordinary and live native ID collisions fail without opening an out-of-scope session", () => {
    for (const kind of ["ordinary", "live"]) {
      const w = setup("19.4.2")
      fs.writeFileSync(path.join(w.home, `${kind}-${sessionId}`), "")
      const collision = w.runCli("--session-id", sessionId)
      expect(collision.exitCode).toBe(1)
      expect(collision.stderr.toString()).toContain("already in use")
      expect(collision.stdout.toString()).toBe("")
    }
  })

  test("same-directory sessions reopen after remove, and a different directory starts fresh", () => {
    const w = setup("19.4.2")
    const first = w.runJson("--session-id", sessionId, "spot")
    expect(first).toMatchObject({ route: "launch", forwarded: "spot", cwd: w.manifest.profiles.dev.cwd, explicitCwd: w.manifest.profiles.dev.cwd, id: sessionId, resumed: false })
    expect(first.scope).toContain(path.join("native", "omp-sessions"))
    const removed = Bun.spawnSync([process.execPath, main, "remove", w.file, "dev", "omp"], { cwd: w.root, env: w.env, stdout: "pipe", stderr: "pipe" })
    expect(removed.exitCode).toBe(0)
    expect(w.runJson("--session-id", sessionId)).toMatchObject({ scope: first.scope, resumed: true })
    const other = path.join(w.root, "another-project")
    fs.mkdirSync(other)
    w.manifest.profiles.dev.cwd = other
    write(w.file, JSON.stringify(w.manifest))
    const next = w.runJson("--session-id", sessionId)
    expect(next).toMatchObject({ cwd: other, explicitCwd: other, id: sessionId, resumed: false })
    expect(next.scope).not.toBe(first.scope)
  })

  test("older, prerelease and unknown OMP refuse named sessions before applying a view", () => {
    for (const version of ["19.4.1", "19.4.2-rc.1", "unknown"]) {
      const w = setup(version)
      const attempted = w.runCli("--session-id", sessionId)
      expect(attempted.exitCode).not.toBe(0)
      expect(attempted.stderr.toString()).toContain("--session-id requires OMP 19.4.2 or later")
      expect(fs.existsSync(path.join(w.root, "state"))).toBe(false)
      expect(w.runJson("--", "--session-id", sessionId)).toMatchObject({ id: null, scope: null })
    }
  })

  test("ACP mode refuses a named session before applying a view", () => {
    const w = setup("19.4.2")
    const attempted = w.runCli("--session-id", sessionId, "--mode", "rpc", "--mode", "acp")
    expect(attempted.exitCode).not.toBe(0)
    expect(attempted.stderr.toString()).toContain("ACP mode does not open named sessions")
    expect(fs.existsSync(path.join(w.root, "state"))).toBe(false)

    expect(w.runJson("--mode", "acp", "--mode", "rpc", "--session-id", sessionId)).toMatchObject({ id: sessionId, resumed: false })
    expect(w.runJson("--session-id", sessionId, "--", "--mode", "acp")).toMatchObject({ id: sessionId, resumed: true })
  })

  test("an invalid mode after ACP cannot reach view creation", () => {
    const w = setup("19.4.2")
    const attempted = w.runCli("--mode", "acp", "--mode", "invalid", "--session-id", sessionId)
    expect(attempted.exitCode).not.toBe(0)
    expect(attempted.stderr.toString()).toContain("named sessions require a recognized mode")
    expect(fs.existsSync(path.join(w.root, "state"))).toBe(false)
  })

  test("unsafe named-session storage leaves the current view in place", () => {
    const w = setup("19.4.2")
    w.runJson()
    const view = path.join(w.root, "state", "profiles", "dev", "omp")
    const receipt = path.join(view, "receipt.json")
    const before = fs.readFileSync(receipt, "utf8")
    const generations = fs.readdirSync(path.join(view, "generations"))
    fs.writeFileSync(path.join(view, "native", "omp-sessions"), "existing user file")
    const other = path.join(w.root, "another-project")
    fs.mkdirSync(other)
    w.manifest.profiles.dev.cwd = other
    write(w.file, JSON.stringify(w.manifest))

    const failed = w.runCli("--session-id", sessionId)
    expect(failed.exitCode).not.toBe(0)
    expect(failed.stderr.toString()).toContain("VIEW_UNSAFE_PATH")
    expect(failed.stdout.toString()).toBe("")
    expect(fs.readFileSync(receipt, "utf8")).toBe(before)
    expect(fs.readdirSync(path.join(view, "generations"))).toEqual(generations)
  })

  test("ambiguous and malformed session selectors are rejected without creating a view", () => {
    const w = setup("19.6.1")
    for (const args of [
      ["--session-id", "invalid"],
      ["--session-id", sessionId, "--session-id", sessionId],
      ["--session-id", sessionId, "--session-dir", w.root],
      ["--session-id", sessionId, "--cwd", w.root]
    ]) expect(w.runCli(...args).exitCode).not.toBe(0)
    expect(fs.existsSync(path.join(w.root, "state"))).toBe(false)
  })
})
