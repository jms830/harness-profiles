// SKILL.md containment, path-rich diagnostics and resilient inventory
// (an invalid bundle must not break unrelated profiles; selecting it still fails).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as path from "node:path"
import { loadManifest } from "../../../src/domain/manifest.ts"
import { planProfile } from "../../../src/domain/plan.ts"
import { inventory, readSkill, resolveProfile, scanInventory } from "../../../src/domain/skills.ts"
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

/** A bundle under `manual/<entry>` whose SKILL.md links to a skill named `name` outside every source. */
const escaping = (f: ReturnType<typeof fixture>, entry: string, name = entry) => {
  const outside = f.skill(`elsewhere/${entry}`, name)
  const bundle = path.join(f.root, "manual", entry)
  fs.mkdirSync(bundle)
  fs.symlinkSync(path.relative(bundle, path.join(outside, "SKILL.md")), path.join(bundle, "SKILL.md"))
  return { bundle, target: path.join(outside, "SKILL.md") }
}
const resolveIds = async (file: string, profile = "dev") =>
  (await run(Effect.flatMap(loadManifest(file), (m) => resolveProfile(m, profile)))).selected.map((s) => s.id)
const resolveFailure = (file: string, profile = "dev") =>
  codeAndMessage(Effect.flatMap(loadManifest(file), (m) => resolveProfile(m, profile)))
const scan = (file: string) => run(Effect.flatMap(loadManifest(file), scanInventory))

describe("resilient inventory: skip invalid bundles, fail when selected", () => {
  test("an unrelated invalid bundle does not block resolution or planning and is reported once", async () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await run(Effect.flatMap(loadManifest(f.file), (m) => planProfile(m, "dev")))).selected.map((s) => s.id)).toEqual(["alpha", "gamma"])
    const report = await scan(f.file)
    expect(report.candidates.map((c) => c.name)).toEqual(["alpha", "gamma", "beta"])
    expect(report.invalid.map((i) => ({ source: i.source, relative: i.relative, path: i.path, code: i.error.code }))).toEqual([
      { source: "manual", relative: "linked", path: bundle, code: "SKILL_ESCAPES_BUNDLE" }
    ])
    expect(report.invalid[0]!.error.message).toContain(target)
    expect((await run(Effect.flatMap(loadManifest(f.file), inventory))).map((c) => c.name)).toEqual(["alpha", "gamma", "beta"])
  })

  test("selecting an invalid bundle by add, base or binding fails with its precise error; exclude avoids it", async () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    f.data.profiles.dev.add = ["gamma", "linked"]; f.save()
    let failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_ESCAPES_BUNDLE")
    expect(failed.message).toContain(bundle); expect(failed.message).toContain(target)
    f.data.profiles.dev.add = ["gamma"]; f.data.base = ["alpha", "beta", "linked"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_ESCAPES_BUNDLE")
    f.data.profiles.dev.exclude = ["beta", "linked"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    f.data.profiles.dev.exclude = ["beta"]; f.data.bindings.linked = { source: "manual", path: "linked" }; f.save()
    failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_ESCAPES_BUNDLE")
    expect(failed.message).toContain(target)
  })

  test("a broken SKILL.md symlink is reported, not silently ignored, and fails when selected", async () => {
    const f = fixture()
    const bundle = path.join(f.root, "manual/dangling")
    fs.mkdirSync(bundle)
    fs.symlinkSync("missing/SKILL.md", path.join(bundle, "SKILL.md"))
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.error.code])).toEqual([["dangling", "SKILL_UNREADABLE"]])
    f.data.profiles.dev.add = ["gamma", "dangling"]; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_UNREADABLE")
    expect(failed.message).toContain(bundle)
  })

  test("symlinked bundle directories: a source root link is followed; an entry escaping its root is skipped, and fails if selected", async () => {
    const f = fixture()
    const real = f.skill("elsewhere/linked-root", "linked-root")
    fs.symlinkSync(real, path.join(f.root, "linked-root-source"), "dir")
    f.data.sources["linked-root"] = { origin: "manual", owner: "user", root: path.join(f.root, "linked-root-source") }
    f.data.profiles.dev.add = ["gamma", "linked-root"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma", "linked-root"])
    f.data.profiles.dev.add = ["gamma"]; f.save()
    fs.symlinkSync(path.join(f.root, "drafts/draft"), path.join(f.root, "manual/escape"), "dir")
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["manual", "escape", "RESOURCE_UNSAFE"]])
    // The draft stays ungrantable through the escaping link, by entry name or by its native name.
    for (const id of ["escape", "draft"]) {
      f.data.profiles.dev.add = ["gamma", id]; f.save()
      expect((await resolveFailure(f.file)).code).toBe("RESOURCE_UNSAFE")
    }
  })

  test("duplicate names: an invalid claimant never silently re-points a name-only selection", async () => {
    const f = fixture()
    // Same native name as the valid authored/alpha (directory and frontmatter agree).
    const { bundle } = escaping(f, "alpha")
    let failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: alpha; /)
    expect(failed.message).toContain(bundle)
    expect(failed.message).toContain("SKILL_ESCAPES_BUNDLE")
    // An explicit binding chooses the valid bundle.
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    // A frontmatter-only claim (different directory name) is also caught.
    escaping(f, "odd-dir", "gamma")
    failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: gamma; /)
    expect(failed.message).toContain(path.join(f.root, "manual/odd-dir"))
  })

  test("duplicate names: the only claimant being invalid fails with its error, not SKILL_MISSING", async () => {
    const f = fixture()
    const { target } = escaping(f, "solo-dir", "solo")
    f.data.profiles.dev.add = ["gamma", "solo"]; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_ESCAPES_BUNDLE")
    expect(failed.message).toContain(target)
  })

  test("an invalid source-root bundle is skipped like an entry and fails when bound", async () => {
    const f = fixture()
    const { bundle } = escaping(f, "rooted")
    f.data.sources.rooted = { origin: "managed", owner: "external-installer", root: bundle }
    f.data.sources.manual.root = path.join(f.root, "manual-only"); fs.mkdirSync(f.data.sources.manual.root)
    fs.renameSync(path.join(f.root, "manual/beta"), path.join(f.root, "manual-only/beta"))
    f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["rooted", ".", "SKILL_ESCAPES_BUNDLE"]])
    f.data.bindings.rooted = { source: "rooted", path: "." }; f.data.base = ["alpha", "beta", "rooted"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_ESCAPES_BUNDLE")
  })
})
