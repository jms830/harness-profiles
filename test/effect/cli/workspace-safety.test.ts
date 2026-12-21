import { describe, expect, test } from "bun:test"
import { Effect, FileSystem, Layer, Result } from "effect"
import { BunServices } from "@effect/platform-bun"
import * as fs from "node:fs"
import * as path from "node:path"
import { commitChanges } from "../../../src/workspace/files.ts"
import { validateManifestData } from "../../../src/domain/manifest.ts"
import { defaultSkillRoots } from "../../../src/workspace/discovery.ts"
import { fixture } from "../domain/fixture.ts"
import { main, native, start } from "../launch/helpers.ts"

const cli = (f: ReturnType<typeof fixture>, args: string[]) => {
  const r = Bun.spawnSync([process.execPath, main, ...args], { cwd: f.root, env: { ...process.env, HPROF_HOST: "test-workspace", HPROF_CONFIG: path.join(f.root, "registered.json") }, stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
const value = (r: ReturnType<typeof cli>) => { expect(r.code, r.err).toBe(0); return JSON.parse(r.out) }

describe("configuration safety", () => {
  test("default discovery includes shared, agent-specific and environment-selected skill roots", () => {
    const f = fixture()
    const roots = defaultSkillRoots(f.root, path.join(f.root, "work"), { CODEX_HOME: path.join(f.root, "custom-codex"), CLAUDE_CONFIG_DIR: path.join(f.root, "custom-claude") })
    for (const relative of [".claude/skills", ".agents/skills", ".codex/skills", ".pi/agent/skills", ".omp/agent/skills", "custom-codex/skills", "custom-codex/skills/.system", "custom-claude/skills", "work/.agents/skills"]) expect(roots).toContain(path.join(f.root, relative))
  })

  test("per-agent results explain useful partial setup without downgrading strict requests", () => {
    const f = fixture()
    native(f, "console.log('not launched')")
    f.data.targets.claude = { executable: process.execPath, env: [] }
    f.data.targets.hermes = { executable: process.execPath, env: [] }
    f.data.targets.codex = { executable: path.join(f.root, "missing-codex"), env: [] }
    f.save()
    const p = path.join(f.root, "proposal.json"); fs.writeFileSync(p, JSON.stringify(f.data))
    const rows = value(cli(f, ["configure", f.file, "--proposal", p, "--json"])).profiles[0].targets
    expect(rows.find((r: any) => r.agent === "pi").status).toBe("ready")
    expect(rows.find((r: any) => r.agent === "claude").status).toBe("works with limitations")
    expect(rows.find((r: any) => r.agent === "claude")).toMatchObject({ enabled: true, consentRequired: false })
    expect(rows.find((r: any) => r.agent === "hermes").status).toBe("not supported yet")
    expect(rows.find((r: any) => r.agent === "codex").status).toBe("not installed")
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })
  test("new shared configuration uses v2 and a missing old grant can be removed through a reviewed edit", () => {
    const f = fixture()
    const initialized = path.join(f.root, "shared.json")
    const init = value(cli(f, ["init", initialized, path.join(f.root, "new-state"), ".", "--shared", "--json"]))
    expect(init.version).toBe(2)
    expect(init.profiles.default.cwd).toBe(".")
    f.data.profiles.dev.add.push("missing-skill"); f.save()
    const corrected = structuredClone(f.data); corrected.profiles.dev.add = ["gamma"]
    const file = path.join(f.root, "corrected.json"); fs.writeFileSync(file, JSON.stringify(corrected))
    const p = value(cli(f, ["configure", f.file, "--proposal", file, "--json"]))
    expect(p.profiles[0].previousIssue).toBe("SKILL_MISSING")
    value(cli(f, ["configure", f.file, "--proposal", file, "--apply", "--expect", p.previewId, "--json"]))
    expect(value(cli(f, ["resolve", f.file, "dev", "--json"])).selected.map((s: any) => s.id)).toEqual(["alpha", "gamma"])
  })

  test("deleting a portable profile also prunes only its machine-local binding slots", () => {
    const f = fixture()
    const split = value(cli(f, ["migrate", f.file, "--split-bindings", "test-workspace", "--json"]))
    const portable = path.join(f.root, "portable.json"), local = path.join(f.root, "machine.local.json")
    fs.writeFileSync(portable, JSON.stringify(split.portable)); fs.writeFileSync(local, JSON.stringify(split.bindings))
    const candidate = structuredClone(split.portable); delete candidate.profiles.dev
    const file = path.join(f.root, "delete.json"); fs.writeFileSync(file, JSON.stringify(candidate))
    const p = value(cli(f, ["--bindings", local, "configure", portable, "--proposal", file, "--json"]))
    expect(p.diff.map((d: any) => d.file).sort()).toEqual([portable, local].sort())
    value(cli(f, ["--bindings", local, "configure", portable, "--proposal", file, "--apply", "--expect", p.previewId, "--json"]))
    expect(JSON.parse(fs.readFileSync(local, "utf8")).profiles).toEqual({})
    expect(fs.existsSync(path.join(f.root, "registered.json"))).toBe(false)
    expect(value(cli(f, ["--bindings", local, "validate", portable, "--json"])).valid).toBe(true)
    expect(fs.existsSync(path.join(f.root, "authored/alpha/SKILL.md"))).toBe(true)
  })

  test("configure registers portable bindings so short launches need no extra flags", () => {
    const f = fixture()
    native(f, "console.log('portable launch')")
    const split = value(cli(f, ["migrate", f.file, "--split-bindings", "test-workspace", "--json"]))
    const portable = path.join(f.root, "portable.json"), local = path.join(f.root, "machine.local.json")
    fs.writeFileSync(portable, JSON.stringify(split.portable)); fs.writeFileSync(local, JSON.stringify(split.bindings))
    const proposal = path.join(f.root, "proposal.json"); fs.writeFileSync(proposal, JSON.stringify(split.portable))
    const args = ["--bindings", local, "configure", portable, "--proposal", proposal, "--json"]
    const report = value(cli(f, args))
    expect(fs.existsSync(path.join(f.root, "registered.json"))).toBe(false)
    value(cli(f, [...args, "--apply", "--expect", report.previewId]))
    expect(JSON.parse(fs.readFileSync(path.join(f.root, "registered.json"), "utf8"))).toEqual({ version: 1, manifest: portable, bindings: local })
    const launch = cli(f, ["dev", "pi"])
    expect(launch.code, launch.err).toBe(0)
    expect(launch.out.trim()).toBe("portable launch")
  })

  test("canonical-bundle sources avoid malformed siblings and preserve an exact selected set", () => {
    const f = fixture()
    f.skill("authored/unrelated")
    fs.writeFileSync(path.join(f.root, "authored/unrelated/SKILL.md"), "malformed")
    const data = { ...f.data, base: [], sources: { chosen: { root: path.join(f.root, "authored/alpha"), owner: "external", origin: "manual" } },
      bindings: { alpha: { source: "chosen", path: "." } }, profiles: { "ui-expert": { purpose: "UI expert", cwd: ".", add: ["alpha"], exclude: [] } } }
    const p = path.join(f.root, "proposal.json"); fs.writeFileSync(p, JSON.stringify(data))
    const report = value(cli(f, ["configure", f.file, "--proposal", p, "--json"]))
    expect(report.profiles.find((p: any) => p.id === "ui-expert").selected.map((s: any) => s.id)).toEqual(["alpha"])
    value(cli(f, ["configure", f.file, "--proposal", p, "--apply", "--expect", report.previewId, "--json"]))
    expect(value(cli(f, ["resolve", f.file, "ui-expert", "--json"])).selected.map((s: any) => s.id)).toEqual(["alpha"])
  })

  test("edit and deletion remove owned generated setup but preserve native auth/session and other profiles", () => {
    const f = fixture()
    native(f, "console.log('ok')")
    value(cli(f, ["apply", f.file, "dev", "pi", "strict", "--json"]))
    const nativeRoot = path.join(f.data.stateRoot, "profiles/dev/pi/native")
    fs.writeFileSync(path.join(nativeRoot, "auth.json"), "DO NOT READ OR DELETE")
    fs.mkdirSync(path.join(nativeRoot, "sessions")); fs.writeFileSync(path.join(nativeRoot, "sessions/keep"), "KEEP")
    const config = structuredClone(f.data); config.profiles.dev.settings = { pi: { defaultModel: "a/b/c" } }
    const p = path.join(f.root, "proposal.json"); fs.writeFileSync(p, JSON.stringify(config))
    let report = value(cli(f, ["configure", f.file, "--proposal", p, "--json"]))
    value(cli(f, ["configure", f.file, "--proposal", p, "--apply", "--expect", report.previewId, "--json"]))
    expect(fs.readFileSync(path.join(nativeRoot, "auth.json"), "utf8")).toBe("DO NOT READ OR DELETE")
    expect(fs.existsSync(path.join(nativeRoot, "settings.json"))).toBe(false)
    value(cli(f, ["apply", f.file, "dev", "pi", "strict", "--json"]))
    delete config.profiles.dev
    fs.writeFileSync(p, JSON.stringify(config))
    report = value(cli(f, ["configure", f.file, "--proposal", p, "--json"]))
    value(cli(f, ["configure", f.file, "--proposal", p, "--apply", "--expect", report.previewId, "--json"]))
    expect(fs.readFileSync(path.join(nativeRoot, "sessions/keep"), "utf8")).toBe("KEEP")
    expect(fs.existsSync(path.join(f.root, "authored/alpha/SKILL.md"))).toBe(true)
    expect(fs.existsSync(path.join(nativeRoot, "settings.json"))).toBe(false)
  })

  test("adding a harness preserves unrelated drifted Pi state; actual Pi settings edits still refuse drift", () => {
    const f = fixture()
    native(f, "console.log('pi')")
    f.data.profiles.dev.agents = { pi: "strict" }; f.save()
    value(cli(f, ["apply", f.file, "dev", "pi", "strict", "--json"]))
    const settings = path.join(f.data.stateRoot, "profiles/dev/pi/native/settings.json")
    const changed = JSON.stringify({ ...JSON.parse(fs.readFileSync(settings, "utf8")), defaultModel: "keep-native-choice" })
    fs.writeFileSync(settings, changed)
    const script = path.join(f.root, "native-claude.mjs"); fs.writeFileSync(script, "console.log('claude')")
    const config = structuredClone(f.data)
    config.targets.claude = { executable: process.execPath, prefixArgs: [script], env: [] }
    delete config.profiles.dev.agents
    const proposal = path.join(f.root, "proposal.json"); fs.writeFileSync(proposal, JSON.stringify(config))
    let report = value(cli(f, ["configure", f.file, "--proposal", proposal, "--json"]))
    value(cli(f, ["configure", f.file, "--proposal", proposal, "--apply", "--expect", report.previewId, "--json"]))
    expect(fs.readFileSync(settings, "utf8")).toBe(changed)
    const launch = cli(f, ["dev", "claude"])
    expect(launch.code, launch.err).toBe(0)
    expect(launch.out.trim()).toBe("claude")
    const saved = fs.readFileSync(f.file, "utf8")
    config.profiles.dev.settings = { pi: { defaultModel: "a-real-profile-edit" } }
    fs.writeFileSync(proposal, JSON.stringify(config))
    report = value(cli(f, ["configure", f.file, "--proposal", proposal, "--json"]))
    const refused = cli(f, ["configure", f.file, "--proposal", proposal, "--apply", "--expect", report.previewId])
    expect(refused.err).toContain("VIEW_DRIFT")
    expect(fs.readFileSync(settings, "utf8")).toBe(changed)
    expect(fs.readFileSync(f.file, "utf8")).toBe(saved)
  })

  test("alias-only configuration keeps an active OMP generation", async () => {
    const f = fixture()
    f.data.version = 2
    f.data.base = []
    f.data.profiles.dev.add = []
    native(f, `
      if (process.argv.includes("--version")) console.log("19.6.1")
      else {
        console.log("OMP fixture ready")
        await new Response(Bun.stdin.stream()).text()
      }
    `, "omp")
    const applied = value(cli(f, ["apply", f.file, "dev", "omp", "degraded", "--json"]))
    const overlay = path.join(applied.generation, "hprof-omp.yml")
    const content = fs.readFileSync(overlay, "utf8")
    const running = start(["run", f.file, "dev", "omp", "degraded", "--"])
    try {
      await running.waitFor("OMP fixture ready")
      const proposal = path.join(f.root, "aliases.json")
      const data = structuredClone(f.data)
      data.profiles.dev.aliases = ["dev-routing"]
      fs.writeFileSync(proposal, JSON.stringify(data))
      const report = value(cli(f, ["configure", f.file, "--proposal", proposal, "--json"]))
      value(cli(f, ["configure", f.file, "--proposal", proposal, "--apply", "--expect", report.previewId, "--json"]))
      expect(fs.readFileSync(overlay, "utf8")).toBe(content)
      expect(JSON.parse(fs.readFileSync(f.file, "utf8")).profiles.dev.aliases).toEqual(["dev-routing"])
    } finally {
      running.child.stdin.end()
      await running.finished()
    }
  })

  test("alias collisions and unknown agent modes fail validation", () => {
    const f = fixture()
    f.data.profiles.dev.aliases = ["dev"]
    expect(Result.isFailure(validateManifestData(f.data))).toBe(true)
    f.data.profiles.dev.aliases = ["ui-review"]
    f.data.profiles.second = { ...f.data.profiles.dev }
    expect(Result.isFailure(validateManifestData(f.data))).toBe(true)
    delete f.data.profiles.second
    f.data.profiles.dev.agents = { unknown: "strict" }
    expect(Result.isFailure(validateManifestData(f.data))).toBe(true)
  })

  test("limited named harnesses launch by default with a warning; the old opt-in flag remains compatible", () => {
    const f = fixture()
    native(f, "console.log('ok')", "codex")
    const p = value(cli(f, ["register", f.file, "--json"]))
    value(cli(f, ["register", f.file, "--apply", "--expect", p.previewId, "--json"]))
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code, launched.err).toBe(0)
    expect(launched.out.trim()).toBe("ok")
    expect(launched.err).toContain("CURATION_LIMITED")
    expect(cli(f, ["dev", "codex", "--allow-degraded"]).code).toBe(0)
  })

  test("interrupted two-file transaction retains exact recovery bytes and prevents a blind retry", async () => {
    const f = fixture()
    const first = path.join(f.root, "first.json"), second = path.join(f.root, "second.json")
    fs.writeFileSync(first, "original-first"); fs.writeFileSync(second, "original-second")
    const changes = [{ file: first, before: "original-first", after: "new-first" }, { file: second, before: "original-second", after: "new-second" }]
    const failRename = Layer.effect(FileSystem.FileSystem, Effect.gen(function*() {
      const real = yield* FileSystem.FileSystem
      return { ...real, rename: (a: string, b: string) => b === second ? Effect.die("simulated crash") : real.rename(a, b) }
    })).pipe(Layer.provide(BunServices.layer))
    await Effect.runPromiseExit(commitChanges(first, changes).pipe(Effect.provide(failRename)))
    expect(fs.readFileSync(first, "utf8")).toBe("new-first")
    expect(fs.readFileSync(second, "utf8")).toBe("original-second")
    const journal = JSON.parse(fs.readFileSync(`${first}.hprof-transaction.json`, "utf8"))
    expect(journal.changes).toEqual(changes)
    const outcome = await Effect.runPromise(commitChanges(first, changes).pipe(Effect.result, Effect.provide(BunServices.layer)))
    expect(Result.isFailure(outcome)).toBe(true)
    expect(fs.readFileSync(second, "utf8")).toBe("original-second")
  })

  test("bounded stale-writer property: broken variant fails, guarded implementation preserves replacements", async () => {
    const f = fixture()
    const file = path.join(f.root, "bound.json")
    const states = ["approved", "external", null] as const
    // Counterexample first: an unconditional rename overwrites the external state.
    const brokenPreserves = states.every((current) => current === "approved" || "next" === String(current))
    expect(brokenPreserves).toBe(false)
    // Checked at these three file states, one hprof writer, no adversarial OS race between check/rename.
    for (const state of states) {
      if (state === null) { if (fs.existsSync(file)) fs.unlinkSync(file) } else fs.writeFileSync(file, state)
      const outcome = await Effect.runPromise(commitChanges(file, [{ file, before: "approved", after: "next" }]).pipe(Effect.result, Effect.provide(BunServices.layer)))
      if (state === "approved") { expect(Result.isSuccess(outcome)).toBe(true); expect(fs.readFileSync(file, "utf8")).toBe("next") }
      else { expect(Result.isFailure(outcome)).toBe(true); expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null).toBe(state) }
    }
  })
})
