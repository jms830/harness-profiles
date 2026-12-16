// Cold standalone artifact: build to a temp dir, copy under a new name to a
// different temp dir, run from an unrelated cwd with no access to the source tree.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fixture } from "../domain/fixture.ts"
import pkg from "../../../package.json" with { type: "json" }

const repo = path.resolve(import.meta.dir, "../../..")
const dirs: Array<string> = []
const temp = (prefix: string) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
  dirs.push(dir)
  return dir
}
let binary = ""
let elsewhere = ""

beforeAll(() => {
  const exe = process.platform === "win32" ? ".exe" : ""
  const out = path.join(temp("hprof-build-"), `hprof${exe}`)
  const build = Bun.spawnSync([process.execPath, path.join(repo, "scripts/build.ts"), "--outfile", out], { stdout: "pipe", stderr: "pipe" })
  if (build.exitCode !== 0) throw new Error(build.stderr.toString())
  binary = path.join(temp("hprof-relocated-"), `profiles-tool${exe}`)
  fs.copyFileSync(out, binary); fs.chmodSync(binary, 0o755)
  fs.rmSync(path.dirname(out), { recursive: true, force: true })
  elsewhere = temp("hprof-cwd-")
  // Poison files the runtime must not autoload from the invocation directory.
  fs.writeFileSync(path.join(elsewhere, ".env"), "HPROF_POISON=1\n")
  fs.writeFileSync(path.join(elsewhere, "bunfig.toml"), "preload = [\"./poison.ts\"]\n")
  fs.writeFileSync(path.join(elsewhere, "poison.ts"), "console.log('POISON-PRELOADED')\n")
}, 120_000)
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

const exec = (args: ReadonlyArray<string>) => {
  const r = Bun.spawnSync([binary, ...args], {
    cwd: elsewhere,
    env: { PATH: "/usr/bin:/bin", HOME: elsewhere },
    stdout: "pipe",
    stderr: "pipe"
  })
  return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

describe("standalone artifact (renamed, relocated, cold)", () => {
  test("--version and --help", () => {
    expect(exec(["--version"])).toEqual({ status: 0, stdout: `hprof v${pkg.version}\n`, stderr: "" })
    const help = exec(["--help"])
    expect(help.status).toBe(0)
    expect(help.stdout).toMatch(/plan +Show the read-only launch plan/)
    expect(help.stdout).not.toContain("POISON")
  })

  test("fixture plan --json, including YAML frontmatter parsing", () => {
    const f = fixture()
    f.write("authored/alpha/SKILL.md", '---\n"name": "alpha"\nmetadata:\n  summary: &s "Aliased description"\n"description": *s\n---\n')
    const r = exec(["plan", f.file, "dev", "--json"])
    expect(r.stderr).toBe("")
    expect(r.status).toBe(0)
    const plan = JSON.parse(r.stdout)
    expect(plan.selected.map((s: any) => s.id)).toEqual(["alpha", "gamma"])
    expect(plan.nativeContext.status).toBe("not-yet-resolved")
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    f.write("authored/alpha/SKILL.md", "---\nname: alpha\ndescription: [unterminated\n---\n")
    expect(exec(["plan", f.file, "dev"])).toEqual({ status: 1, stdout: "", stderr: `hprof: error[SKILL_FRONTMATTER]: malformed skill YAML frontmatter (${path.join(f.root, "authored/alpha/SKILL.md")})\n` })
  })

  test("self-invocation is the relocated binary itself with no script argument", () => {
    const self = JSON.parse(exec(["self-invocation"]).stdout)
    expect(self).toEqual({ kind: "standalone", executable: binary, args: [] })
    const again = Bun.spawnSync([self.executable, ...self.args, "--version"], { cwd: elsewhere, stdout: "pipe" })
    expect(again.stdout.toString()).toBe(`hprof v${pkg.version}\n`)
  })
})
