// CLI surface of resilient inventory: an unrelated invalid bundle is a warning
// on launch (stderr, existing `hprof: warning[CODE]` channel) for explicitly bound
// selections; a selected one fails, and while one is skipped name-only selection fails.
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { fixture } from "../domain/fixture.ts"
import { main, native } from "../launch/helpers.ts"
import { available, environment, hostFixture } from "../t3/host-fixture.ts"

const cli = (f: ReturnType<typeof fixture>, args: string[]) => {
  const r = Bun.spawnSync([process.execPath, main, ...args], {
    cwd: f.root,
    env: { ...process.env, HPROF_HOST: "test-workspace", HPROF_CONFIG: path.join(f.root, "registered.json") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe"
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
const occurrences = (text: string, needle: string) => text.split(needle).length - 1
const value = (r: ReturnType<typeof cli>) => { expect(r.code, r.err).toBe(0); return JSON.parse(r.out) }

/** `manual/<entry>` whose SKILL.md links outside its bundle. */
const escaping = (f: ReturnType<typeof fixture>, entry: string) => {
  const outside = f.skill(`elsewhere/${entry}`, entry)
  const bundle = path.join(f.root, "manual", entry)
  fs.mkdirSync(bundle)
  fs.symlinkSync(path.relative(bundle, path.join(outside, "SKILL.md")), path.join(bundle, "SKILL.md"))
  return { bundle, target: path.join(outside, "SKILL.md") }
}
/** Explicit bindings for the fixture's grants, as a real configuration declares them. */
const bindAll = (f: { data: any; save: () => void }) => {
  f.data.bindings.alpha = { source: "authored", path: "alpha" }
  f.data.bindings.beta = { source: "manual", path: "beta" }
  f.data.bindings.gamma = { source: "managed", path: "gamma" }
  f.save()
}
const register = (f: ReturnType<typeof fixture>) => {
  const p = value(cli(f, ["register", f.file, "--json"]))
  value(cli(f, ["register", f.file, "--apply", "--expect", p.previewId, "--json"]))
}

describe("launch with an invalid skill bundle", () => {
  test("an unselected invalid bundle is a warning and the launch proceeds", () => {
    const f = fixture()
    native(f, "console.log('ok')", "codex")
    const { bundle, target } = escaping(f, "linked")
    bindAll(f)
    register(f)
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code, launched.err).toBe(0)
    expect(launched.out.trim()).toBe("ok")
    expect(launched.err).toContain(
      `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual): SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`
    )
    expect(occurrences(launched.err, "SKILL_BUNDLE_SKIPPED")).toBe(1)
  })

  test("`hprof run` warns once on stderr and leaves native stdout intact", () => {
    const f = fixture()
    native(f, "console.log('ok')", "codex")
    const { bundle } = escaping(f, "linked")
    bindAll(f)
    const r = cli(f, ["run", f.file, "dev", "codex", "degraded", "--"])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toBe("ok\n")
    expect(occurrences(r.err, `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual)`)).toBe(1)
  })

  test("`hprof trial` warns once on stderr and leaves native stdout intact", () => {
    const f = fixture()
    native(f, "console.log(JSON.stringify({ ok: true }))")
    const { bundle } = escaping(f, "linked")
    bindAll(f)
    const r = cli(f, ["trial", f.file, "dev", "authored", "draft", "--"])
    expect(r.code, r.err).toBe(0)
    expect(JSON.parse(r.out)).toEqual({ ok: true })
    expect(r.err).toBe(`hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual): SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${path.join(f.root, "elsewhere/linked/SKILL.md")}\n`)
  })

  test("a selected invalid bundle fails the launch with the precise error before the native starts", () => {
    const f = fixture()
    native(f, "console.log('should not start')", "codex")
    const { bundle, target } = escaping(f, "linked")
    bindAll(f)
    register(f)
    f.data.bindings.linked = { source: "manual", path: "linked" }; f.data.profiles.dev.add = ["gamma", "linked"]; f.save()
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code).toBe(1)
    expect(launched.out).not.toContain("should not start")
    expect(launched.err).toContain(`hprof: error[SKILL_ESCAPES_BUNDLE]: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`)
    expect(launched.err).not.toContain("SKILL_BUNDLE_SKIPPED")
  })

  test("`hprof trial` reports the skips of the plan it launches, including a malformed sibling draft", () => {
    const f = fixture()
    native(f, "console.log(JSON.stringify({ ok: true }))")
    fs.mkdirSync(path.join(f.root, "drafts/broken"))
    fs.writeFileSync(path.join(f.root, "drafts/broken/SKILL.md"), "---\nname: broken\ndescription: [\n---\n")
    const r = cli(f, ["trial", f.file, "dev", "authored", "draft", "--"])
    expect(r.code, r.err).toBe(0)
    expect(JSON.parse(r.out)).toEqual({ ok: true })
    expect(occurrences(r.err, `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${path.join(f.root, "drafts/broken")}`)).toBe(1)
    expect(occurrences(r.err, "SKILL_BUNDLE_SKIPPED")).toBe(1)
  })

  test("no warning when every bundle is valid", () => {
    const f = fixture()
    native(f, "console.log('ok')", "codex")
    register(f)
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code, launched.err).toBe(0)
    expect(launched.err).not.toContain("SKILL_BUNDLE_SKIPPED")
  })
})

describe("validate and list report skipped invalid bundles", () => {
  test("validate lists invalid bundles (stderr warnings / JSON `skipped`) and still validates the rest", () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    bindAll(f)
    const human = cli(f, ["validate", f.file])
    expect(human.code, human.err).toBe(0)
    expect(human.out).toBe("valid: 1 profile(s) resolve; 1 invalid skill bundle(s) skipped (not selected)\n")
    expect(human.err).toBe(
      `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual): SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`
    )
    const json = cli(f, ["validate", f.file, "--json"])
    expect(json.code, json.err).toBe(0)
    expect(json.err.trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      { warning: { code: "SKILL_BUNDLE_SKIPPED", message: `skipped invalid skill bundle ${bundle} (source manual): SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}` } }
    ])
    expect(JSON.parse(json.out)).toEqual({
      valid: true,
      skipped: [{ source: "manual", relative: "linked", path: bundle, code: "SKILL_ESCAPES_BUNDLE", message: `SKILL.md escapes bundle ${bundle}: resolves to ${target}` }]
    })
    // Everything else is still validated: an unbound name now fails loudly while the bundle is skipped.
    f.data.profiles.dev.add = ["gamma", "missing"]; f.save()
    const broken = cli(f, ["validate", f.file])
    expect(broken.code).toBe(1)
    expect(broken.err).toContain("hprof: error[SKILL_AMBIGUOUS]: ambiguous skill: missing; skipped invalid bundle(s) may claim this name: ")
  })

  test("validate fails with the precise error when a profile selects an invalid bundle", () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    bindAll(f)
    f.data.bindings.linked = { source: "manual", path: "linked" }; f.data.base = ["alpha", "beta", "linked"]; f.save()
    const r = cli(f, ["validate", f.file])
    expect(r.code).toBe(1)
    expect(r.out).toBe("")
    expect(r.err).toBe(`hprof: error[SKILL_ESCAPES_BUNDLE]: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`)
  })

  test("while an invalid bundle is skipped, a name-only selection fails loudly, naming it; bound selections still validate", () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    const r = cli(f, ["validate", f.file])
    expect(r.code).toBe(1)
    expect(r.out).toBe("")
    expect(r.err).toBe(`hprof: error[SKILL_AMBIGUOUS]: ambiguous skill: alpha; skipped invalid bundle(s) may claim this name: ${bundle} [SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}]; fix them or add explicit binding\n`)
    bindAll(f)
    expect(cli(f, ["validate", f.file]).code).toBe(0)
  })

  test("validate output is unchanged when every bundle is valid", () => {
    const f = fixture()
    expect(cli(f, ["validate", f.file])).toEqual({ code: 0, out: "valid: 1 profile(s) resolve\n", err: "" })
    expect(JSON.parse(cli(f, ["validate", f.file, "--json"]).out)).toEqual({ valid: true })
  })

  test("list shows valid bundles and warns about skipped ones", () => {
    const f = fixture()
    const { bundle } = escaping(f, "linked")
    bindAll(f)
    const r = cli(f, ["list", f.file])
    expect(r.code, r.err).toBe(0)
    expect(r.out.split("\n").filter(Boolean).map((line) => line.split("\t")[0])).toEqual(["alpha", "gamma", "beta"])
    expect(r.err).toContain(`hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual)`)
    const json = cli(f, ["list", f.file, "--json"])
    expect(json.code, json.err).toBe(0)
    expect(JSON.parse(json.out).map((s: any) => s.name)).toEqual(["alpha", "gamma", "beta"])
    const warnings = json.err.trim().split("\n").map((line) => JSON.parse(line))
    expect(warnings.map((w: any) => w.warning.code)).toEqual(["SKILL_BUNDLE_SKIPPED"])
    expect(warnings[0].warning.message).toContain(bundle)
  })
})

describe.skipIf(!available)("T3 host with an invalid skill bundle (installed Pi 1.4.0)", () => {
  test("the host warns once on stderr; stdout stays the native JSONL protocol", () => {
    const f = hostFixture()
    const { bundle } = escaping(f, "linked")
    bindAll(f)
    const r = Bun.spawnSync([process.execPath, main, "t3-pi", "ui-expert", "pi", "--", "--mode", "rpc", "--no-session", "--offline", "--no-extensions", "--no-tools"], {
      cwd: f.caller, env: environment(f), stdin: "ignore", stdout: "pipe", stderr: "pipe"
    })
    const err = r.stderr.toString()
    expect(r.exitCode, err).toBe(0)
    for (const line of r.stdout.toString().split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow()
    expect(occurrences(err, `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual)`)).toBe(1)
  }, 60_000)
})
