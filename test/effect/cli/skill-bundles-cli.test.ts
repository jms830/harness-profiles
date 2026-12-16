// CLI surface of resilient inventory: an unrelated invalid bundle is a warning
// on launch (stderr, existing `hprof: warning[CODE]` channel); a selected one fails.
import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as path from "node:path"
import { fixture } from "../domain/fixture.ts"
import { main, native } from "../launch/helpers.ts"

const cli = (f: ReturnType<typeof fixture>, args: string[]) => {
  const r = Bun.spawnSync([process.execPath, main, ...args], {
    cwd: f.root,
    env: { ...process.env, HPROF_HOST: "test-workspace", HPROF_CONFIG: path.join(f.root, "registered.json") },
    stdin: "ignore", stdout: "pipe", stderr: "pipe"
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
const value = (r: ReturnType<typeof cli>) => { expect(r.code, r.err).toBe(0); return JSON.parse(r.out) }

/** `manual/<entry>` whose SKILL.md links outside its bundle. */
const escaping = (f: ReturnType<typeof fixture>, entry: string) => {
  const outside = f.skill(`elsewhere/${entry}`, entry)
  const bundle = path.join(f.root, "manual", entry)
  fs.mkdirSync(bundle)
  fs.symlinkSync(path.relative(bundle, path.join(outside, "SKILL.md")), path.join(bundle, "SKILL.md"))
  return { bundle, target: path.join(outside, "SKILL.md") }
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
    register(f)
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code, launched.err).toBe(0)
    expect(launched.out.trim()).toBe("ok")
    expect(launched.err).toContain(
      `hprof: warning[SKILL_BUNDLE_SKIPPED]: skipped invalid skill bundle ${bundle} (source manual): SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`
    )
  })

  test("a selected invalid bundle fails the launch with the precise error before the native starts", () => {
    const f = fixture()
    native(f, "console.log('should not start')", "codex")
    const { bundle, target } = escaping(f, "linked")
    register(f)
    f.data.profiles.dev.add = ["gamma", "linked"]; f.save()
    const launched = cli(f, ["dev", "codex"])
    expect(launched.code).toBe(1)
    expect(launched.out).not.toContain("should not start")
    expect(launched.err).toContain(`hprof: error[SKILL_ESCAPES_BUNDLE]: SKILL.md escapes bundle ${bundle}: resolves to ${target}\n`)
    expect(launched.err).not.toContain("SKILL_BUNDLE_SKIPPED")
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
