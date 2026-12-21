// T3 adapter launch/preparation slice: `hprof t3-pi` version/refusal roles,
// readiness refusal (A25), owned facade preview/apply (preview, repeat, stale,
// collision, blocked variants) and the actual Node 24 exec-replacement
// launcher (argv, PID, process group, status, signal). Synthetic registration,
// manifest, Pi package metadata and state root only; no provider, network,
// T3 settings or real Pi session.
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fixture, type Fixture } from "./domain/fixture.ts"
import { main } from "./launch/helpers.ts"
import { classifyFacade, facadeContent, QUALIFIED_PLATFORMS, qualifyLauncher } from "../../src/integrations/t3/facade.ts"
import { selfInvocation } from "../../src/cli/selfInvocation.ts"

const NODE = Bun.which("node")
const NODE24 = NODE !== null && /^v24\./.test(spawnSync(NODE, ["--version"], { encoding: "utf8" }).stdout)
// Facades and the T3 host are qualified only on these hosts; elsewhere every launch and facade is refused first.
const QUALIFIED_HOST = QUALIFIED_PLATFORMS.includes(process.platform)
// fakeNode is a `#!/bin/sh` script, which Windows cannot execute directly.
const POSIX = process.platform !== "win32"
const scratch: Array<string> = []
afterEach(() => { for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

interface T3Fixture extends Fixture {
  readonly config: string
  readonly piRoot: string
  readonly bin: string
}

/** v2 manifest with two profiles (one aliased) bound to a synthetic Pi 1.4.0 package and Node. */
const t3Fixture = (node = NODE ?? "/missing/node", piVersion = "1.4.0"): T3Fixture => {
  const f = fixture()
  const piRoot = path.join(f.root, "pi-package")
  fs.mkdirSync(piRoot)
  fs.writeFileSync(path.join(piRoot, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: piVersion }))
  f.data.version = 2
  f.data.native = { pi: { package: { root: piRoot, node } } }
  f.data.profiles["ui-expert"] = { purpose: "UI work", cwd: path.join(f.root, "work"), add: [], exclude: [], aliases: ["ui"] }
  f.save()
  const config = path.join(f.root, "config", "default.json")
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, JSON.stringify({ version: 1, manifest: f.file }))
  return { ...f, config, piRoot, bin: path.join(f.root, "state", "integrations", "t3", "bin") }
}

const env = (f: T3Fixture) => {
  const { HPROF_BINDINGS: _b, ...rest } = process.env
  return { ...rest, HPROF_CONFIG: f.config }
}
const cli = (f: T3Fixture, args: ReadonlyArray<string>) => {
  const r = Bun.spawnSync([process.execPath, main, ...args], { cwd: f.root, env: env(f), stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
const preview = (f: T3Fixture, ...args: Array<string>) => {
  const r = cli(f, ["t3-pi-prepare", ...args, "--json"])
  expect(r.code, r.err).toBe(0)
  return JSON.parse(r.out)
}
const apply = (f: T3Fixture, id: string, ...args: Array<string>) => cli(f, ["t3-pi-prepare", ...args, "--apply", "--expect", id, "--json"])
const tree = (dir: string): Record<string, string> => !fs.existsSync(dir) ? {} : Object.fromEntries(
  (fs.readdirSync(dir, { recursive: true }) as Array<string>).sort().map((name) => {
    const full = path.join(dir, name)
    const st = fs.lstatSync(full)
    return [name, st.isDirectory() ? "<dir>" : st.isSymbolicLink() ? `-> ${fs.readlinkSync(full)}` : `${(st.mode & 0o777).toString(8)} ${fs.readFileSync(full, "utf8")}`]
  }))
/** A fake interpreter that answers the launcher probe with chosen facts. */
const fakeNode = (f: Fixture, facts: object) => {
  const file = path.join(f.root, `fake-node-${Object.values(facts).join("-")}`)
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s' '${JSON.stringify(facts)}'\n`, { mode: 0o755 })
  return file
}

describe("hprof t3-pi version-only and refusal roles", () => {
  test("A01: sole --version prints only the bound Pi version, for both variants, with no state, auth or Bridge", () => {
    const f = t3Fixture()
    for (const variant of ["pi", "claude-bridge"]) {
      const r = cli(f, ["t3-pi", "ui-expert", variant, "--", "--version"])
      expect(r).toEqual({ code: 0, out: "1.4.0\n", err: "" })
    }
    // Not hprof's own version, and nothing was applied or created.
    expect(cli(f, ["--version"]).out).not.toBe("1.4.0\n")
    expect(fs.existsSync(path.join(f.root, "state"))).toBe(false)
  })

  test("A25: an untested bound Pi version is reported, not refused", () => {
    const f = t3Fixture(NODE ?? "/missing/node", "1.5.0")
    const r = cli(f, ["t3-pi", "ui-expert", "pi", "--", "--version"])
    expect(r).toEqual({ code: 0, out: "1.5.0\n", err: "" })
  })

  test("A05: auth check is an explicit bounded failure; maintenance is refused before any state access", () => {
    const f = t3Fixture()
    const before = tree(f.root)
    const auth = cli(f, ["t3-pi", "ui-expert", "pi", "--", "auth", "check", "--provider", "anthropic", "--json", "--no-refresh"])
    expect(auth.code).toBe(1)
    expect(auth.out).toBe("")
    expect(auth.err).toContain("T3_AUTH_CHECK_UNSUPPORTED")
    const update = cli(f, ["t3-pi", "ui-expert", "pi", "--", "update"])
    expect(update.code).toBe(2)
    expect(update.err).toContain("T3_MAINTENANCE_REFUSED")
    expect(tree(f.root)).toEqual(before)
  })

  test("runtime roles are validated, then refused truthfully: no SDK entry for either variant, Bridge real sessions gated", () => {
    const f = t3Fixture()
    const inventory = ["--mode", "rpc", "--no-session", "--offline"]
    for (const variant of ["pi", "claude-bridge"]) {
      const r = cli(f, ["t3-pi", "ui-expert", variant, "--", ...inventory])
      expect(r.out).toBe("")
      expect(r.code).toBe(1)
      expect(r.err).toContain(QUALIFIED_HOST ? "T3_HOST_UNAVAILABLE" : "T3_PLATFORM_UNQUALIFIED")
    }
    const real = cli(f, ["t3-pi", "ui-expert", "claude-bridge", "--", "--mode", "rpc", "--extension", path.join(f.root, "hook.ts")])
    expect(real.code).toBe(1)
    expect(real.err).toContain(QUALIFIED_HOST ? "T3_BRIDGE_UNQUALIFIED" : "T3_PLATFORM_UNQUALIFIED")
    expect(fs.existsSync(path.join(f.root, "state"))).toBe(false)
  })

  test("profiles are canonical and re-read from the current registration on every launch", () => {
    const f = t3Fixture()
    expect(cli(f, ["t3-pi", "ui", "pi", "--", "--version"]).err).toContain("T3_PROFILE_NOT_CANONICAL")
    expect(cli(f, ["t3-pi", "missing", "pi", "--", "--version"]).err).toContain("T3_PROFILE_UNKNOWN")
    delete f.data.profiles["ui-expert"]
    f.save()
    const removed = cli(f, ["t3-pi", "ui-expert", "pi", "--", "--version"])
    expect(removed.code).toBe(1)
    expect(removed.err).toContain("T3_PROFILE_UNKNOWN")
    f.data.profiles.dev.agents = { claude: "strict" }
    f.save()
    expect(cli(f, ["t3-pi", "dev", "pi", "--", "--version"]).err).toContain("T3_PROFILE_AGENT_DISABLED")
  })

  test("direct hprof mismatch: plain hprof cannot be T3's binaryPath, and positional launchArgs fail", () => {
    const f = t3Fixture()
    // T3 puts Pi flags first; ordinary hprof rejects them as a usage error.
    const plain = cli(f, ["--mode", "rpc", "--no-session", "--offline"])
    expect(plain.code).toBe(2)
    expect(plain.out).toBe("")
    // A profile placed in launchArgs would arrive as a positional prompt after T3's flags.
    const positional = cli(f, ["t3-pi", "ui-expert", "pi", "--", "--mode", "rpc", "--no-session", "--offline", "ui-expert", "pi"])
    expect(positional.code).toBe(2)
    expect(positional.err).toContain("T3_ARGS_INVALID")
    const missing = cli(f, ["t3-pi", "ui-expert", "pi", "--mode", "rpc"])
    expect(missing.code).toBe(2)
  })
})

describe("A25 launcher qualification", () => {
  test("platform, Node major, exec availability and shebang-safe paths gate readiness without a shell fallback", () => {
    const f = fixture()
    expect(qualifyLauncher(NODE ?? undefined, "linux")).toEqual({ ok: false, reason: "platform-unqualified" })
    expect(qualifyLauncher(undefined, "darwin")).toEqual({ ok: false, reason: "launcher-node-unbound" })
    expect(qualifyLauncher("/path with space/node", "darwin")).toEqual({ ok: false, reason: "launcher-node-path-unsupported" })
    expect(qualifyLauncher(path.join(f.root, "absent"), "darwin")).toEqual({ ok: false, reason: "launcher-node-unavailable" })
    if (POSIX) {
      expect(qualifyLauncher(fakeNode(f, { version: "22.15.0", execve: "function" }), "darwin")).toEqual({ ok: false, reason: "launcher-node-version" })
      expect(qualifyLauncher(fakeNode(f, { version: "24.1.0", execve: "undefined" }), "darwin")).toEqual({ ok: false, reason: "launcher-exec-unavailable" })
    }
  })

  test.skipIf(!NODE24)("the actual bound Node 24 qualifies", () => {
    expect(qualifyLauncher(NODE!, "darwin")).toMatchObject({ ok: true, node: NODE })
  })

  test("an unqualified launcher blocks preparation and apply writes nothing", () => {
    const f = t3Fixture()
    f.data.native.pi.package.node = fakeNode(f, { version: "22.15.0", execve: "function" })
    f.save()
    const p = preview(f, "--variant", "pi")
    // An unqualified host is refused before the bound Node is probed.
    const blocker = QUALIFIED_HOST ? "launcher-node-version" : "platform-unqualified"
    expect(p.worksheet.map((r: any) => [r.logicalKey, r.facade.action, r.facade.blockers])).toEqual([
      ["dev/pi", "blocked", [blocker]],
      ["ui-expert/pi", "blocked", [blocker]]
    ])
    const r = apply(f, p.previewId, "--variant", "pi")
    expect(r.code).toBe(1)
    expect(r.err).toContain("T3_PREPARE_BLOCKED")
    expect(fs.existsSync(f.bin)).toBe(false)
  })
})

describe.skipIf(!NODE24 || !QUALIFIED_HOST)("hprof t3-pi-prepare", () => {
  test("preview: every registered profile x variant as logical rows; ordinary Pi qualified, Bridge blocked; nothing creatable before facades exist; no writes", () => {
    const f = t3Fixture()
    const p = preview(f, "--variant", "all")
    expect(p.counts).toEqual({ profiles: 2, logicalRows: 4, create: 2, update: 0, unchanged: 0, blocked: 2, collision: 0, t3Creatable: 0 })
    expect(p.worksheet.map((r: any) => [r.logicalKey, r.facade.action])).toEqual([
      ["dev/pi", "create"], ["dev/claude-bridge", "blocked"], ["ui-expert/pi", "create"], ["ui-expert/claude-bridge", "blocked"]
    ])
    const row = p.worksheet.find((r: any) => r.logicalKey === "ui-expert/pi")
    expect(row).toEqual({
      logicalKey: "ui-expert/pi", profile: "ui-expert", variant: "pi",
      displayName: "hprof ui-expert (Pi)", suggestedSlug: "hprof-ui-expert-pi",
      driver: "pi", binaryPath: path.join(f.bin, "ui-expert--pi"), launchArgs: "",
      facade: { action: "create", blockers: [] },
      runtime: { qualified: true, blockers: [] },
      // Qualified, but its facade is not installed yet, so T3 cannot create the row.
      t3: { state: "UNAPPLIED", create: false, actualInstanceId: null }
    })
    expect(p.worksheet.find((r: any) => r.logicalKey === "dev/claude-bridge").runtime).toEqual({ qualified: false, blockers: ["live-pilot-unexecuted", "bridge-managed-policy-gate"] })
    expect(fs.existsSync(path.join(f.root, "state"))).toBe(false)
    // Aliases resolve to the canonical identity; the default scope never duplicates aliases.
    expect(preview(f, "--variant", "pi", "--profile", "ui").worksheet.map((r: any) => r.logicalKey)).toEqual(["ui-expert/pi"])
    expect(cli(f, ["t3-pi-prepare", "--variant", "pi", "--profile", "nope", "--json"]).err).toContain("T3_PROFILE_UNKNOWN")
  })

  test("apply: exact preview id required; a selected blocked variant fails the whole apply; ready facades are written once", () => {
    const f = t3Fixture()
    const all = preview(f, "--variant", "all")
    const blocked = apply(f, all.previewId, "--variant", "all")
    expect(blocked.code).toBe(1)
    expect(blocked.err).toContain("T3_PREPARE_BLOCKED")
    expect(fs.existsSync(f.bin)).toBe(false)

    const p = preview(f, "--variant", "pi")
    expect(cli(f, ["t3-pi-prepare", "--variant", "pi", "--apply", "--json"]).err).toContain("CONFIG_PREVIEW_REQUIRED")
    expect(apply(f, "0".repeat(64), "--variant", "pi").err).toContain("CONFIG_PREVIEW_REQUIRED")
    expect(fs.existsSync(f.bin)).toBe(false)

    const r = apply(f, p.previewId, "--variant", "pi")
    expect(r.code, r.err).toBe(0)
    expect(JSON.parse(r.out)).toMatchObject({ applied: true, written: ["dev/pi", "ui-expert/pi"], unchanged: [] })
    // Only owned facades were written: no Bridge facade, no other state, no T3 settings.
    expect(Object.keys(tree(path.join(f.root, "state")))).toEqual(["integrations", "integrations/t3", "integrations/t3/bin", "integrations/t3/bin/dev--pi", "integrations/t3/bin/ui-expert--pi"])
    const file = path.join(f.bin, "ui-expert--pi")
    expect(fs.statSync(file).mode & 0o777).toBe(0o755)
    const content = fs.readFileSync(file, "utf8")
    expect(content.startsWith(`#!${NODE}\n`)).toBe(true)
    expect(classifyFacade(content, 0o100755, "ui-expert", "pi")).toMatchObject({ kind: "owned" })
    // Literal self-invocation and identity only: no manifest, skill, model or discovery data.
    expect(content).toContain(JSON.stringify({ executable: process.execPath, args: [main, "t3-pi", "ui-expert", "pi", "--"] }))
    for (const leak of [f.file, f.piRoot, "--skill", "--model", "alpha", "gamma", f.config]) expect(content).not.toContain(leak)

    // Repeat: preview is stable and requests nothing; applying again writes nothing.
    const again = preview(f, "--variant", "pi")
    expect(again.counts).toMatchObject({ create: 0, update: 0, unchanged: 2, t3Creatable: 2 })
    // A qualified runtime with an exactly installed facade is creatable through T3's native UI.
    expect(again.worksheet.map((r: any) => [r.logicalKey, r.t3.create])).toEqual([["dev/pi", true], ["ui-expert/pi", true]])
    expect(preview(f, "--variant", "pi").previewId).toBe(again.previewId)
    const before = tree(f.bin)
    const repeat = apply(f, again.previewId, "--variant", "pi")
    expect(JSON.parse(repeat.out)).toMatchObject({ written: [], unchanged: ["dev/pi", "ui-expert/pi"] })
    expect(tree(f.bin)).toEqual(before)
  })

  test("stale: a changed launcher binding updates owned facades; a stale preview id is refused", () => {
    const f = t3Fixture()
    const first = preview(f, "--variant", "pi")
    expect(apply(f, first.previewId, "--variant", "pi").code).toBe(0)
    const alias = path.join(f.root, "node-link")
    fs.symlinkSync(NODE!, alias)
    f.data.native.pi.package.node = alias
    f.save()
    expect(apply(f, first.previewId, "--variant", "pi").err).toContain("CONFIG_PREVIEW_REQUIRED")
    const p = preview(f, "--variant", "pi")
    expect(p.counts).toMatchObject({ update: 2, create: 0 })
    expect(JSON.parse(apply(f, p.previewId, "--variant", "pi").out).written).toEqual(["dev/pi", "ui-expert/pi"])
    expect(fs.readFileSync(path.join(f.bin, "dev--pi"), "utf8").startsWith(`#!${alias}\n`)).toBe(true)
    // Permission drift on an owned facade is repaired as an update, not ignored.
    fs.chmodSync(path.join(f.bin, "dev--pi"), 0o644)
    expect(preview(f, "--variant", "pi").worksheet.find((r: any) => r.logicalKey === "dev/pi").facade.action).toBe("update")
  })

  test("collision: unrelated or user-edited files at facade paths are refused and left byte-identical", () => {
    const f = t3Fixture()
    fs.mkdirSync(f.bin, { recursive: true })
    fs.writeFileSync(path.join(f.bin, "dev--pi"), "#!/bin/sh\necho mine\n", { mode: 0o755 })
    const p = preview(f, "--variant", "pi")
    expect(p.worksheet.find((r: any) => r.logicalKey === "dev/pi").facade).toEqual({ action: "collision", blockers: ["path-not-owned"] })
    const before = tree(f.bin)
    const refused = apply(f, p.previewId, "--variant", "pi")
    expect(refused.code).toBe(1)
    expect(refused.err).toContain("T3_FACADE_COLLISION")
    expect(tree(f.bin)).toEqual(before)

    // A user edit of an owned facade is also a collision, not an overwrite.
    fs.rmSync(path.join(f.bin, "dev--pi"))
    const ok = preview(f, "--variant", "pi", "--profile", "dev")
    expect(apply(f, ok.previewId, "--variant", "pi", "--profile", "dev").code).toBe(0)
    fs.appendFileSync(path.join(f.bin, "dev--pi"), "console.log('edited')\n")
    expect(preview(f, "--variant", "pi").worksheet.find((r: any) => r.logicalKey === "dev/pi").facade.blockers).toEqual(["facade-edited"])
    // A link or directory at the path is never followed.
    fs.symlinkSync("/bin/sh", path.join(f.bin, "ui-expert--pi"))
    expect(preview(f, "--variant", "pi").worksheet.find((r: any) => r.logicalKey === "ui-expert/pi").facade.action).toBe("collision")
  })

  test("a linked facade directory is refused; removed profiles appear as review-only orphans; partial state resumes", () => {
    const f = t3Fixture()
    const p = preview(f, "--variant", "pi")
    expect(apply(f, p.previewId, "--variant", "pi").code).toBe(0)
    // Interrupted apply: one facade missing. Preview reports the actual state; apply fills only it.
    fs.rmSync(path.join(f.bin, "ui-expert--pi"))
    const partial = preview(f, "--variant", "pi")
    expect(partial.worksheet.map((r: any) => r.facade.action)).toEqual(["unchanged", "create"])
    expect(JSON.parse(apply(f, partial.previewId, "--variant", "pi").out).written).toEqual(["ui-expert/pi"])

    delete f.data.profiles["ui-expert"]
    f.save()
    const orphaned = preview(f, "--variant", "pi")
    expect(orphaned.orphans).toEqual(["ui-expert--pi"])
    expect(JSON.parse(apply(f, orphaned.previewId, "--variant", "pi").out).written).toEqual([])
    expect(fs.existsSync(path.join(f.bin, "ui-expert--pi"))).toBe(true)

    const other = t3Fixture()
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "hprof-t3-elsewhere-"))
    scratch.push(elsewhere)
    fs.mkdirSync(path.join(other.root, "state", "integrations"), { recursive: true })
    fs.symlinkSync(elsewhere, path.join(other.root, "state", "integrations", "t3"))
    const linked = cli(other, ["t3-pi-prepare", "--variant", "pi", "--json"])
    expect(linked.code).toBe(1)
    expect(linked.err).toContain("T3_UNSAFE_PATH")
    expect(fs.readdirSync(elsewhere)).toEqual([])
  })

  test("end to end: an applied facade launched directly (no shell) reaches hprof t3-pi", () => {
    const f = t3Fixture()
    const p = preview(f, "--variant", "pi")
    expect(apply(f, p.previewId, "--variant", "pi").code).toBe(0)
    const facade = path.join(f.bin, "ui-expert--pi")
    const version = Bun.spawnSync([facade, "--version"], { cwd: f.root, env: env(f), stdout: "pipe", stderr: "pipe" })
    expect({ code: version.exitCode, out: version.stdout.toString(), err: version.stderr.toString() }).toEqual({ code: 0, out: "1.4.0\n", err: "" })
    const inventory = Bun.spawnSync([facade, "--mode", "rpc", "--no-session", "--offline"], { cwd: f.root, env: env(f), stdout: "pipe", stderr: "pipe" })
    expect(inventory.exitCode).toBe(1)
    expect(inventory.stdout.toString()).toBe("")
    expect(inventory.stderr.toString()).toContain("T3_HOST_UNAVAILABLE")
    // The registration is consulted at launch, not snapshotted into the facade.
    f.data.native.pi.package.root = path.join(f.root, "absent-pi")
    f.save()
    expect(Bun.spawnSync([facade, "--version"], { cwd: f.root, env: env(f), stdout: "pipe", stderr: "pipe" }).stderr.toString()).toContain("T3_PI_UNQUALIFIED")
  })
})

describe.skipIf(!NODE24 || !QUALIFIED_HOST)("Node 24 exec-replacement launcher qualification", () => {
  /** Facade whose self-invocation is a recorder: reports pid, pgid and argv, then exits or signals itself. */
  const recorderFacade = () => {
    const f = fixture()
    const recorder = path.join(f.root, "recorder.mjs")
    fs.writeFileSync(recorder, [
      "import { execFileSync } from 'node:child_process'",
      "import { writeFileSync } from 'node:fs'",
      "const pgid = Number(execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim())",
      "writeFileSync(process.env.RECORD, JSON.stringify({ pid: process.pid, pgid, argv: process.argv.slice(2), canary: process.env.CANARY ?? null }))",
      "process.stdout.write('stdout-through\\n'); process.stderr.write('stderr-through\\n')",
      "if (process.env.SIGNAL) process.kill(process.pid, process.env.SIGNAL)",
      "else process.exitCode = Number(process.env.STATUS ?? 0)",
      ""
    ].join("\n"))
    const facade = path.join(f.root, "dev--pi")
    fs.writeFileSync(facade, facadeContent({ node: NODE!, self: { kind: "source", executable: NODE!, args: [recorder] }, profile: "dev", variant: "pi" }), { mode: 0o755 })
    return { f, facade, record: path.join(f.root, "record.json") }
  }
  const run = (facade: string, args: ReadonlyArray<string>, extra: Record<string, string>) => {
    const r = spawnSync(facade, args, { env: { PATH: "/usr/bin:/bin", ...extra }, encoding: "utf8", shell: false })
    return r
  }

  test("literal argv, same PID and caller process group, inherited pipes and environment, exact status", () => {
    const { facade, record } = recorderFacade()
    const weird = ["--mode", "rpc", "--session", "/tmp/a b/\"q'/ünï/$(touch x);|&`id`*", "", "--", "@f", "-e"]
    const r = run(facade, weird, { RECORD: record, STATUS: "7", CANARY: "c-1" })
    expect(r.status).toBe(7)
    expect(r.signal).toBeNull()
    expect(r.stdout).toBe("stdout-through\n")
    expect(r.stderr).toBe("stderr-through\n")
    const seen = JSON.parse(fs.readFileSync(record, "utf8"))
    expect(seen.argv).toEqual(["t3-pi", "dev", "pi", "--", ...weird])
    expect(seen.pid).toBe(r.pid)
    const ownGroup = Number(spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim())
    expect(seen.pgid).toBe(ownGroup)
    expect(seen.canary).toBe("c-1")
  })

  test("a signal death of the exec target is the facade's own signal death", () => {
    const { facade, record } = recorderFacade()
    const r = run(facade, ["--version"], { RECORD: record, SIGNAL: "SIGTERM" })
    expect(r.status).toBeNull()
    expect(r.signal).toBe("SIGTERM")
  })

  test("a missing or non-executable exec target is a bounded failure, never a shell fallback", () => {
    const f = fixture()
    const facade = (executable: string) => {
      const file = path.join(f.root, "dev--pi")
      fs.writeFileSync(file, facadeContent({ node: NODE!, self: { kind: "standalone", executable, args: [] }, profile: "dev", variant: "pi" }), { mode: 0o755 })
      return file
    }
    const notExecutable = path.join(f.root, "plain-file")
    fs.writeFileSync(notExecutable, "#!/bin/sh\necho ran\n", { mode: 0o644 })
    for (const [target, code] of [[path.join(f.root, "absent-hprof"), "ENOENT"], [notExecutable, "EACCES"], [f.root, "ENOTFILE"]] as const) {
      const r = run(facade(target), ["--version"], {})
      expect({ status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }).toEqual({ status: 126, signal: null, stdout: "", stderr: `hprof: error[T3_LAUNCHER_EXEC_FAILED]: ${code}\n` })
    }
  })

  test("negative control: a failed execve without the pre-check aborts Node 24 (why the facade checks first)", () => {
    const r = spawnSync(NODE!, ["-e", "try { process.execve('/nonexistent/hprof', ['x'], {}) } catch { process.exit(126) }"], { encoding: "utf8" })
    expect(r.status).toBeNull()
    expect(r.signal).toBe("SIGABRT")
  })

  test("the production self-invocation descriptor is what facades bind", () => {
    const content = facadeContent({ node: NODE!, self: selfInvocation(), profile: "dev", variant: "pi" })
    expect(content).toContain(JSON.stringify({ executable: process.execPath, args: [main, "t3-pi", "dev", "pi", "--"] }))
  })
})
