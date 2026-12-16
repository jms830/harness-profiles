// Public CLI seam: `bun src/main.ts ...` as a child process, plus an in-process
// proof that help/version perform no filesystem I/O.
import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { Console, Effect, Exit, FileSystem, Layer } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { runCli } from "../../../src/cli/app.ts"
import { fixture } from "../domain/fixture.ts"
import { v01 } from "../../fixtures/legacy/v01.ts"
import pkg from "../../../package.json" with { type: "json" }

const repo = path.resolve(import.meta.dir, "../../..")
const main = path.join(repo, "src/main.ts")
// The CLI reference is a bundled test-only fixture; no Git history is required.
const baseline = v01()
const NODE = Bun.which("node")
const legacySkip = NODE ? undefined : "node is not on PATH (the reference CLI runs on Node)"
if (legacySkip) console.warn(`[plan] v0.1 parity skipped: ${legacySkip}`)

const hprof = (args: ReadonlyArray<string>, options: { cwd?: string } = {}) => {
  const r = Bun.spawnSync([process.execPath, main, ...args], { cwd: options.cwd ?? os.tmpdir(), stdout: "pipe", stderr: "pipe" })
  return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}
const legacyPlan = (args: ReadonlyArray<string>) => {
  const r = Bun.spawnSync([NODE!, (baseline as { bin: string }).bin, "plan", ...args], { stdout: "pipe", stderr: "pipe" })
  return JSON.parse(r.stdout.toString())
}

describe("help and version", () => {
  test("perform no filesystem access (in-process, every FileSystem method recorded)", async () => {
    const touched: Array<string> = []
    const recording = new Proxy(FileSystem.makeNoop({}), {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver)
        if (typeof key === "string" && typeof value === "function") touched.push(key)
        return value
      }
    })
    const written: Array<"log" | "error"> = []
    const console = new Proxy({} as Console.Console, {
      get: (_, method) => () => { if (method === "log" || method === "error") written.push(method) }
    })
    const layer = Layer.merge(BunServices.layer, Layer.succeed(FileSystem.FileSystem, recording))
    const run = (argv: ReadonlyArray<string>) =>
      Effect.runPromiseExit(runCli(argv).pipe(Effect.provideService(Console.Console, console), Effect.provide(layer)))
    for (const argv of [["--help"], ["-h"], ["--version"], ["-v"], ["plan", "--help"], ["plan", "/poison/manifest.json", "dev", "--help"]]) {
      expect(Exit.isSuccess(await run(argv))).toBe(true)
    }
    expect(touched).toEqual([])
    expect(written).toEqual(["log", "log", "log", "log", "log", "log"])
    // Control: the same recorder does observe a real command's manifest read.
    expect(Exit.isFailure(await run(["plan", "/poison/manifest.json", "dev"]))).toBe(true)
    expect(touched.length).toBeGreaterThan(0)
  })

  test("succeed from an unreadable cwd with a poisoned manifest argument", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hprof-cwd-"))
    const locked = path.join(dir, "locked")
    fs.mkdirSync(locked); fs.writeFileSync(path.join(dir, "manifest.json"), "{ not json")
    fs.chmodSync(path.join(dir, "manifest.json"), 0o000)
    try {
      const help = hprof(["plan", path.join(dir, "manifest.json"), "dev", "--help"], { cwd: locked })
      fs.chmodSync(locked, 0o100) // enterable but unreadable
      const version = hprof(["--version"], { cwd: locked })
      const root = hprof(["--help"], { cwd: locked })
      expect([help.status, version.status, root.status]).toEqual([0, 0, 0])
      expect(version.stdout).toBe(`hprof v${pkg.version}\n`)
      expect(root.stdout).toMatch(/hprof <subcommand>/)
      expect(help.stdout).toMatch(/hprof plan \[flags\] <manifest> <profile>/)
      expect(help.stdout).toMatch(/pi\|claude\|codex\|antigravity\|hermes\|omp/)
      expect(help.stderr + version.stderr + root.stderr).toBe("")
    } finally {
      fs.chmodSync(locked, 0o700); fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("version matches package.json", async () => {
    const pkg = await Bun.file(path.join(repo, "package.json")).json()
    expect(hprof(["--version"]).stdout.trim()).toBe(`hprof v${pkg.version}`)
  })
})

describe("plan command", () => {
  test.skipIf(legacySkip !== undefined)("--json prints the complete plan; fields match v0.1 plan output", () => {
    const f = fixture(); process.env.HPROF_TEST_SECRET = "DO-NOT-RECORD"
    try {
      f.data.targets.pi.env = ["HPROF_TEST_SECRET"]; f.save()
      const r = hprof(["plan", f.file, "dev", "--json"])
      expect(r.status).toBe(0); expect(r.stderr).toBe("")
      const plan = JSON.parse(r.stdout)
      const { id, nativeContext, ...rest } = plan
      const { id: legacyId, ...legacyRest } = legacyPlan([f.file, "dev"])
      expect(rest).toEqual(legacyRest)
      expect(nativeContext.status).toBe("not-yet-resolved")
      expect(id).toMatch(/^[0-9a-f]{64}$/)
      expect(r.stdout).not.toContain("DO-NOT-RECORD")
      expect(JSON.parse(hprof(["plan", "--json", f.file, "dev", "pi", "strict"]).stdout).id).toBe(id)
      expect(fs.existsSync(f.data.stateRoot)).toBe(false)
    } finally {
      delete process.env.HPROF_TEST_SECRET
    }
  })

  test("human summary is the default and relative manifest paths resolve against cwd", () => {
    const f = fixture()
    const r = hprof(["plan", "profiles.json", "dev"], { cwd: f.root })
    expect(r.status).toBe(0); expect(r.stderr).toBe("")
    expect(r.stdout).toMatch(/^profile dev · agent pi · mode strict \(selection strict, launch supported\)\n/)
    expect(r.stdout).toContain(`skills (2):\n  alpha  authored  ${path.join(f.root, "authored", "alpha")}\n  gamma  managed   ${path.join(f.root, "managed", "gamma")}\n`)
    expect(r.stdout).toMatch(/native context: not-yet-resolved \(auth unknown, model unknown; credential content not opened\)/)
    expect(() => JSON.parse(r.stdout)).toThrow()
  })

  test("adapters: strict unsupported, deliberate degraded, describe-only", () => {
    const f = fixture()
    for (const agent of ["claude", "codex", "antigravity", "hermes", "omp"]) f.data.targets[agent] = { executable: agent, env: [] }
    f.save()
    for (const agent of ["claude", "codex"]) {
      const strict = hprof(["plan", f.file, "dev", agent])
      expect(strict.status).toBe(1); expect(strict.stdout).toBe("")
      expect(strict.stderr).toBe(`hprof: error[PLAN_STRICT_UNSUPPORTED]: ${agent}: strict selection unsupported; explicitly request degraded or describe\n`)
      expect(JSON.parse(hprof(["plan", f.file, "dev", agent, "degraded", "--json"]).stdout).capability.selection).toBe("degraded")
    }
    for (const agent of ["antigravity", "hermes", "omp"]) {
      expect(hprof(["plan", f.file, "dev", agent, "degraded"]).stderr).toMatch(/launch unsupported/)
      expect(JSON.parse(hprof(["plan", f.file, "dev", agent, "describe", "--json"]).stdout).capability.launch).toBe(false)
    }
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("domain errors: deterministic stderr, exit 1, explicit JSON form, empty stdout", () => {
    const f = fixture(); f.skill("manual/alpha")
    const a = hprof(["plan", f.file, "dev"]); const b = hprof(["plan", f.file, "dev"])
    expect(a).toEqual(b)
    expect(a).toEqual({ status: 1, stdout: "", stderr: "hprof: error[SKILL_AMBIGUOUS]: ambiguous skill: alpha; add explicit binding\n" })
    const json = hprof(["plan", f.file, "dev", "--json"])
    expect(json.status).toBe(1); expect(json.stdout).toBe("")
    expect(JSON.parse(json.stderr)).toEqual({ error: { tag: "SelectionError", code: "SKILL_AMBIGUOUS", message: "ambiguous skill: alpha; add explicit binding" } })
    const forced = Bun.spawnSync([process.execPath, main, "plan", f.file, "dev", "--json"], {
      cwd: os.tmpdir(), env: { ...process.env, FORCE_COLOR: "1" }, stdout: "pipe", stderr: "pipe"
    })
    expect(forced.exitCode).toBe(1)
    expect(forced.stderr.toString()).not.toContain("\u001b")
    expect(JSON.parse(forced.stderr.toString())).toEqual({ error: { tag: "SelectionError", code: "SKILL_AMBIGUOUS", message: "ambiguous skill: alpha; add explicit binding" } })
  })

  test("parse and domain errors never echo secret values", () => {
    const f = fixture(); const secret = "SECRET-DO-NOT-LOG"
    const usage = [
      ["plan", f.file, "dev", `--api-key=${secret}`],
      ["plan", f.file, "dev", secret],
      ["plan", f.file, "dev", "pi", secret],
      ["plan", f.file, secret],
      ["plan", f.file, "dev", "pi", "strict", secret],
      ["plan", f.file, "dev", "--json=" + secret],
      [secret]
    ]
    for (const args of usage) {
      const r = hprof(args)
      expect(r.status).toBe(2); expect(r.stdout).toBe("")
      expect(r.stderr).toMatch(/\nhprof: error\[USAGE\]: [^\n]+\n$/)
      expect(r.stderr).not.toContain(secret)
    }
    f.data.targets.pi.env = [`TOKEN=${secret}`]; f.save()
    const invalid = hprof(["plan", f.file, "dev"])
    expect(invalid).toEqual({ status: 1, stdout: "", stderr: "hprof: error[MANIFEST_INVALID]: env must list environment names, not values (at $.targets.pi.env[0])\n" })
    fs.writeFileSync(f.file, `{"secret":"${secret}" BAD}`)
    const malformed = hprof(["plan", f.file, "dev", "--json"])
    expect(malformed.status).toBe(1)
    expect(malformed.stderr).not.toContain(secret)
    expect(JSON.parse(malformed.stderr).error.code).toBe("MANIFEST_NOT_JSON")
  })

  test("YAML frontmatter failures stop plan before any state is created", () => {
    const f = fixture()
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    f.write("authored/alpha/SKILL.md", "---\nname: alpha\ndescription: ok\nmetadata: {}\nmetadata: {}\n---\n")
    expect(hprof(["plan", f.file, "dev"]).stderr).toBe(`hprof: error[SKILL_FRONTMATTER]: malformed skill YAML frontmatter (${path.join(f.root, "authored/alpha/SKILL.md")})\n`)
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("self-invocation from source is explicit: running Bun plus src/main.ts", () => {
    const r = hprof(["self-invocation"])
    expect(JSON.parse(r.stdout)).toEqual({ kind: "source", executable: process.execPath, args: [main] })
    expect(hprof(["--help"]).stdout).not.toContain("self-invocation")
  })
})
