// SKILL.md containment, path-rich diagnostics and resilient inventory
// (an invalid bundle must not break unrelated profiles; selecting it still fails).
import { describe, expect, test } from "bun:test"
import { BunFileSystem } from "@effect/platform-bun"
import { Effect, FileSystem, Layer } from "effect"
import { systemError } from "effect/PlatformError"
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
    // The link text as the platform reads it back (Windows stores separators as backslashes).
    expect(message).toContain(path.normalize("../../nowhere/SKILL.md"))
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
/** Explicit bindings for the fixture's grants, as a real configuration declares them. */
const bindAll = (f: ReturnType<typeof fixture>) => {
  f.data.bindings.alpha = { source: "authored", path: "alpha" }
  f.data.bindings.beta = { source: "manual", path: "beta" }
  f.data.bindings.gamma = { source: "managed", path: "gamma" }
  f.save()
}
const resolveIds = async (file: string, profile = "dev") =>
  (await run(Effect.flatMap(loadManifest(file), (m) => resolveProfile(m, profile)))).selected.map((s) => s.id)
const resolveFailure = (file: string, profile = "dev") =>
  codeAndMessage(Effect.flatMap(loadManifest(file), (m) => resolveProfile(m, profile)))
const scan = (file: string) => run(Effect.flatMap(loadManifest(file), scanInventory))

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
/** Real FIFOs need a POSIX `mkfifo`; Windows has neither. */
const fifoSupported = process.platform !== "win32" && Bun.which("mkfifo") !== null

describe("resilient inventory: skip invalid bundles; name-only selection fails while any is skipped", () => {
  test("an unrelated invalid bundle never blocks explicitly bound selections, and is reported", async () => {
    const f = fixture(); bindAll(f)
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

  test("while any invalid bundle is skipped, a name-only selection fails SKILL_AMBIGUOUS naming each bundle, its diagnostic and target", async () => {
    const f = fixture()
    const { bundle, target } = escaping(f, "linked")
    const odd = path.join(f.root, "manual/odd"); fs.mkdirSync(odd); f.write("manual/odd/SKILL.md", "# no metadata\n")
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_AMBIGUOUS")
    expect(failed.message).toMatch(/^ambiguous skill: alpha; skipped invalid bundle\(s\) may claim this name: /)
    expect(failed.message).toContain(`${bundle} [SKILL_ESCAPES_BUNDLE: SKILL.md escapes bundle ${bundle}: resolves to ${target}]`)
    expect(failed.message).toContain(`${odd} [SKILL_FRONTMATTER: malformed skill frontmatter delimiters (${path.join(odd, "SKILL.md")})]`)
    expect(failed.message).toMatch(/add explicit binding$/)
    // The same selections resolve once bound explicitly; with no invalid bundle, names resolve again.
    bindAll(f)
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    for (const key of ["alpha", "beta", "gamma"]) delete f.data.bindings[key]
    f.save(); fs.rmSync(bundle, { recursive: true }); fs.rmSync(odd, { recursive: true })
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  })

  test("selecting an invalid bundle explicitly fails with its own precise error; by name it is ambiguous; exclude avoids it", async () => {
    const f = fixture(); bindAll(f)
    const { bundle, target } = escaping(f, "linked")
    f.data.profiles.dev.add = ["gamma", "linked"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_AMBIGUOUS")
    f.data.bindings.linked = { source: "manual", path: "linked" }; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed).toEqual({ code: "SKILL_ESCAPES_BUNDLE", message: `SKILL.md escapes bundle ${bundle}: resolves to ${target}` })
    f.data.profiles.dev.add = ["gamma"]; f.data.base = ["alpha", "beta", "linked"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_ESCAPES_BUNDLE")
    f.data.profiles.dev.exclude = ["beta", "linked"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  })

  test("a broken SKILL.md symlink is reported, not silently ignored, and fails when bound", async () => {
    const f = fixture(); bindAll(f)
    const bundle = path.join(f.root, "manual/dangling")
    fs.mkdirSync(bundle)
    fs.symlinkSync("missing/SKILL.md", path.join(bundle, "SKILL.md"))
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.error.code])).toEqual([["dangling", "SKILL_UNREADABLE"]])
    f.data.bindings.dangling = { source: "manual", path: "dangling" }; f.data.profiles.dev.add = ["gamma", "dangling"]; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("SKILL_UNREADABLE")
    expect(failed.message).toContain(bundle)
  })

  test("symlinked bundle directories: a source root link is followed; an entry escaping its root is skipped and never grantable", async () => {
    const f = fixture()
    const real = f.skill("elsewhere/linked-root", "linked-root")
    fs.symlinkSync(real, path.join(f.root, "linked-root-source"), "dir")
    f.data.sources["linked-root"] = { origin: "manual", owner: "user", root: path.join(f.root, "linked-root-source") }
    f.data.profiles.dev.add = ["gamma", "linked-root"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma", "linked-root"])
    f.data.profiles.dev.add = ["gamma"]; bindAll(f)
    const link = path.join(f.root, "manual/escape")
    fs.symlinkSync(path.join(f.root, "drafts/draft"), link, "dir")
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["manual", "escape", "RESOURCE_UNSAFE"]])
    // Bound explicitly, the escape names its entry and resolved target; by name it is ambiguous.
    f.data.bindings.escape = { source: "manual", path: "escape" }; f.data.profiles.dev.add = ["gamma", "escape"]; f.save()
    const failed = await resolveFailure(f.file)
    expect(failed.code).toBe("RESOURCE_UNSAFE")
    expect(failed.message).toBe(`resource escapes canonical root: ${link} resolves to ${path.join(f.root, "drafts/draft")}`)
    f.data.profiles.dev.add = ["gamma", "draft"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_AMBIGUOUS")
  })

  test("an invalid source-root bundle is skipped like an entry and fails when bound", async () => {
    const f = fixture()
    const { bundle } = escaping(f, "rooted")
    f.data.sources.rooted = { origin: "managed", owner: "external-installer", root: bundle }
    f.data.sources.manual.root = path.join(f.root, "manual-only"); fs.mkdirSync(f.data.sources.manual.root)
    fs.renameSync(path.join(f.root, "manual/beta"), path.join(f.root, "manual-only/beta"))
    bindAll(f); f.data.bindings.beta = { source: "manual", path: "beta" }; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    expect((await scan(f.file)).invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["rooted", ".", "SKILL_ESCAPES_BUNDLE"]])
    f.data.bindings.rooted = { source: "rooted", path: "." }; f.data.base = ["alpha", "beta", "rooted"]; f.save()
    expect((await resolveFailure(f.file)).code).toBe("SKILL_ESCAPES_BUNDLE")
  })

  test("a dangling root SKILL.md link is a warning; the catalog's children are still scanned and bindable", async () => {
    const f = fixture(); bindAll(f)
    const catalog = path.join(f.root, "catalog")
    f.skill("catalog/delta", "delta")
    fs.symlinkSync("gone/SKILL.md", path.join(catalog, "SKILL.md"))
    f.data.sources.catalog = { origin: "manual", owner: "user", root: catalog }
    f.data.bindings.delta = { source: "catalog", path: "delta" }
    f.data.profiles.dev.add = ["gamma", "delta"]; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "delta", "gamma"])
    const report = await scan(f.file)
    expect(report.invalid.map((i) => [i.source, i.relative, i.error.code])).toEqual([["catalog", ".", "SKILL_UNREADABLE"]])
    expect(report.candidates.map((c) => [c.source, c.relative, c.name])).toContainEqual(["catalog", "delta", "delta"])
  })
})

describe("ordinary files are not bundle candidates", () => {
  test("regular files (any name) and special files beside bundles are ignored silently; name-only selection still resolves", async () => {
    const f = fixture()
    fs.mkdirSync(path.join(f.root, "manual/notes")); fs.writeFileSync(path.join(f.root, "manual/notes/draft.txt"), "notes")
    fs.writeFileSync(path.join(f.root, "manual/draft.txt"), "notes")
    fs.writeFileSync(path.join(f.root, "authored/README"), "catalog readme")
    if (process.platform !== "win32") {
      // Names the resource path check refuses: they must still be ignored, not reported.
      fs.writeFileSync(path.join(f.root, "manual/bad name\u0001.txt"), "x")
      fs.writeFileSync(path.join(f.root, "manual/ "), "x")
    }
    if (fifoSupported) mkfifo(path.join(f.root, "manual/pipe"))
    const report = await scan(f.file)
    expect(report.invalid).toEqual([])
    expect(report.candidates.map((c) => c.name)).toEqual(["alpha", "gamma", "beta"])
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  })

  test("a symlink entry still goes through the existing rules", async () => {
    const f = fixture()
    const outside = f.skill("elsewhere/linked-dir", "linked-dir")
    fs.symlinkSync(outside, path.join(f.root, "manual/linked-dir"), "dir")
    expect((await scan(f.file)).invalid.map((i) => [i.relative, i.error.code])).toEqual([["linked-dir", "RESOURCE_UNSAFE"]])
  })
})

describe("invalid SKILL.md content is never read to guess a name", () => {
  test("an escaping SKILL.md target and an escaping directory link are only realpath-resolved, never stat'd, listed or read", async () => {
    const f = fixture()
    const { target } = escaping(f, "linked", "alpha")
    const outsideDir = f.skill("elsewhere/unapproved", "alpha")
    const link = path.join(f.root, "manual/escape-dir")
    fs.symlinkSync(outsideDir, link, "dir")
    const { calls, scanWith } = spying()
    const report = await scanWith(f.file)
    expect(report.invalid.map((i: any) => [i.relative, i.error.code])).toEqual([["escape-dir", "RESOURCE_UNSAFE"], ["linked", "SKILL_ESCAPES_BUNDLE"]])
    // realPath resolves (to detect the escape); lstat of the entry itself does not follow the link.
    const touched = calls.filter(([method, file]) =>
      method !== "realPath" && !(method === "lstat" && file === link) && (file === target || under(link, file) || under(outsideDir, file)))
    expect(touched).toEqual([])
  })

  test.skipIf(!fifoSupported)("special files are never opened: a FIFO SKILL.md (escaping, internal or behind a directory link) cannot stall the scan", async () => {
    const f = fixture(); bindAll(f)
    fs.mkdirSync(path.join(f.root, "elsewhere"))
    const fifo = path.join(f.root, "elsewhere/fifo.md"); mkfifo(fifo)
    const escapingBundle = path.join(f.root, "manual/to-fifo"); fs.mkdirSync(escapingBundle)
    fs.symlinkSync(fifo, path.join(escapingBundle, "SKILL.md"))
    const internalBundle = path.join(f.root, "manual/inner-fifo"); fs.mkdirSync(internalBundle)
    const internalFifo = path.join(internalBundle, "SKILL.md"); mkfifo(internalFifo)
    fs.mkdirSync(path.join(f.root, "elsewhere/fifo-dir")); mkfifo(path.join(f.root, "elsewhere/fifo-dir/SKILL.md"))
    fs.symlinkSync(path.join(f.root, "elsewhere/fifo-dir"), path.join(f.root, "manual/to-fifo-dir"), "dir")
    const { calls, scanWith } = spying()
    const report = await scanWith(f.file)
    expect(report.invalid.map((i: any) => [i.relative, i.error.code])).toEqual([
      ["inner-fifo", "SKILL_UNREADABLE"], ["to-fifo", "SKILL_ESCAPES_BUNDLE"], ["to-fifo-dir", "RESOURCE_UNSAFE"]
    ])
    expect(report.invalid[0]!.error.message).toContain("not a regular file")
    expect(calls.filter(([method, file]) => (method === "readFile" || method === "open") && (file === internalFifo || file === fifo))).toEqual([])
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
  }, 10_000)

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
    // A read failure (injected through the FileSystem service; portable to Windows) names both too.
    fs.writeFileSync(target, SKILL("internal"))
    const denying = Layer.effect(FileSystem.FileSystem, Effect.gen(function*() {
      const real = yield* FileSystem.FileSystem
      return {
        ...real,
        readFile: (file: string) =>
          file === target ? Effect.fail(systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readFile", pathOrDescriptor: file })) : real.readFile(file)
      }
    })).pipe(Layer.provide(BunFileSystem.layer))
    const denied: any = await Effect.runPromise(Effect.flip(readSkill(bundle)).pipe(Effect.provide(denying)) as Effect.Effect<any, never>)
    expect(denied.code).toBe("SKILL_UNREADABLE")
    expect(denied.message).toBe(`SKILL.md in bundle ${bundle} cannot be read (PermissionDenied) (${path.join(bundle, "SKILL.md")} -> ${target})`)
  })
})

describe("skipped bundles travel with the selection", () => {
  test("resolution and plan carry the skips of the inventory they selected from; the plan id is unchanged", async () => {
    const f = fixture(); bindAll(f)
    const { bundle } = escaping(f, "linked")
    const resolution = await run(Effect.flatMap(loadManifest(f.file), (m) => resolveProfile(m, "dev")))
    expect(resolution.skipped?.map((s) => [s.source, s.relative, s.path, s.code])).toEqual([["manual", "linked", bundle, "SKILL_ESCAPES_BUNDLE"]])
    const clean = fixture()
    expect("skipped" in (await run(Effect.flatMap(loadManifest(clean.file), (m) => resolveProfile(m, "dev"))))).toBe(false)
    const plan = (file: string) => run(Effect.flatMap(loadManifest(file), (m) => planProfile(m, "dev")))
    const withSkipped = await plan(f.file)
    expect(withSkipped.skipped?.map((s) => s.code)).toEqual(["SKILL_ESCAPES_BUNDLE"])
    fs.rmSync(bundle, { recursive: true })
    const without = await plan(f.file)
    expect(without.skipped).toBeUndefined()
    expect(without.id).toBe(withSkipped.id)
  })

  test("resolveProfile can resolve against one supplied inventory, reporting exactly its skips without rescanning", async () => {
    const f = fixture(); bindAll(f)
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
