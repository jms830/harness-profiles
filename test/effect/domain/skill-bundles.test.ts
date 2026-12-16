// SKILL.md containment, path-rich diagnostics and resilient inventory
// (an invalid bundle must not break unrelated profiles; selecting it still fails).
import { describe, expect, test } from "bun:test"
import { BunFileSystem } from "@effect/platform-bun"
import { Effect, FileSystem, Layer } from "effect"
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
    // The draft stays ungrantable through the escaping link: the entry name fails RESOURCE_UNSAFE,
    // and the rejected directory is never opened, so its native name is simply not approved.
    for (const [id, code] of [["escape", "RESOURCE_UNSAFE"], ["draft", "SKILL_MISSING"]] as const) {
      f.data.profiles.dev.add = ["gamma", id]; f.save()
      expect((await resolveFailure(f.file)).code).toBe(code)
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

/** Every FileSystem call with a string path argument, recorded as [method, path]. */
const spying = () => {
  const calls: Array<[string, string]> = []
  const layer = Layer.effect(FileSystem.FileSystem, Effect.gen(function*() {
    const real = yield* FileSystem.FileSystem
    return new Proxy(real, {
      get: (target, key, receiver) => {
        const value = Reflect.get(target, key, receiver)
        return typeof value === "function"
          ? (...args: Array<unknown>) => {
            for (const arg of args) if (typeof arg === "string") calls.push([String(key), arg])
            return value.apply(target, args)
          }
          : value
      }
    })
  })).pipe(Layer.provide(BunFileSystem.layer))
  const scanWith = (file: string) =>
    Effect.runPromise(Effect.flatMap(loadManifest(file), scanInventory).pipe(Effect.provide(layer)) as Effect.Effect<any, any>)
  return { calls, scanWith, layer }
}
const under = (root: string, file: string) => file === root || file.startsWith(`${root}${path.sep}`)
const mkfifo = (file: string) => expect(Bun.spawnSync(["mkfifo", file]).exitCode).toBe(0)

describe("review fixes: no reads through rejected paths, honest name claims", () => {
  test("a directory link escaping its source root is never opened, and its metadata claims nothing", async () => {
    const f = fixture()
    // An unapproved bundle whose native name is `alpha`, reached through an escaping directory link.
    const outside = f.skill("elsewhere/unapproved", "alpha")
    const link = path.join(f.root, "manual/escape-dir")
    fs.symlinkSync(outside, link, "dir")
    const { calls, scanWith } = spying()
    const report = await scanWith(f.file)
    expect(report.invalid.map((i: any) => [i.relative, i.error.code, i.claims])).toEqual([["escape-dir", "RESOURCE_UNSAFE", ["escape-dir"]]])
    // Only realPath may resolve the link (to detect the escape); nothing reads, lists or stats inside it.
    const touched = calls.filter(([method, file]) => method !== "realPath" && (under(link, file) || under(outside, file)))
    expect(touched).toEqual([])
    // A valid `alpha` grant is unaffected by the unapproved metadata.
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    f.data.profiles.dev.add = ["gamma", "escape-dir"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("RESOURCE_UNSAFE")
  })

  test("special files are never opened: a FIFO SKILL.md (escaping or internal) cannot stall the scan", async () => {
    const f = fixture()
    fs.mkdirSync(path.join(f.root, "elsewhere"))
    const fifo = path.join(f.root, "elsewhere/fifo.md"); mkfifo(fifo)
    const escapingBundle = path.join(f.root, "manual/to-fifo"); fs.mkdirSync(escapingBundle)
    fs.symlinkSync(fifo, path.join(escapingBundle, "SKILL.md"))
    const internalBundle = path.join(f.root, "manual/inner-fifo"); fs.mkdirSync(internalBundle)
    mkfifo(path.join(internalBundle, "SKILL.md"))
    const dirLink = path.join(f.root, "manual/to-fifo-dir")
    fs.mkdirSync(path.join(f.root, "elsewhere/fifo-dir")); mkfifo(path.join(f.root, "elsewhere/fifo-dir/SKILL.md"))
    fs.symlinkSync(path.join(f.root, "elsewhere/fifo-dir"), dirLink, "dir")
    const report = await scan(f.file)
    expect(report.invalid.map((i) => [i.relative, i.error.code])).toEqual([
      ["inner-fifo", "SKILL_UNREADABLE"], ["to-fifo", "SKILL_ESCAPES_BUNDLE"], ["to-fifo-dir", "RESOURCE_UNSAFE"]
    ])
    expect(report.invalid[0]!.error.message).toContain("not a regular file")
    // A FIFO's name claim is undeterminable: name-only selections with a candidate fail loudly, naming it.
    expect(report.invalid.map((i) => i.claim)).toEqual(["unknown", "unknown", "known"])
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toContain(internalBundle); expect(failed.message).toContain(escapingBundle)
    // Explicit bindings are unaffected by the uncertainty.
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.data.bindings.gamma = { source: "managed", path: "gamma" }; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  }, 10_000)

  test("a dangling root SKILL.md link is a warning; the catalog's children stay selectable", async () => {
    const f = fixture()
    const catalog = path.join(f.root, "catalog")
    f.skill("catalog/delta", "delta")
    fs.symlinkSync("gone/SKILL.md", path.join(catalog, "SKILL.md"))
    f.data.sources.catalog = { origin: "manual", owner: "user", root: catalog }
    f.data.profiles.dev.add = ["gamma", "delta"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "delta", "gamma"])
    const report = await scan(f.file)
    expect(report.invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["catalog", ".", "SKILL_UNREADABLE"]])
    expect(report.candidates.map((c) => [c.source, c.relative, c.name])).toContainEqual(["catalog", "delta", "delta"])
  })

  test("a readable native name wins over the directory name: invalid `alpha/` named `zeta` never blocks alpha", async () => {
    const f = fixture()
    escaping(f, "alpha", "zeta")
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => i.claims)).toEqual([["zeta"]])
    f.data.profiles.dev.add = ["gamma", "zeta"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_ESCAPES_BUNDLE")
    // Same for an internal bundle whose frontmatter parses but whose description is invalid.
    const g = fixture()
    fs.mkdirSync(path.join(g.root, "manual/alpha"))
    g.write("manual/alpha/SKILL.md", "---\nname: zeta\ndescription: \"\"\n---\n")
    expect(await resolveIds(g.file)).toEqual(["alpha", "gamma"])
  })

  test("a native name survives malformed YAML elsewhere in the frontmatter, so it still blocks a silent redirect", async () => {
    const f = fixture()
    const legacy = path.join(f.root, "manual/legacy")
    fs.mkdirSync(legacy)
    f.write("manual/legacy/SKILL.md", "---\nname: alpha\ndescription: Old copy\nmetadata: {broken: [\n---\n# Legacy\n")
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.error.code, i.claims])).toEqual([["legacy", "SKILL_FRONTMATTER", ["alpha"]]])
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: alpha; /)
    expect(failed.message).toContain(legacy)
  })

  test("diagnostics for an internal SKILL.md symlink name the bundle file and the resolved target", async () => {
    const f = fixture()
    const bundle = path.join(f.root, "manual/internal")
    fs.mkdirSync(path.join(bundle, "docs"), { recursive: true })
    const target = path.join(bundle, "docs/body.md")
    fs.symlinkSync("docs/body.md", path.join(bundle, "SKILL.md"))
    for (const [body, code] of [
      ["# no metadata", "SKILL_FRONTMATTER"],
      ["---\nname: Not Safe\ndescription: ok\n---\n", "SKILL_NAME"],
      ["---\nname: internal\ndescription: \"\"\n---\n", "SKILL_DESCRIPTION"]
    ] as const) {
      fs.writeFileSync(target, body)
      const { code: actual, message } = await codeAndMessage(readSkill(bundle))
      expect(actual).toBe(code)
      expect(message).toContain(path.join(bundle, "SKILL.md"))
      expect(message).toContain(target)
    }
    fs.writeFileSync(target, SKILL("internal")); fs.chmodSync(target, 0o000)
    try {
      const { code, message } = await codeAndMessage(readSkill(bundle))
      expect(code).toBe("SKILL_UNREADABLE")
      expect(message).toContain(bundle)
      expect(message).toContain(target)
    } finally { fs.chmodSync(target, 0o644) }
  })

  test("resolution carries the skipped bundles of the inventory it selected from", async () => {
    const f = fixture()
    const { bundle } = escaping(f, "linked")
    const resolution = await run(Effect.flatMap(loadManifest(f.file), (m) => resolveProfile(m, "dev")))
    expect(resolution.skipped?.map((s) => [s.source, s.relative, s.path, s.code])).toEqual([["manual", "linked", bundle, "SKILL_ESCAPES_BUNDLE"]])
    const clean = fixture()
    expect("skipped" in (await run(Effect.flatMap(loadManifest(clean.file), (m) => resolveProfile(m, "dev"))))).toBe(false)
    // Plans carry them too, without changing the plan id.
    const plan = (file: string) => run(Effect.flatMap(loadManifest(file), (m) => planProfile(m, "dev")))
    const withSkipped = await plan(f.file)
    expect(withSkipped.skipped?.map((s) => s.code)).toEqual(["SKILL_ESCAPES_BUNDLE"])
    fs.rmSync(bundle, { recursive: true })
    const without = await plan(f.file)
    expect(without.skipped).toBeUndefined()
    expect(without.id).toBe(withSkipped.id)
  })
})

describe("review round 2: claims from YAML nodes, bounded safe reads, unknown claims fail loudly", () => {
  test("an indented, valid top-level name survives malformed YAML elsewhere (recovered from YAML nodes)", async () => {
    const f = fixture()
    const legacy = path.join(f.root, "manual/legacy"); fs.mkdirSync(legacy)
    f.write("manual/legacy/SKILL.md", "---\n  name: alpha\n  description: Old copy\n  metadata: {broken: [\n---\n# Legacy\n")
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.claim, i.claims])).toEqual([["legacy", "known", ["alpha"]]])
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: alpha; /)
    expect(failed.message).toContain(legacy)
  })

  test("an escaping SKILL.md with a long body still claims its name (bounded frontmatter prefix, not a whole-file cutoff)", async () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "legacy", "alpha")
    fs.appendFileSync(target, "x".repeat(600 * 1024))
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.claim, i.claims])).toEqual([["legacy", "known", ["alpha"]]])
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toContain(bundle)
  })

  test("the claim read of an escaping SKILL.md never goes through FileSystem.readFile", async () => {
    const f = fixture()
    const { target } = escaping(f, "legacy", "zeta")
    const { calls, scanWith } = spying()
    const report = await scanWith(f.file)
    expect(report.invalid.map((i: any) => [i.claim, i.claims])).toEqual([["known", ["zeta"]]])
    expect(calls.filter(([method, file]) => method !== "realPath" && method !== "stat" && file === target)).toEqual([])
  })

  test("an undeterminable claim fails every name-only selection that has another candidate, naming the bundle", async () => {
    const f = fixture()
    // No frontmatter at all, and an unterminated fence: neither has a determinable name.
    const odd = path.join(f.root, "manual/odd"); fs.mkdirSync(odd)
    f.write("manual/odd/SKILL.md", "# no metadata\n")
    let report = await scan(f.file)
    expect(report.invalid.map((i) => [i.relative, i.claim, i.claims])).toEqual([["odd", "unknown", ["odd"]]])
    let failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: alpha; /)
    expect(failed.message).toContain(odd)
    expect(failed.message).toContain("undeterminable")
    f.write("manual/odd/SKILL.md", "---\nname: alpha\ndescription: never closed\n")
    report = await scan(f.file)
    expect(report.invalid.map((i) => i.claim)).toEqual(["unknown"])
    expect((await resolveFailure(f.file)).code).toBe("SKILL_AMBIGUOUS")
    // Without the uncertain bundle, the same profile resolves.
    fs.rmSync(odd, { recursive: true })
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  })

  test("selecting an escaping directory by entry name names the entry and its resolved target", async () => {
    const f = fixture()
    const outside = f.skill("elsewhere/real", "real")
    const link = path.join(f.root, "manual/escape-dir")
    fs.symlinkSync(outside, link, "dir")
    f.data.profiles.dev.add = ["gamma", "escape-dir"]; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("RESOURCE_UNSAFE")
    expect(failed.message).toMatch(/^resource escapes canonical root/)
    expect(failed.message).toContain(link)
    expect(failed.message).toContain(outside)
  })

  test("resolveProfile can resolve against one supplied inventory, reporting exactly its skips without rescanning", async () => {
    const f = fixture()
    escaping(f, "linked")
    const manifest = await run(loadManifest(f.file))
    const inventoryScan = await run(scanInventory(manifest))
    const { calls, layer } = spying()
    const resolution = await Effect.runPromise(resolveProfile(manifest, "dev", inventoryScan).pipe(Effect.provide(layer)) as Effect.Effect<any, any>)
    expect(resolution.selected.map((s: any) => s.id)).toEqual(["alpha", "gamma"])
    expect(resolution.skipped.map((s: any) => s.relative)).toEqual(["linked"])
    expect(calls.filter(([method]) => method === "readDirectory")).toEqual([])
  })
})
