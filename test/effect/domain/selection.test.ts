// Read-only parity cases ported from test/manifest.test.js and test/plan.test.js,
// exercised through the public domain seams (loadManifest/inventory/resolveProfile/planProfile).
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as path from "node:path"
import { loadManifest } from "../../../src/domain/manifest.ts"
import { capabilities, planProfile } from "../../../src/domain/plan.ts"
import { inventory, resolveProfile, scanInventory } from "../../../src/domain/skills.ts"
import { failure, fixture, run } from "./fixture.ts"

/** Old `hprof validate`: load + resolve every profile. */
const validateAll = (file: string) =>
  Effect.gen(function*() {
    const manifest = yield* loadManifest(file)
    for (const id of Object.keys(manifest.data.profiles)) yield* resolveProfile(manifest, id)
  })
const resolveIds = async (file: string, profile = "dev") =>
  (await run(Effect.flatMap(loadManifest(file), (m) => resolveProfile(m, profile)))).selected.map((s) => s.id)
const message = async (effect: Effect.Effect<unknown, any, any>) => {
  const error = await failure(effect)
  expect(error).not.toBe("success")
  return `${(error as any).code}: ${(error as any).message}`
}

describe("selection parity", () => {
  test("mixed origins, explicit selection, exclusions and new acquisitions", async () => {
    const f = fixture()
    const before = fs.readFileSync(path.join(f.root, "managed/gamma/SKILL.md"))
    await run(validateAll(f.file))
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    f.skill("managed/new")
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    const list = await run(Effect.flatMap(loadManifest(f.file), inventory))
    expect(list.length).toBe(4)
    expect(list.some((s) => s.name === "draft")).toBe(false)
    expect(list.map((s) => [s.source, s.relative, s.origin, s.owner])).toEqual([
      ["authored", "alpha", "authored", "user"],
      ["managed", "gamma", "managed", "npx-skills"],
      ["managed", "new", "managed", "npx-skills"],
      ["manual", "beta", "manual", "user"]
    ])
    expect(fs.readFileSync(path.join(f.root, "managed/gamma/SKILL.md"))).toEqual(before)
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("duplicate requires binding; identity survives owner change; collision fails", async () => {
    const f = fixture(); f.skill("manual/alpha")
    expect(await message(validateAll(f.file))).toMatch(/^SKILL_AMBIGUOUS: ambiguous skill: alpha/)
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    f.data.sources.authored.owner = "new-owner"; f.save()
    expect((await resolveIds(f.file))[0]).toBe("alpha")
    f.data.bindings.gamma = { source: "authored", path: "alpha" }; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^SKILL_COLLISION: .*collision/)
  })

  test("reject malformed/unsafe/missing/draft and foreign paths before mutation", async () => {
    const f = fixture()
    const mutations: Array<[(d: any) => void, RegExp]> = [
      [(d) => d.unknown = true, /^MANIFEST_INVALID: unknown field \(at \$\.unknown\)/],
      [(d) => d.base = ["../bad"], /^MANIFEST_INVALID: unsafe identifier \(at \$\.base\[0\]\)/],
      [(d) => d.base = ["missing"], /^SKILL_MISSING: missing skill: missing/],
      [(d) => d.base = ["draft"], /^SKILL_MISSING/],
      [(d) => d.sources.authored.root = "relative", /^MANIFEST_INVALID: source root: expected machine-local absolute path/],
      [(d) => d.bindings.alpha = { source: "authored", path: "../drafts/draft" }, /^MANIFEST_INVALID: unsafe binding path/]
    ]
    for (const [mutate, expected] of mutations) {
      const old = structuredClone(f.data); mutate(f.data); f.save()
      expect(await message(validateAll(f.file))).toMatch(expected)
      for (const key of Object.keys(f.data)) delete f.data[key]
      Object.assign(f.data, old)
    }
    fs.symlinkSync(path.join(f.root, "drafts/draft"), path.join(f.root, "authored/escape"), "dir")
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.data.bindings.gamma = { source: "managed", path: "gamma" }; f.save()
    // An escaping entry is skipped (reported by scanInventory) and can never be granted.
    await run(validateAll(f.file))
    expect((await run(Effect.flatMap(loadManifest(f.file), scanInventory))).invalid.map((i) => i.error.code)).toEqual(["RESOURCE_UNSAFE"])
    f.data.bindings.escape = { source: "authored", path: "escape" }; f.data.profiles.dev.add = ["gamma", "escape"]; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^RESOURCE_UNSAFE: resource escapes canonical root/)
    f.data.profiles.dev.add = ["gamma", "draft"]; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^SKILL_AMBIGUOUS: ambiguous skill: draft; skipped invalid bundle/)
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("unused unsafe bindings, prefix discovery flags and duplicate skill names are invalid", async () => {
    const f = fixture(); f.data.bindings.unused = { source: "authored", path: "../drafts/draft" }; f.save()
    expect(await message(validateAll(f.file))).toMatch(/unsafe binding/); delete f.data.bindings.unused
    f.data.targets.pi.prefixArgs = ["--skill", "ambient"]; f.save()
    expect(await message(validateAll(f.file))).toMatch(/entrypoint/); delete f.data.targets.pi.prefixArgs; f.save()
    f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    f.write("authored/alpha/SKILL.md", "---\nname: alpha\nname: hidden\ndescription: Duplicate fixture\n---\n")
    expect(await message(validateAll(f.file))).toMatch(/^SKILL_FRONTMATTER: malformed.*frontmatter/)
  })

  test("draft boundaries cannot be bypassed by another source or reversed nesting", async () => {
    const f = fixture()
    f.data.sources.manual.root = f.data.sources.authored.draftRoot; f.data.profiles.dev.add = ["draft"]; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^SOURCE_LAYOUT: approved and draft roots must be disjoint/)
    f.data.sources.manual.root = path.join(f.root, "manual")
    f.data.sources.authored.draftRoot = f.root; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^SOURCE_LAYOUT/)
  })

  test("logically empty, typed or invalid description scalars fail before writes", async () => {
    const f = fixture()
    const invalid = ['""', "''", '"   "', "'   '", '"\\u0020"', '"\\n"', "# comment only", "null", "~", "true", "false", "123", "1.5", "1e3", "0x10", "[]", "{}", "[text]", "{text: value}", '"unterminated', "'unterminated", '"valid" junk', "plain: mapping", "|", ">\n  ", "|\nlicense: text", '!!str ""', '&description ""', "*description"]
    for (const description of invalid) {
      f.write("authored/alpha/SKILL.md", `---\nname: alpha\ndescription: ${description}\n---\n# Fixture\n`)
      const text = await message(validateAll(f.file))
      expect(text, `description accepted: ${JSON.stringify(description)}`).toMatch(/description|frontmatter/)
      expect(fs.existsSync(f.data.stateRoot)).toBe(false)
    }
  })

  test("supported nonempty plain, quoted and block description strings resolve", async () => {
    const f = fixture()
    for (const description of ["Plain description", '"Quoted \\"description\\""', "'It''s a description'", '"123"', "Plain text # trailing comment", '"Quoted text" # comment', ">\n  Folded description\n  continues here", "|-\n\n  Literal description"]) {
      f.write("authored/alpha/SKILL.md", `---\nname: alpha\ndescription: ${description}\n---\n# Fixture\n`)
      expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    }
  })

  test("complete YAML syntax is validated, including malformed optional fields", async () => {
    const f = fixture(); f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    for (const optional of ["metadata:\n  compatibility: [unterminated", "metadata:\n  values: {unterminated: value", 'metadata:\n  value: "unterminated', "metadata:\n  value: *undefined-alias", "metadata: {}\nmetadata: {}"]) {
      f.write("authored/alpha/SKILL.md", `---\nname: alpha\ndescription: Valid nonempty description\n${optional}\n---\n# Fixture\n`)
      expect(await message(validateAll(f.file))).toMatch(/^SKILL_FRONTMATTER: malformed.*frontmatter/)
      expect(await message(Effect.flatMap(loadManifest(f.file), (m) => planProfile(m, "dev")))).toMatch(/frontmatter/)
      expect(fs.existsSync(f.data.stateRoot)).toBe(false)
    }
  })

  test("valid optional nested metadata, aliases, quoted keys and YAML scalars resolve", async () => {
    const f = fixture()
    for (const header of [
      "name: alpha\ndescription: Nonempty description\nmetadata:\n  compatibility: [node, git]\n  labels: &labels [local, approved]\n  inherited: *labels",
      '"name": "alpha"\nmetadata:\n  summary: &summary "Nonempty description"\n"description": *summary',
      'name: alpha\ndescription: "Nonempty \\x64escription"\nlicense: ISC\nmetadata: {maintained: true, order: 2}'
    ]) {
      f.write("authored/alpha/SKILL.md", `---\n${header}\n---\n# Fixture\n`)
      expect(await resolveIds(f.file)).toEqual(["alpha", "gamma"])
    }
  })

  test("malformed SKILL and unsafe skill names are typed failures", async () => {
    const f = fixture(); f.data.bindings.alpha = { source: "authored", path: "alpha" }; f.save()
    f.write("authored/alpha/SKILL.md", "# no metadata")
    expect(await message(validateAll(f.file))).toMatch(/^SKILL_FRONTMATTER: malformed/)
    f.write("authored/alpha/SKILL.md", "---\nname: Not Safe\ndescription: ok\n---\n")
    expect(await message(validateAll(f.file))).toBe(`SKILL_NAME: skill name must be a safe identifier (${path.join(f.root, "authored/alpha/SKILL.md")})`)
  })
})

describe("plan parity", () => {
  test("read-only plan has stable isolated roots and environment names, no secret values", async () => {
    const f = fixture(); process.env.HPROF_TEST_SECRET = "DO-NOT-RECORD"
    try {
      f.data.targets.pi.env = ["HPROF_TEST_SECRET"]; f.save()
      const plan = (profile: string) => Effect.flatMap(loadManifest(f.file), (m) => planProfile(m, profile))
      const a = await run(plan("dev")); const b = await run(plan("dev"))
      expect(a.id).toBe(b.id)
      expect(a.capability.selection).toBe("strict")
      expect(JSON.stringify(a)).not.toContain("DO-NOT-RECORD")
      expect(fs.existsSync(a.stateRoot)).toBe(false)
      expect(a.environment.inheritedNames).toEqual(["HPROF_TEST_SECRET"])
      f.data.profiles.other = { ...f.data.profiles.dev }; f.save()
      expect((await run(plan("other"))).privateRoot).not.toBe(a.privateRoot)
      expect(a.observations.upstream).toBe("unknown; not checked")
      expect(a.nativeContext).toEqual({ status: "not-yet-resolved", policy: "shared", auth: { source: "unknown", readiness: "unknown" }, model: { source: "unknown", readiness: "unknown" }, credentialContent: "not opened" })
    } finally {
      delete process.env.HPROF_TEST_SECRET
    }
  })

  test("every adapter distinguishes strict, deliberate degraded and unsupported", async () => {
    const f = fixture()
    for (const agent of Object.keys(capabilities)) f.data.targets[agent] = { executable: agent, env: [] }
    f.save()
    const plan = (agent: any, mode: any) => Effect.flatMap(loadManifest(f.file), (m) => planProfile(m, "dev", agent, mode))
    for (const agent of ["claude", "codex"] as const) {
      expect(await message(plan(agent, "strict"))).toMatch(/^PLAN_STRICT_UNSUPPORTED: .*strict selection unsupported/)
      expect((await run(plan(agent, "degraded"))).capability.selection).toBe("degraded")
    }
    for (const agent of ["antigravity", "hermes", "omp"] as const) {
      expect(await message(plan(agent, "degraded"))).toMatch(/^PLAN_LAUNCH_UNSUPPORTED: .*launch unsupported/)
      expect((await run(plan(agent, "describe"))).capability.launch).toBe(false)
    }
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("state/source overlap, reserved env, missing target and unknown profile fail", async () => {
    const f = fixture(); const plan = (profile = "dev", agent: any = "pi") => Effect.flatMap(loadManifest(f.file), (m) => planProfile(m, profile, agent, "describe"))
    expect(await message(plan("nope"))).toBe("PROFILE_UNKNOWN: unknown profile: nope")
    expect(await message(plan("Bad Id"))).toBe("PROFILE_UNKNOWN: unsafe profile identifier")
    expect(await message(plan("dev", "claude"))).toBe("PLAN_TARGET_MISSING: missing local target binding: claude")
    f.data.stateRoot = f.data.sources.authored.root; f.save()
    expect(await message(plan())).toMatch(/^PLAN_STATE_OVERLAP: .*disjoint/)
    f.data.targets.pi.env = ["HOME"]; f.save()
    expect(await message(validateAll(f.file))).toMatch(/^MANIFEST_INVALID: reserved environment name \(at \$\.targets\.pi\.env\)/)
  })
})
