// SKILL.md containment, path-rich diagnostics and resilient inventory
// (an invalid bundle must not break unrelated profiles; selecting it still fails).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as path from "node:path"
import { loadManifest } from "../../../src/domain/manifest.ts"
import { readSkill } from "../../../src/domain/skills.ts"
import { failure, fixture, run } from "./fixture.ts"

const SKILL = (name: string) => `---\nname: ${name}\ndescription: Fixture skill for public tests.\n---\n# Fixture\n`
const codeAndMessage = async (effect: Effect.Effect<unknown, any, any>) => {
  const error = await failure(effect)
  expect(error).not.toBe("success")
  return { code: (error as any).code as string, message: (error as any).message as string }
}

describe("readSkill diagnostics and SKILL.md containment", () => {
  test("an external SKILL.md symlink is rejected, naming the bundle and the resolved target", async () => {
    const f = fixture()
    const outside = f.skill("elsewhere/shared", "shared")
    const bundle = path.join(f.root, "manual/linked")
    fs.mkdirSync(bundle)
    fs.symlinkSync(path.relative(bundle, path.join(outside, "SKILL.md")), path.join(bundle, "SKILL.md"))
    const { code, message } = await codeAndMessage(readSkill(bundle))
    expect(code).toBe("SKILL_ESCAPES_BUNDLE")
    expect(message).toContain(bundle)
    expect(message).toContain(path.join(outside, "SKILL.md"))
  })

  test("an internal SKILL.md symlink is accepted", async () => {
    const f = fixture()
    const bundle = path.join(f.root, "manual/internal")
    fs.mkdirSync(path.join(bundle, "docs"), { recursive: true })
    fs.writeFileSync(path.join(bundle, "docs/body.md"), SKILL("internal"))
    fs.symlinkSync("docs/body.md", path.join(bundle, "SKILL.md"))
    expect((await run(readSkill(bundle))).name).toBe("internal")
  })

  test("a symlinked bundle directory with an internal SKILL.md is accepted when read through the link", async () => {
    const f = fixture()
    const target = f.skill("elsewhere/real", "real")
    const link = path.join(f.root, "manual/real-link")
    fs.symlinkSync(target, link, "dir")
    const skill = await run(readSkill(link))
    expect(skill.name).toBe("real")
  })

  test("a broken SKILL.md symlink names the bundle and the dangling link", async () => {
    const f = fixture()
    const bundle = path.join(f.root, "manual/dangling")
    fs.mkdirSync(bundle)
    fs.symlinkSync("../../nowhere/SKILL.md", path.join(bundle, "SKILL.md"))
    const { code, message } = await codeAndMessage(readSkill(bundle))
    expect(code).toBe("SKILL_UNREADABLE")
    expect(message).toContain(bundle)
    expect(message).toContain("../../nowhere/SKILL.md")
  })

  test("frontmatter, name and description failures name the SKILL.md they read", async () => {
    const f = fixture()
    const file = path.join(f.root, "authored/alpha/SKILL.md")
    for (const [body, expected] of [
      ["# no metadata", "SKILL_FRONTMATTER"],
      ["---\nname: Not Safe\ndescription: ok\n---\n", "SKILL_NAME"],
      ["---\nname: alpha\ndescription: \"\"\n---\n", "SKILL_DESCRIPTION"]
    ] as const) {
      f.write("authored/alpha/SKILL.md", body)
      const { code, message } = await codeAndMessage(readSkill(path.dirname(file)))
      expect(code).toBe(expected)
      expect(message).toContain(file)
    }
  })

  test("the manifest still loads for these fixtures", async () => {
    const f = fixture()
    expect((await run(loadManifest(f.file))).data.base).toEqual(["alpha", "beta"])
  })
})
