// `hprof render ... hermes` through the public CLI on a fixture Hermes profile, plus a cross-check
// with the REAL installed Hermes discovery code (when present) on a disposable copy of the fixture.
import { afterAll, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { parse as parseYaml, stringify as stringifyYaml } from "yaml"
import { anchorHermesPath } from "../../../src/native/hermes/render.ts"
import { hprof, SECRETS, snapshot, world } from "../../fixtures/render/world.ts"

const worlds: Array<ReturnType<typeof world>> = []
const fresh = (options?: Parameters<typeof world>[0]) => {
  const w = world(options)
  worlds.push(w)
  return w
}
afterAll(() => {
  for (const w of worlds) w.cleanup()
})
const json = (r: ReturnType<typeof hprof>) => {
  expect(r.stderr).toBe("")
  expect(r.status).toBe(0)
  return JSON.parse(r.stdout)
}
const code = (r: ReturnType<typeof hprof>) => {
  expect(r.status).toBe(1)
  expect(r.stdout).toBe("")
  return /error\[([A-Z_]+)\]/.exec(r.stderr)?.[1]
}
const noSecrets = (text: string) => {
  for (const secret of SECRETS) expect(text).not.toContain(secret)
}

describe("hprof render hermes", () => {
  test("desired single-skill mounts, grant effects, semantic diff, negative controls and redaction", () => {
    const w = fresh()
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    const dirs = ["alpha", "beta", "delta", "epsilon"].map((n) => path.join(w.skills, n))
    expect(r.target).toEqual({ kind: "hermes-profile", path: w.hermes, configFile: path.join(w.hermes, "config.yaml"), configPresent: true })
    expect(r.host).toEqual({ hostname: os.hostname(), platform: process.platform, arch: process.arch })
    expect(r.runtime).toMatchObject({ version: null, source: "not-provided", qualified: false })
    expect(parseYaml(r.fragment.text)).toEqual({ skills: { external_dirs: dirs } })
    expect(r.export.kind).toBe("independent")
    expect(r.grants.map((g: any) => [g.id, g.afterApply, g.mountedNow])).toEqual([
      ["alpha", "listed", true],
      ["beta", "shadowed-by-local", false],
      ["delta", "disabled", false],
      ["epsilon", "disabled-on-platform", false]
    ])
    expect(r.diff.externalDirs.add).toEqual(dirs.slice(1))
    expect(r.diff.externalDirs.keep).toEqual([dirs[0]])
    expect(r.diff.externalDirs.remove).toEqual([
      { raw: w.store, kind: "store", names: ["s1", "s2"] },
      { raw: "${TEAM_SKILLS}", kind: "env-reference", names: [] },
      { raw: "/does/not/exist", kind: "missing", names: [] }
    ])
    // Whole-store mount is the negative control for a positive grant (A1); env references are not evaluated.
    expect(r.negativeControls.map((n: any) => n.raw)).toEqual([w.store, "${TEAM_SKILLS}"])
    expect(r.negativeControls[0].finding).toMatch(/whole-store mount exposes 2 skill\(s\).*A1 violation/)
    expect(r.local).toEqual({ dir: path.join(w.hermes, "skills"), count: 2, shadows: ["beta"] })
    expect(r.strictness.strict).toBe(false)
    expect(r.omitted.topLevelKeys).toEqual(["model"])
    expect(r.omitted.skillsKeys).toEqual([{ key: "hub_token", value: "<omitted>" }, { key: "inline_shell", value: false }])
    expect(r.omitted.filesNotRead).toEqual([".env", "SOUL.md", "memories"])
    expect(r.notes.join("\n")).toMatch(/does not mean a running gateway\/bot has reloaded it/)
    noSecrets(JSON.stringify(r))
    // Negative control for the redaction check itself: the raw sources DO contain the secrets.
    const raw = [fs.readFileSync(path.join(w.hermes, "config.yaml"), "utf8"), fs.readFileSync(path.join(w.hermes, ".env"), "utf8")].join("\n")
    expect(SECRETS.slice(0, 3).every((s) => raw.includes(s))).toBe(true)
  })

  test("human output with --diff is value-safe too", () => {
    const w = fresh()
    const r = hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--diff")
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(`  + ${path.join(w.skills, "beta")}`)
    expect(r.stdout).toContain(`  - ${w.store} [store: 2 skill(s)]`)
    expect(r.stdout).toContain("desired fragment (not written):")
    noSecrets(r.stdout + r.stderr)
  })

  test("deterministic and read-only: target, sources and state unchanged; nothing created", () => {
    const w = fresh()
    const before = { target: snapshot(w.hermes), skills: snapshot(w.skills), store: snapshot(w.store) }
    const first = hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json", "--runtime", w.root)
    const second = hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json", "--runtime", w.root)
    expect(first.status).toBe(0)
    expect(second.stdout).toBe(first.stdout)
    expect({ target: snapshot(w.hermes), skills: snapshot(w.skills), store: snapshot(w.store) }).toEqual(before)
    expect(fs.existsSync(w.state)).toBe(false)
    // An unrecognized runtime path is reported, not executed.
    expect(JSON.parse(first.stdout).runtime).toMatchObject({ source: "unrecognized", version: null })
  })

  test("YAML dates in Hermes string lists retain their calendar spelling", () => {
    const date = "2026-12-21"
    const w = fresh({ granted: [date] })
    const bundle = path.join(w.hermes, date)
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), `---\nname: "${date}"\ndescription: fixture\n---\n`)
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    for (const directive of ["", "%YAML 1.2\n---\n"]) {
      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `${directive}skills:\n  external_dirs: [${date}]\n  disabled: [${date}]\n  create_dir: ${date}\n  platform_disabled:\n    telegram: [${date}]\n`)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.createDir).toBeNull()
      expect(r.grants[0]).toMatchObject({ name: date, mountedNow: true, afterApply: "disabled", disabledOnPlatforms: ["telegram"] })
      expect(r.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [bundle] }, changed: false })

      const timestamp = `${date}T00:00:00Z`
      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `${directive}skills:\n  external_dirs: [${timestamp}]\n  disabled: [${timestamp}]\n`)
      const distinct = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(distinct.grants[0]).toMatchObject({ name: date, mountedNow: false, afterApply: "listed" })
      expect(distinct.diff.externalDirs.remove).toMatchObject([{ raw: `${date} 00:00:00+00:00`, kind: "missing" }])

      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `${directive}skills:\n  external_dirs:\n    - !!timestamp |\n      ${date}\n    - !!timestamp ${JSON.stringify(timestamp + "\n")}\n`)
      const tagged = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(tagged.grants[0]).toMatchObject({ name: date, mountedNow: true, afterApply: "listed" })
      expect(tagged.diff.externalDirs.remove).toEqual(distinct.diff.externalDirs.remove)
    }
  })

  test("an unpadded bare date remains literal in skill names and lists", () => {
    const name = "2026-2-3"
    const w = fresh({ granted: [name] })
    const bundle = path.join(w.hermes, name)
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), `---\nname: ${name}\ndescription: fixture\n---\n`)
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), `skills:\n  external_dirs: [${name}]\n  disabled: [${name}]\n`)
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name, mountedNow: true, afterApply: "disabled" })
    expect(r.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [bundle] }, changed: false })
  })

  test("numeric list entries match numeric skill names and mount paths", () => {
    const w = fresh({ granted: ["123"] })
    const bundle = path.join(w.hermes, "123")
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), '---\nname: "123"\ndescription: fixture\n---\n')
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), "skills:\n  external_dirs: [123]\n  disabled: [123]\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "123", mountedNow: true, afterApply: "disabled" })
    expect(r.diff.changed).toBe(false)

    const floatBundle = path.join(w.hermes, "123.0")
    fs.mkdirSync(floatBundle)
    fs.writeFileSync(path.join(floatBundle, "SKILL.md"), "---\nname: other\ndescription: fixture\n---\n")
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), "skills:\n  external_dirs: [123.0]\n  disabled: [123.0]\n")
    const distinct = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(distinct.grants[0]).toMatchObject({ name: "123", mountedNow: false, afterApply: "listed" })
    expect(distinct.diff.externalDirs.remove).toEqual([{ raw: "123.0", kind: "single-skill", names: ["other"] }])

    for (const tagged of ["!!float 123", "!!float 123.0"]) {
      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `skills:\n  external_dirs: [${tagged}]\n  disabled: [${tagged}]\n`)
      const taggedResult = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(taggedResult.grants[0]).toMatchObject({ name: "123", mountedNow: false, afterApply: "listed" })
      expect(taggedResult.diff.externalDirs.remove).toEqual(distinct.diff.externalDirs.remove)
    }
  })

  test("explicit YAML 1.1 floats handle spaces and sexagesimal integers", () => {
    const w = fresh()
    const config = path.join(w.hermes, "config.yaml")
    fs.writeFileSync(config, 'skills:\n  external_dirs: [!!float " 1 ", !!float "1:20", !!float "1:20e-1", !!float ".iNf", !!int " 010 ", 0_, !!int "0x FF", !!int "0o 17", !!int "0b 10", !!int "0x ٢"]\n')
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.diff.externalDirs.remove.map((entry: { raw: string }) => entry.raw)).toEqual(["1.0", "80.0", "62.0", "inf", "10", "0", "255", "15", "2", "2"])
    fs.writeFileSync(config, 'skills:\n  external_dirs: [!!int "0:10"]\n')
    expect(code(hprof("render", w.file, "dev", "hermes", "--target", w.hermes))).toBe("RENDER_TARGET_CONFIG_INVALID")
  })

  test("explicit YAML 1.2 does not guess which loader resolves a legacy octal", () => {
    const w = fresh({ granted: ["8", "89"] })
    for (const [folder, name] of [["alpha", "8"], ["beta", "89"]] as const) {
      const bundle = path.join(w.skills, name)
      fs.renameSync(path.join(w.skills, folder), bundle)
      fs.writeFileSync(path.join(bundle, "SKILL.md"), `---\nname: "${name}"\ndescription: fixture\n---\n`)
    }
    for (const [source, raw, possiblePaths, name] of [
      ["010", "010", ["8", "10"], "8"],
      ["0_10", "0_10", ["8", "10"], "8"],
      ["08", "08", ["08", "8"], "8"],
      ["!!int 010", "010", ["8", "10"], "8"],
      ['!!int "010"', "010", ["8", "10"], "8"],
      ["+_89", "+_89", ["+_89", "89"], "89"]
    ] as const) {
      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `%YAML 1.2\n---\nskills:\n  external_dirs: [${source}, 0b10, +_17, !!bool off]\n  disabled: [${source}]\n  create_dir: !!bool off\n`)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.createDir).toBeNull()
      expect(r.diff.externalDirs.remove).toEqual([
        { raw, kind: "unresolved", possiblePaths, names: [] },
        { raw: "2", kind: "missing", names: [] },
        { raw: "17", kind: "missing", names: [] },
        { raw: "False", kind: "missing", names: [] }
      ])
      expect(r.negativeControls[0].finding).toContain("exposure is unknown")
      expect(r.grants).toContainEqual(expect.objectContaining({ name, afterApply: "unresolved-disabled" }))
    }
  })

  test("bare dot and exponent-like paths are literal rather than NaN", () => {
    const w = fresh({ granted: ["e3"] })
    const bundle = path.join(w.hermes, "e3")
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), "---\nname: e3\ndescription: fixture\n---\n")
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), "skills:\n  external_dirs: [., e3]\n  disabled: [e3]\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "e3", mountedNow: true, afterApply: "disabled" })
    expect(r.diff.externalDirs.remove).toMatchObject([{ raw: ".", kind: "store" }])
    expect(r.negativeControls[0].finding).toContain("A1 violation")
  })

  test("loader rejection makes the effective config unknown", () => {
    const w = fresh({ granted: ["8", "alpha"] })
    const bundle = path.join(w.hermes, "8")
    fs.renameSync(path.join(w.skills, "beta"), bundle)
    fs.renameSync(path.join(w.skills, "alpha"), path.join(w.hermes, "alpha"))
    fs.writeFileSync(path.join(bundle, "SKILL.md"), '---\nname: "8"\ndescription: fixture\n---\n')
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    for (const [tag, raw, possiblePath] of [
      ["!!int 08", "08", "8"],
      ['!!int "08 "', "08 ", "8"],
      ["!!int 1:20", "1:20", "80"],
      ['!!float "1: 20"', "1: 20", "80.0"],
      ['!!float "1:20"', "1:20", "80.0"]
    ] as const) {
      fs.writeFileSync(path.join(w.hermes, "config.yaml"), `%YAML 1.2\n---\nskills:\n  external_dirs:\n    - ${tag}\n    - alpha\n  disabled:\n    - ${tag}\n    - alpha\n`)
      const args = ["render", w.file, "dev", "hermes", "--target", w.hermes]
      const r = json(hprof(...args, "--json"))
      expect(r.diff.changed).toBeNull()
      expect(r.diff.externalDirs.remove).toEqual([{ raw, kind: "unresolved", possiblePaths: [possiblePath], names: [] }])
      expect(r.grants).toMatchObject([
        { name: "8", mountedNow: null, afterApply: "unresolved-config" },
        { name: "alpha", mountedNow: null, afterApply: "unresolved-config" }
      ])
      expect(hprof(...args, "--diff").stdout).toContain("semantic): unresolved")
    }
  })

  test("loader rejection of a mapping key also leaves the current config unresolved", () => {
    const w = fresh({ granted: ["alpha"] })
    const config = path.join(w.hermes, "config.yaml")
    const mount = `skills:\n  external_dirs: [${JSON.stringify(path.join(w.skills, "alpha"))}]\n`
    for (const mapping of [
      '!!int "08": fixture',
      '!!int "1:20": fixture',
      '!!int "1:20": first\n!!int "1:30": second',
      "10: first\n010: second",
      "!!float 10: first\n010: second"
    ]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\n${mapping}\n${mount}`)
      const args = ["render", w.file, "dev", "hermes", "--target", w.hermes]
      const r = json(hprof(...args, "--json"))
      expect(r.grants[0]).toMatchObject({ mountedNow: null, afterApply: "unresolved-config" })
      expect(r.diff.changed).toBeNull()
      expect(hprof(...args, "--diff").stdout).toContain("semantic): unresolved")
    }
    for (const mapping of ["8: first\n010: second", '8: first\n010: second\nlater: !!int "08"']) {
      fs.writeFileSync(config, `%YAML 1.2\n---\n${mapping}\n${mount}`)
      const fallback = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(fallback.diff.changed).toBe(false)
      expect(fallback.grants[0]).toMatchObject({ mountedNow: true, afterApply: "listed" })
    }
    for (const mapping of [
      "? [sample, 1]\n: fixture",
      "? [sample, 010]\n: first\n? [sample, 8]\n: second",
      "? [sample, 010]\n: only"
    ]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\n${mapping}\n${mount}`)
      const tuples = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(tuples.diff.changed).toBe(false)
      expect(tuples.grants[0]).toMatchObject({ mountedNow: true, afterApply: "listed" })
    }
    for (const mapping of [
      "1: first\ntrue: second",
      ".nan: first\n.NaN: second",
      "2026-12-21: first\n2026-12-21: second",
      "2026-12-21T09:00:00.123456+01:00: first\n2026-12-21T08:00:00.123456Z: second",
      "? [a, b]\n: first\n? [a, b]\n: second",
      "? [a, 1]\n: first\n? [a, true]\n: second",
      "? {key: value}\n: fixture",
      "? [sample, [nested]]\n: fixture"
    ]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\n${mapping}\n${mount}`)
      expect(code(hprof("render", w.file, "dev", "hermes", "--target", w.hermes))).toBe("RENDER_TARGET_CONFIG_INVALID")
    }
    for (const directive of ["", "%YAML 1.2\n---\n"]) {
      for (const mapping of [
        '!!binary YQ==: first\n!!binary "YQ==": second',
        "? [!!binary YQ==, 1]\n: first\n? [!!binary YQ==, true]\n: second"
      ]) {
        fs.writeFileSync(config, `${directive}${mapping}\n${mount}`)
        expect(code(hprof("render", w.file, "dev", "hermes", "--target", w.hermes))).toBe("RENDER_TARGET_CONFIG_INVALID")
      }
      fs.writeFileSync(config, `${directive}!!binary YQ==: first\n"bytes:YQ==": second\n${mount}`)
      const distinct = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(distinct.diff.changed).toBe(false)
    }
  })

  test("anchored mapping keys preserve loader disagreement in mount and disable values", () => {
    const w = fresh({ granted: ["8"] })
    const bundle = path.join(w.skills, "8")
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), '---\nname: "8"\ndescription: fixture\n---\n')
    const canonical = fs.realpathSync(bundle)
    fs.symlinkSync(canonical, path.join(w.hermes, "8"), "junction")
    const config = path.join(w.hermes, "config.yaml")
    const args = ["render", w.file, "dev", "hermes", "--target", w.hermes, "--json"]
    for (const [beforeSkills, values] of [
      ["&mount 010: example\n", "  external_dirs: [*mount]\n  disabled: [*mount]\n"],
      ["defaults: &defaults {other: example}\n", "  <<: *defaults\n  8: first\n  010: second\n  external_dirs: [010]\n  disabled: [010]\n"]
    ]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\n${beforeSkills}skills:\n${values}`)
      const unresolved = json(hprof(...args))
      expect(unresolved.grants[0]).toMatchObject({ mountedNow: null, afterApply: "unresolved-disabled" })
      expect(unresolved.diff.externalDirs.remove).toEqual([{ raw: "010", kind: "unresolved", possiblePaths: ["8", "10"], names: [] }])
    }

    fs.symlinkSync(canonical, path.join(w.hermes, "10"), "junction")
    const converged = json(hprof(...args))
    expect(converged.grants[0]).toMatchObject({ mountedNow: true, afterApply: "unresolved-disabled" })
    expect(converged.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [canonical] }, changed: false })

    fs.writeFileSync(config, "defaults: &defaults {external_dirs: ['8']}\nskills:\n  <<: *defaults\n  1: first\n  true: second\n")
    const merged = json(hprof(...args))
    expect(merged.grants[0]).toMatchObject({ mountedNow: true, afterApply: "listed" })
    expect(merged.diff.changed).toBe(false)
  })

  test("pure-loader scanner fallback and redundant mounts produce a definite diff", () => {
    const w = fresh({ granted: ["8", "10"] })
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    for (const [folder, name] of [["alpha", "8"], ["beta", "10"]] as const) {
      const bundle = path.join(w.hermes, name)
      fs.renameSync(path.join(w.skills, folder), bundle)
      fs.writeFileSync(path.join(bundle, "SKILL.md"), `---\nname: "${name}"\ndescription: fixture\n---\n`)
    }
    const config = path.join(w.hermes, "config.yaml")
    const args = ["render", w.file, "dev", "hermes", "--target", w.hermes, "--json"]
    fs.writeFileSync(config, "%YAML 1.2\n---\nprobe: [{url: http://example.test}]\nskills:\n  external_dirs: [010]\n")
    const fallback = json(hprof(...args))
    expect(fallback.grants).toMatchObject([
      { name: "10", mountedNow: true },
      { name: "8", mountedNow: false }
    ])
    expect(fallback.diff.externalDirs.remove).toEqual([])
    fs.writeFileSync(config, '%YAML 1.2\n---\nprobe: [{url: "http://example.test"}]\nskills:\n  external_dirs: [010]\n')
    const quoted = json(hprof(...args))
    expect(quoted.grants.every((grant: { mountedNow: boolean | null }) => grant.mountedNow === null)).toBe(true)

    fs.writeFileSync(config, '%YAML 1.2\n---\nskills:\n  external_dirs: ["8", "10", 010]\n')
    const redundant = json(hprof(...args))
    expect(redundant.diff.changed).toBe(false)
    expect(redundant.diff.externalDirs.remove).toEqual([])
    expect(redundant.diff.externalDirs.add).toEqual([])
    expect(redundant.negativeControls).toEqual([])
  })

  test("loader mount comparison correlates candidates across the full list", () => {
    const w = fresh({ granted: ["8"] })
    const bundle = path.join(w.skills, "8")
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), '---\nname: "8"\ndescription: fixture\n---\n')
    fs.symlinkSync(bundle, path.join(w.hermes, "8"), "junction")
    const config = path.join(w.hermes, "config.yaml")
    for (const list of ['[010, 0o10]', '["8", 010]']) {
      fs.writeFileSync(config, `%YAML 1.2\n---\nskills:\n  external_dirs: ${list}\n`)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.grants[0]).toMatchObject({ mountedNow: true, afterApply: "listed" })
      expect(r.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [bundle] }, changed: false })
      expect(r.negativeControls).toEqual([])
    }
    const nested = path.join(bundle, "nested")
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: nested\ndescription: fixture\n---\n")
    for (const [list, raw] of [["[010, 0o10]", bundle], ['["8", 010]', "8"]]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\nskills:\n  external_dirs: ${list}\n`)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.diff.changed).toBe(false)
      expect(r.negativeControls).toEqual([{
        raw,
        finding: expect.stringContaining("whole-store mount exposes 2 skill(s)")
      }])
      expect(r.negativeControls[0].finding).toContain("A1 violation")
    }
    fs.writeFileSync(config, "%YAML 1.2\n---\nskills:\n  disabled: [010, 0o10]\n  platform_disabled:\n    telegram: [010, 0o10]\n")
    const disabled = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(disabled.grants[0]).toMatchObject({ afterApply: "disabled", disabledOnPlatforms: ["telegram"] })
  })

  test.skipIf(process.platform === "win32")("the pure loader preserves a terminal colon in a flow-list path", () => {
    const w = fresh({ granted: ["alpha"] })
    const bundle = path.join(w.skills, "alpha")
    fs.symlinkSync(bundle, path.join(w.hermes, "folder:"), "dir")
    fs.symlinkSync(bundle, path.join(w.hermes, "folder :"), "dir")
    fs.symlinkSync(bundle, path.join(w.hermes, "folder  :"), "dir")
    const config = path.join(w.hermes, "config.yaml")
    for (const list of ["[folder:]", "[&root folder:, *root]", "[!!str folder:]", "[folder :]", "[folder  :]"]) {
      fs.writeFileSync(config, `%YAML 1.2\n---\nskills:\n  external_dirs: ${list}\n`)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.grants[0]).toMatchObject({ mountedNow: true })
      expect(r.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [bundle] }, changed: false })
    }
    fs.writeFileSync(config, "%YAML 1.2\n---\nskills:\n  external_dirs: [folder: ]\n")
    const mapping = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(mapping.grants[0]).toMatchObject({ mountedNow: false })
  })

  test("loader-dependent binary-like paths and booleans are unresolved in YAML 1.2", () => {
    const w = fresh({ granted: ["8"] })
    fs.renameSync(path.join(w.skills, "beta"), path.join(w.skills, "8"))
    fs.writeFileSync(path.join(w.skills, "8", "SKILL.md"), '---\nname: "8"\ndescription: fixture\n---\n')
    const config = path.join(w.hermes, "config.yaml")
    fs.renameSync(path.join(w.skills, "8"), path.join(w.hermes, "8"))
    fs.mkdirSync(path.join(w.hermes, "off"))
    fs.cpSync(path.join(w.skills, "alpha"), path.join(w.hermes, "off", "alpha"), { recursive: true })
    fs.renameSync(path.join(w.skills, "alpha"), path.join(w.hermes, "alpha"))
    const manifest = { ...w.manifest, sources: {
      authored: { ...w.manifest.sources.authored, root: w.hermes },
    }, base: ["8", "alpha"] }
    fs.writeFileSync(w.file, JSON.stringify(manifest))
    fs.writeFileSync(config, "%YAML 1.2\n---\nskills:\n  external_dirs: [0o10]\n  disabled: [0o10]\n  create_dir: off\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.diff.externalDirs.remove).toEqual([{ raw: "0o10", kind: "unresolved", possiblePaths: ["0o10", "8"], names: [] }])
    expect(r.createDir).toMatchObject({ raw: "off", status: "unresolved" })
    expect(r.grants).toMatchObject([
      { name: "8", mountedNow: null, afterApply: "unresolved-disabled" },
      { name: "alpha", afterApply: "unresolved-create-dir" }
    ])
  })

  test("bare zero-led sexagesimal paths stay literal but decimal forms remain floats", () => {
    const w = fresh()
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), 'skills:\n  external_dirs: [0:10, 0:10.0, !!float "nan"]\n')
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.diff.externalDirs.remove.map((entry: { raw: string }) => entry.raw)).toEqual(["0:10", "10.0", "nan"])
  })

  test("invalid octal spellings remain literal mount paths and skill names", () => {
    const w = fresh({ granted: ["08"] })
    const bundle = path.join(w.hermes, "08")
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), '---\nname: "08"\ndescription: fixture\n---\n')
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), "skills:\n  external_dirs: [08]\n  disabled: [08]\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "08", mountedNow: true, afterApply: "disabled" })
    expect(r.diff).toEqual({ externalDirs: { add: [], remove: [], keep: [bundle] }, changed: false })
  })

  test("large integers retain their exact mount and disable names", () => {
    const name = "9007199254740993"
    const w = fresh({ granted: [name] })
    const bundle = path.join(w.hermes, name)
    fs.renameSync(path.join(w.skills, "alpha"), bundle)
    fs.writeFileSync(path.join(bundle, "SKILL.md"), `---\nname: "${name}"\ndescription: fixture\n---\n`)
    w.manifest.sources.authored.root = w.hermes
    fs.writeFileSync(w.file, JSON.stringify(w.manifest))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), `skills:\n  external_dirs: [${name}]\n  disabled: [${name}]\n`)
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name, mountedNow: true, afterApply: "disabled" })
    expect(r.diff.changed).toBe(false)
  })

  test.skipIf(process.platform === "win32")("Hermes scans the whole store named by an unquoted timestamp", () => {
    const w = fresh()
    const timestamps = [
      ["2026-12-21 14:30:00", "2026-12-21 14:30:00"],
      ["2026-12-21T00:0:0Z", "2026-12-21T00:0:0Z"],
      ["2026-12-21T14:30:00.Z", "2026-12-21 14:30:00+00:00"],
      ["2026-12-21T14:30:59.9999999Z", "2026-12-21 14:31:00+00:00"],
      ["2026-12-31T23:59:59.9999995-08:00", "2027-01-01 00:00:00-08:00"],
      ["2026-12-21T14:30:59.1234565Z", "2026-12-21 14:30:59.123457+00:00"]
    ] as const
    for (const [, stamp] of timestamps) fs.cpSync(w.store, path.join(w.hermes, stamp), { recursive: true })
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), `skills:\n  external_dirs: [${timestamps.map(([source]) => source).join(", ")}]\n`)
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.diff.externalDirs.remove).toEqual(timestamps.map(([, raw]) => ({ raw, kind: "store", names: ["s1", "s2"] })))
    expect(r.negativeControls).toHaveLength(timestamps.length)
    for (const { finding } of r.negativeControls) expect(finding).toContain("A1 violation")
  })

  test("a packaged version stamp takes precedence over placeholder metadata", () => {
    const w = fresh()
    const install = path.join(w.root, "install")
    fs.mkdirSync(install)
    fs.writeFileSync(path.join(install, "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "0.0.0"\n')
    const runtime = (dir = install) => json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--runtime", dir, "--json")).runtime
    expect(runtime()).toMatchObject({ version: null, source: "package-metadata", qualified: false })
    fs.writeFileSync(path.join(install, "pyproject.toml"), '[project]\nname = "hermes-agent"\nversion = "1.0.4.post1"\n')
    expect(runtime()).toMatchObject({ version: "1.0.4.post1", source: "package-metadata", qualified: false })
    const stamp = {
      commit: "3158e0779add50282a6fa69e16e4eb2a26a9a623",
      source: "build", updateMechanism: "external", baseVersion: "1.0.4", displayVersion: "1.0.4", distance: 0
    }
    const file = path.join(install, "install-stamp.json")
    fs.writeFileSync(file, JSON.stringify(stamp))
    expect(runtime()).toMatchObject({ version: "1.0.4", source: "install-stamp", qualified: true })
    fs.writeFileSync(file, JSON.stringify({ ...stamp, commit: "1".repeat(40) }))
    expect(runtime()).toMatchObject({ version: "1.0.4", source: "install-stamp", qualified: false })
    fs.writeFileSync(file, JSON.stringify({ ...stamp, distance: 1 }))
    expect(runtime()).toMatchObject({ version: "1.0.4+1", source: "install-stamp", qualified: false })
    const stampOnly = path.join(w.root, "stamp-only")
    fs.mkdirSync(stampOnly)
    fs.writeFileSync(path.join(stampOnly, "install-stamp.json"), JSON.stringify({ ...stamp, displayVersion: "1.0.4 (stable #1, 3158e07)" }))
    expect(runtime(stampOnly)).toMatchObject({ version: "1.0.4 (stable #1, 3158e07)", source: "install-stamp", qualified: false })
    const wrapper = path.join(w.root, "hermes-wrapper")
    fs.writeFileSync(wrapper, `#!/bin/sh\nexport 'HERMES_INSTALL_ROOT'='${stampOnly}'\n`)
    expect(runtime(wrapper)).toMatchObject({ path: stampOnly, version: "1.0.4 (stable #1, 3158e07)", source: "install-stamp", qualified: false })
    for (const dirty of [false, true]) {
      const displayVersion = dirty ? "git.3158e07.dirty" : "git.3158e07"
      fs.writeFileSync(file, JSON.stringify({ ...stamp, source: "commit-build", baseVersion: "unknown", displayVersion, dirty }))
      expect(runtime()).toMatchObject({ version: displayVersion, source: "install-stamp", qualified: false })
    }
    fs.writeFileSync(file, JSON.stringify({ ...stamp, source: "nix", dirty: true }))
    expect(runtime()).toMatchObject({ version: "1.0.4", source: "install-stamp", qualified: false })
  })

  test("actionable refusals: relative/missing/unrecognized target, wrong host, strict, invalid YAML, unrepresentable grants", () => {
    const w = fresh()
    expect(code(hprof("render", w.file, "dev", "hermes", "--target", "relative/profile"))).toBe("RENDER_TARGET_NOT_ABSOLUTE")
    expect(code(hprof("render", w.file, "dev", "hermes", "--target", path.join(w.root, "nope")))).toBe("RENDER_TARGET_MISSING")
    fs.mkdirSync(path.join(w.root, "empty"))
    expect(code(hprof("render", w.file, "dev", "hermes", "--target", path.join(w.root, "empty")))).toBe("RENDER_TARGET_UNRECOGNIZED")
    expect(code(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--host", "some-other-host.invalid"))).toBe("RENDER_WRONG_HOST")
    expect(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--host", os.hostname()).status).toBe(0)
    expect(code(hprof("render", w.file, "dev", "hermes", "strict", "--target", w.hermes))).toBe("RENDER_STRICT_UNSUPPORTED")
    expect(hprof("render", w.file, "dev", "hermes", "describe", "--target", w.hermes).status).toBe(0)

    const broken = path.join(w.root, "broken-profile")
    fs.mkdirSync(broken)
    fs.writeFileSync(path.join(broken, "config.yaml"), `skills: [unclosed ${SECRETS[0]}\n`)
    const invalid = hprof("render", w.file, "dev", "hermes", "--target", broken)
    expect(code(invalid)).toBe("RENDER_TARGET_CONFIG_INVALID")
    noSecrets(invalid.stderr)

    // A grant whose canonical folder lives in the profile's own local skills dir is not an external mount.
    const inside = fresh()
    const manifest = { ...inside.manifest, sources: { authored: { root: path.join(inside.hermes, "skills"), origin: "authored", owner: "user" } }, base: ["local-only"] }
    fs.writeFileSync(inside.file, JSON.stringify(manifest))
    expect(code(hprof("render", inside.file, "dev", "hermes", "--target", inside.hermes))).toBe("RENDER_UNREPRESENTABLE")
    // A canonical path containing `$` would be rewritten by Hermes' ${VAR} expansion.
    const dollar = fresh()
    const odd = path.join(dollar.root, "skills$x")
    fs.cpSync(dollar.skills, odd, { recursive: true })
    fs.writeFileSync(dollar.file, JSON.stringify({ ...dollar.manifest, sources: { authored: { root: odd, origin: "authored", owner: "user" } } }))
    expect(code(hprof("render", dollar.file, "dev", "hermes", "--target", dollar.hermes))).toBe("RENDER_UNREPRESENTABLE")
    const archived = fresh()
    const excluded = path.join(archived.root, ".curator_backups")
    fs.cpSync(archived.skills, excluded, { recursive: true })
    archived.manifest.sources.authored.root = excluded
    fs.writeFileSync(archived.file, JSON.stringify(archived.manifest))
    expect(code(hprof("render", archived.file, "dev", "hermes", "--target", archived.hermes))).toBe("RENDER_UNREPRESENTABLE")
  })
})

/** A profile whose config gains `skills.create_dir` (relative to HERMES_HOME) holding a same-named copy of `alpha`, and `hermes-agent` in skills.disabled. */
const withCreateDir = () => {
  const w = fresh({ granted: ["alpha", "hermes-agent"] })
  const skill = (dir: string, name: string, description: string) => {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`)
  }
  skill(path.join(w.skills, "hermes-agent"), "hermes-agent", "fixture hermes-agent")
  skill(path.join(w.hermes, "agent-skills", "alpha"), "alpha", "create_dir copy")
  const configFile = path.join(w.hermes, "config.yaml")
  const config = parseYaml(fs.readFileSync(configFile, "utf8"))
  config.skills.create_dir = "agent-skills"
  config.skills.disabled = ["delta", "hermes-agent"]
  config.skills.platform_disabled.telegram.push("hermes-agent")
  fs.writeFileSync(configFile, stringifyYaml(config))
  return w
}

describe("hprof render hermes: skills.create_dir tier", () => {
  test("Windows config paths anchor and normalize before junction lookup", () => {
    expect(anchorHermesPath("D:\\profiles\\test", "\\agent-skills", path.win32)).toBe("D:\\agent-skills")
    expect(anchorHermesPath("D:\\profiles\\test", "d:agent-skills", path.win32)).toBe("D:\\profiles\\test\\agent-skills")
    expect(anchorHermesPath("D:\\profiles\\test", "C:agent-skills", path.win32)).toBeNull()
    expect(anchorHermesPath("C:\\profile", "redirect\\..\\shared", path.win32)).toBe("C:\\profile\\shared")
  })

  test("an excluded component in the create_dir root prevents discovery", () => {
    const w = withCreateDir()
    const archive = path.join(w.hermes, ".archive")
    fs.mkdirSync(archive)
    fs.renameSync(path.join(w.hermes, "agent-skills"), path.join(archive, "agent-skills"))
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = ".archive/agent-skills"
    fs.writeFileSync(file, stringifyYaml(config))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    expect(r.createDir).toMatchObject({ status: "scanned", count: 0 })
  })
  test("create_dir takes precedence and the Hermes manual stays listed with load restrictions", () => {
    const w = withCreateDir()
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants.map((g: any) => [g.id, g.afterApply])).toEqual([["alpha", "shadowed-by-create-dir"], ["hermes-agent", "listed"]])
    expect(r.grants[0].detail).toMatch(/in skills\.create_dir conflicts with this grant/)
    expect(r.grants[1].disabledOnPlatforms).toEqual(["telegram"])
    expect(r.grants[1].detail).toContain("skills.disabled prevents skill_view")
    expect(r.grants[1].detail).toContain("hermes-agent on telegram")
    expect(r.createDir).toEqual({ raw: "agent-skills", dir: path.join(w.hermes, "agent-skills"), status: "scanned", count: 1, shadows: ["alpha"] })
    // create_dir is modelled, so it is not listed as an unknown skills key and its path is not echoed there.
    expect(r.omitted.skillsKeys.map((k: any) => k.key)).toEqual(["hub_token", "inline_shell"])
    expect(r.notes.join("\n")).toMatch(/skills\.create_dir exists in Hermes 1\.0\.4/)
  })

  test("merged skill frontmatter contributes its declared name", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const renamed = path.join(scan, "renamed")
    fs.renameSync(path.join(scan, "alpha"), renamed)
    fs.writeFileSync(path.join(renamed, "SKILL.md"), "---\ndefaults: &defaults\n  name: alpha\n<<: *defaults\ndescription: merged fixture\n---\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("malformed skill frontmatter still contributes its recovered name", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const renamed = path.join(scan, "renamed")
    fs.renameSync(path.join(scan, "alpha"), renamed)
    fs.writeFileSync(path.join(renamed, "SKILL.md"), "---\nname: earlier\ndescription: [\n  name: alpha\n---\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("Unicode whitespace after the closing fence keeps the declared name", () => {
    const w = withCreateDir()
    const directory = path.join(w.hermes, "agent-skills")
    const renamed = path.join(directory, "renamed")
    fs.renameSync(path.join(directory, "alpha"), renamed)
    fs.writeFileSync(path.join(renamed, "SKILL.md"), "---\nname: alpha\ndescription: Unicode fence fixture\n---\u00a0\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("catalog aliases only use frontmatter closed within the first 4,000 characters", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const renamed = path.join(scan, "renamed")
    fs.renameSync(path.join(scan, "alpha"), renamed)
    const file = path.join(renamed, "SKILL.md")
    const render = () => json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    fs.writeFileSync(file, `---\nname: alpha\ndescription: ${"🍎".repeat(3900)}\n---\n`)
    expect(render().grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
    const prefix = "---\nname: alpha\ndescription: "
    const suffix = "\n---\n"
    const boundary = prefix + "x".repeat(4000 - prefix.length - suffix.length) + suffix
    fs.writeFileSync(file, "\uFEFF" + boundary.replaceAll("\n", "\r\n"), "utf8")
    expect(render().grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
    fs.writeFileSync(file, `---\nname: alpha\ndescription: ${"x".repeat(4000)}\n---\n`)
    expect(render().grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
  })

  test("Hermes YAML 1.1 distinguishes quoted skill names and create directories from booleans", () => {
    const w = withCreateDir()
    const config = path.join(w.hermes, "config.yaml")
    const directory = path.join(w.hermes, "off")
    fs.renameSync(path.join(w.hermes, "agent-skills"), directory)
    const skill = path.join(directory, "alpha", "SKILL.md")
    const render = () => json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    fs.writeFileSync(config, "skills:\n  create_dir: off\n")
    expect(render().createDir).toBeNull()
    fs.writeFileSync(config, 'skills:\n  create_dir: "off"\n')
    fs.writeFileSync(skill, "---\nname: on\n---\n")
    expect(render().grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    fs.writeFileSync(skill, '---\nname: "on"\n---\n')
    expect(render().grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("a null name does not claim the folder alias in the catalog", () => {
    const w = withCreateDir()
    fs.writeFileSync(path.join(w.hermes, "agent-skills", "alpha", "SKILL.md"), "---\nname: null\n---\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    expect(r.createDir).toMatchObject({ count: 0, shadows: [] })
  })

  test("a YAML boolean description can remove a row from the Hermes catalog", () => {
    const w = withCreateDir()
    const marker = path.join(w.hermes, "agent-skills", "alpha", "SKILL.md")
    const args = ["render", w.file, "dev", "hermes", "--target", w.hermes, "--json"]
    fs.writeFileSync(marker, "---\nname: alpha\ndescription: yes\n---\n")
    expect(json(hprof(...args)).grants[0]).toMatchObject({ afterApply: "listed" })

    fs.writeFileSync(marker, "---\nname: alpha\ndescription: no\n---\nA fallback description.\n")
    expect(json(hprof(...args)).grants[0]).toMatchObject({ afterApply: "shadowed-by-create-dir" })

    const canonical = path.join(w.skills, "alpha", "SKILL.md")
    fs.writeFileSync(canonical, "---\nname: alpha\ndescription: yes\n---\n")
    expect(hprof(...args).stderr).toContain("RENDER_UNREPRESENTABLE")
    fs.writeFileSync(canonical, '---\nname: alpha\ndescription: "yes"\n---\n')
    expect(json(hprof(...args)).grants[0]).toMatchObject({ afterApply: "shadowed-by-create-dir" })
  })

  test("an unknown YAML tag triggers the native key-value fallback", () => {
    const w = withCreateDir()
    const header = "---\nname: alpha\ndescription: yes\nmetadata: !label fixture\n---\n"
    fs.writeFileSync(path.join(w.skills, "alpha", "SKILL.md"), header)
    fs.writeFileSync(path.join(w.hermes, "agent-skills", "alpha", "SKILL.md"), header)
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ afterApply: "shadowed-by-create-dir" })
  })

  test("sequence names still claim their folder aliases", () => {
    const w = withCreateDir()
    fs.writeFileSync(path.join(w.hermes, "agent-skills", "alpha", "SKILL.md"), "---\nname: [other]\n---\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("a canonical grant Hermes cannot list is refused", () => {
    const w = fresh({ granted: ["on"] })
    const file = path.join(w.skills, "alpha", "SKILL.md")
    fs.writeFileSync(file, "---\nname: on\ndescription: fixture\n---\n")
    const args = ["render", w.file, "dev", "hermes", "--target", w.hermes, "--json"]
    const rejected = hprof(...args)
    expect(rejected.status).toBe(1)
    expect(rejected.stderr).toContain("RENDER_UNREPRESENTABLE")
    fs.writeFileSync(file, '---\nname: "on"\ndescription: fixture\n---\n')
    expect(json(hprof(...args)).grants[0]).toMatchObject({ name: "on", afterApply: "listed" })
  })

  test.skipIf(process.platform === "win32")("local precedence follows the logical skills link", () => {
    const w = fresh({ granted: ["alpha"] })
    const local = path.join(w.hermes, "skills")
    const linked = path.join(w.root, "venv", "profile-skills")
    fs.mkdirSync(path.dirname(linked))
    fs.renameSync(local, linked)
    fs.cpSync(path.join(w.skills, "alpha"), path.join(linked, "alpha"), { recursive: true })
    fs.symlinkSync(linked, local, "dir")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-local" })
  })

  test("a folder alias in create_dir shadows the external grant", () => {
    const w = withCreateDir()
    const skill = path.join(w.hermes, "agent-skills", "alpha", "SKILL.md")
    fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("name: alpha", "name: alpha-renamed"))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test.skipIf(process.platform === "win32")("retains sibling aliases for one bundle and prunes ancestor cycles", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const canonical = path.join(w.root, "other-bundle")
    fs.renameSync(path.join(scan, "alpha"), canonical)
    const marker = path.join(canonical, "SKILL.md")
    fs.writeFileSync(marker, fs.readFileSync(marker, "utf8").replace("name: alpha", "name: renamed"))
    fs.symlinkSync(canonical, path.join(scan, "a-first"), "dir")
    fs.symlinkSync(canonical, path.join(scan, "alpha"), "dir")
    fs.symlinkSync(scan, path.join(canonical, "cycle"), "dir")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
    expect(r.createDir).toMatchObject({ status: "scanned", count: 1 })
  })

  test("a directory named SKILL.md does not prune support-named subdirectories", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    fs.mkdirSync(path.join(scan, "SKILL.md"))
    fs.mkdirSync(path.join(scan, "scripts"))
    fs.renameSync(path.join(scan, "alpha"), path.join(scan, "scripts", "alpha"))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
    expect(r.createDir).toMatchObject({ status: "scanned", count: 1 })
  })

  test.skipIf(process.platform === "win32")("a dangling skill marker still prunes support directories", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    fs.symlinkSync(path.join(scan, "missing"), path.join(scan, "SKILL.md"))
    fs.mkdirSync(path.join(scan, "scripts"))
    fs.renameSync(path.join(scan, "alpha"), path.join(scan, "scripts", "alpha"))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    expect(r.createDir).toMatchObject({ status: "scanned", count: 0 })
  })

  test.skipIf(process.platform === "win32")("resolves a symlink before its following parent segment", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const outside = path.join(w.root, "outside")
    fs.renameSync(scan, outside)
    fs.mkdirSync(path.join(outside, "child"))
    fs.symlinkSync(path.join(outside, "child"), path.join(w.hermes, "redirect"), "dir")
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = "redirect/.."
    const external = path.join(w.root, "external-child")
    fs.mkdirSync(external)
    fs.symlinkSync(external, path.join(w.hermes, "external-redirect"), "dir")
    config.skills.external_dirs.push("external-redirect/../skills/alpha")
    fs.writeFileSync(file, stringifyYaml(config))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
    expect(r.createDir).toMatchObject({ dir: outside, status: "scanned", count: 1 })
    expect(r.diff.externalDirs.remove.map((entry: { raw: string }) => entry.raw)).not.toContain("external-redirect/../skills/alpha")
  })

  test.skipIf(process.platform === "win32")("resolves a dangling symlink before its following parent segment", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    const outside = path.join(w.root, "outside")
    fs.mkdirSync(outside)
    fs.renameSync(scan, path.join(outside, "agent-skills"))
    fs.symlinkSync(path.join(outside, "missing"), path.join(w.hermes, "dangling"), "dir")
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = "dangling/../agent-skills"
    config.skills.external_dirs = ["dangling/../../skills/alpha"]
    fs.writeFileSync(file, stringifyYaml(config))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", mountedNow: true, afterApply: "shadowed-by-create-dir" })
    expect(r.createDir).toMatchObject({ dir: path.join(outside, "agent-skills"), status: "scanned", count: 1 })
  })

  test.skipIf(process.platform !== "win32")("expands a Windows home-relative create_dir without reading environment references", () => {
    const w = withCreateDir()
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = "~\\agent-skills"
    fs.writeFileSync(file, stringifyYaml(config))
    const main = path.resolve(import.meta.dir, "../../../src/main.ts")
    const result = Bun.spawnSync([process.execPath, main, "render", w.file, "dev", "hermes", "--target", w.hermes, "--json"], {
      cwd: w.root, env: { ...process.env, HOME: w.hermes, USERPROFILE: w.hermes }, stdout: "pipe", stderr: "pipe"
    })
    const r = json({ status: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() })
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("a grant already present in create_dir is not a conflicting copy", () => {
    const w = withCreateDir()
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = w.skills
    fs.writeFileSync(file, stringifyYaml(config))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    expect(r.createDir.shadows).toEqual([])
  })

  test.skipIf(process.platform === "win32")("a canonical local link wins over a different create_dir bundle", () => {
    const w = withCreateDir()
    fs.symlinkSync(path.join(w.skills, "alpha"), path.join(w.hermes, "skills", "alpha"), "dir")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "listed" })
    expect(r.createDir.shadows).toEqual([])
  })

  test("named-user create_dir paths report unresolved precedence", () => {
    const w = withCreateDir()
    const config = path.join(w.hermes, "config.yaml")
    fs.writeFileSync(config, "skills:\n  create_dir: ~fixture-user/agent-skills\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "unresolved-create-dir" })
    expect(r.createDir).toMatchObject({ dir: null, status: "unresolved", count: null })
  })

  test("reports unknown create_dir precedence when the configuration references the environment", () => {
    const w = withCreateDir()
    const manifest = JSON.parse(fs.readFileSync(w.file, "utf8"))
    manifest.base.push("epsilon")
    fs.writeFileSync(w.file, JSON.stringify(manifest))
    const file = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(file, "utf8"))
    config.skills.create_dir = process.platform === "win32" ? "%AGENT_SKILLS%" : "${AGENT_SKILLS}"
    config.skills.disabled.push("alpha")
    fs.writeFileSync(file, stringifyYaml(config))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "disabled" })
    expect(r.grants.find((grant: { name: string }) => grant.name === "hermes-agent")).toMatchObject({ afterApply: "unresolved-create-dir" })
    expect(r.grants.find((grant: { name: string }) => grant.name === "epsilon")).toMatchObject({
      afterApply: "unresolved-create-dir", disabledOnPlatforms: ["telegram"], detail: expect.stringContaining("on telegram")
    })
    expect(r.createDir).toMatchObject({ dir: null, status: "unresolved", count: null })
  })

  test.skipIf(process.platform === "win32")("out-of-bundle skill markers leave higher-tier precedence unresolved", () => {
    for (const tier of ["skills", "agent-skills"]) {
      const w = tier === "skills" ? fresh({ granted: ["alpha"] }) : withCreateDir()
      const root = path.join(w.hermes, tier)
      const marker = path.join(root, "alpha", "SKILL.md")
      fs.mkdirSync(path.dirname(marker), { recursive: true })
      if (fs.existsSync(marker)) fs.renameSync(marker, path.join(w.root, "former-marker.md"))
      fs.writeFileSync(path.join(root, "outside.md"), "---\nname: alpha\ndescription: boundary fixture\n---\n")
      fs.symlinkSync("../outside.md", marker)
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.grants[0]).toMatchObject({
        name: "alpha", afterApply: tier === "skills" ? "unresolved-local" : "unresolved-create-dir"
      })
    }
  })

  test.skipIf(process.platform === "win32")("incomplete external scans cannot imply an empty mount", () => {
    const w = fresh()
    const external = path.join(w.root, "external")
    const bundle = path.join(external, "linked")
    fs.mkdirSync(bundle, { recursive: true })
    fs.writeFileSync(path.join(external, "outside.md"), "---\nname: beta\ndescription: boundary fixture\n---\n")
    fs.symlinkSync("../outside.md", path.join(bundle, "SKILL.md"))
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), stringifyYaml({ skills: { external_dirs: [external] } }))
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.diff.externalDirs.remove).toEqual([{ raw: external, kind: "unresolved", names: [], incomplete: true }])
    expect(r.negativeControls).toMatchObject([{ raw: external, finding: expect.stringContaining("exposure is unknown") }])
    const visible = path.join(external, "visible")
    fs.mkdirSync(visible)
    fs.writeFileSync(path.join(visible, "SKILL.md"), "---\nname: gamma\ndescription: visible fixture\n---\n")
    const partial = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(partial.diff.externalDirs.remove).toEqual([{ raw: external, kind: "store", names: ["gamma"], incomplete: true }])
    expect(partial.negativeControls[0].finding).toMatch(/at least 1.*A1 violation.*full exposure is unknown/)
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an inaccessible profile-local root leaves precedence unresolved", () => {
    const w = fresh({ granted: ["alpha"] })
    const restricted = path.join(w.root, "restricted")
    const skills = path.join(restricted, "skills")
    fs.mkdirSync(restricted)
    fs.renameSync(path.join(w.hermes, "skills"), skills)
    fs.symlinkSync(skills, path.join(w.hermes, "skills"), "dir")
    fs.chmodSync(restricted, 0)
    try {
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "unresolved-local" })
    } finally {
      fs.chmodSync(restricted, 0o700)
    }
  })

  test("a root skill does not hide nested exposure in proposed or configured mounts", () => {
    const w = fresh({ granted: ["alpha"] })
    const mount = path.join(w.skills, "alpha")
    const nested = path.join(mount, "nested")
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(nested, "SKILL.md"), "---\nname: nested\ndescription: fixture\n---\n")
    const config = path.join(w.hermes, "config.yaml")
    const render = () => json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    fs.writeFileSync(config, stringifyYaml({ skills: { external_dirs: [] } }))
    const proposed = render()
    expect(proposed.diff.externalDirs.add).toEqual([mount])
    expect(proposed.negativeControls).toMatchObject([{ raw: mount, finding: expect.stringMatching(/whole-store mount exposes 2.*A1 violation/) }])
    fs.writeFileSync(config, stringifyYaml({ skills: { external_dirs: [mount] } }))
    const existing = render()
    expect(existing.diff.changed).toBe(false)
    expect(existing.negativeControls).toEqual(proposed.negativeControls)
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("inaccessible child directories report unknown external exposure", () => {
    const w = fresh()
    const external = path.join(w.root, "external")
    const child = path.join(external, "restricted")
    fs.mkdirSync(child, { recursive: true })
    fs.writeFileSync(path.join(child, "SKILL.md"), "---\nname: alpha\ndescription: unreadable fixture\n---\n")
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), stringifyYaml({ skills: { external_dirs: [external] } }))
    fs.chmodSync(child, 0)
    try {
      const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
      expect(r.diff.externalDirs.remove).toEqual([{ raw: external, kind: "unresolved", names: [], incomplete: true }])
      expect(r.negativeControls).toMatchObject([{ raw: external, finding: expect.stringContaining("exposure is unknown") }])
    } finally {
      fs.chmodSync(child, 0o700)
    }
  })

  test("only regular SKILL.md files contained within their own bundles count", () => {
    const w = withCreateDir()
    const scan = path.join(w.hermes, "agent-skills")
    fs.mkdirSync(path.join(scan, "directory", "SKILL.md"), { recursive: true })
    if (process.platform !== "win32") {
      const bundle = path.join(scan, "linked")
      fs.mkdirSync(bundle)
      fs.symlinkSync(path.join(w.hermes, "SOUL.md"), path.join(bundle, "SKILL.md"))
    }
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.createDir).toMatchObject({ status: "scanned", count: 1 })
    noSecrets(JSON.stringify(r))
  })

  test("applies a YAML merge that supplies create_dir", () => {
    const w = withCreateDir()
    fs.writeFileSync(path.join(w.hermes, "config.yaml"), "defaults: &defaults\n  create_dir: agent-skills\nskills:\n  <<: *defaults\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(r.grants[0]).toMatchObject({ name: "alpha", afterApply: "shadowed-by-create-dir" })
  })

  test("a create_dir equal to the local skills path counts as unset before the directory exists", () => {
    const w = fresh()
    const target = path.join(w.root, "new-profile")
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, "config.yaml"), "skills:\n  create_dir: skills\n")
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", target, "--json"))
    expect(r.createDir).toBeNull()
  })

  test("without create_dir the field is null; a value equal to the local skills dir counts as unset", () => {
    const w = fresh()
    expect(json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json")).createDir).toBeNull()
    const configFile = path.join(w.hermes, "config.yaml")
    const config = parseYaml(fs.readFileSync(configFile, "utf8"))
    config.skills.create_dir = "skills"
    fs.writeFileSync(configFile, stringifyYaml(config))
    expect(json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json")).createDir).toBeNull()
  })
})

describe("hprof render with local bindings (E22)", () => {
  test("canonical paths come from the bindings file and every origin is named; no bindings → no binding fields", () => {
    const w = fresh()
    // Portable grant manifest: machine-local values live only in the bindings file.
    const { stateRoot: _state, ...rest } = w.manifest
    const portable = {
      ...rest,
      sources: { authored: { origin: "authored", owner: "user" } },
      profiles: { dev: { purpose: "Render", add: [], exclude: [] } }
    }
    const portableFile = path.join(w.root, "profiles.portable.json")
    fs.writeFileSync(portableFile, JSON.stringify(portable, null, 2))
    const bindingsFile = path.join(w.root, "here.bindings.json")
    fs.writeFileSync(bindingsFile, JSON.stringify({
      version: 1,
      host: "render-host",
      stateRoot: w.state,
      sources: { authored: { root: w.skills } },
      profiles: { dev: { cwd: path.join(w.root, "work") } }
    }, null, 2))
    const run = (...extra: Array<string>) => {
      const r = Bun.spawnSync([process.execPath, path.resolve(import.meta.dir, "../../../src/main.ts"), "render", portableFile, "dev", "hermes", "--target", w.hermes, ...extra], {
        cwd: os.tmpdir(),
        env: { PATH: process.env.PATH!, HOME: os.tmpdir(), HPROF_HOST: "render-host" },
        stdout: "pipe",
        stderr: "pipe"
      })
      return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
    }
    const bound = json(run("--bindings", bindingsFile, "--json", "--host", os.hostname()))
    expect(bound.grants.map((g: any) => g.path)).toEqual(["alpha", "beta", "delta", "epsilon"].map((n) => path.join(w.skills, n)))
    expect(parseYaml(bound.fragment.text).skills.external_dirs[0]).toBe(path.join(w.skills, "alpha"))
    expect(bound.bindings).toEqual({ file: bindingsFile, host: "render-host", selectedBy: "flag" })
    expect(bound.pathOrigins).toMatchObject({
      "/stateRoot": `bindings:${bindingsFile}#render-host`,
      "/sources/authored/root": `bindings:${bindingsFile}#render-host`
    })
    // The bindings host LABEL and the --host target-machine check are distinct and both reported.
    expect(bound.targetHostCheck).toEqual({ expected: os.hostname(), actual: os.hostname() })
    const text = run("--bindings", bindingsFile)
    expect(text.status).toBe(0)
    expect(text.stdout.trimEnd().split("\n").at(-1)).toBe(`bindings: ${bindingsFile} (bindings host render-host, flag); target host check: not requested`)
    noSecrets(text.stdout + JSON.stringify(bound))
    // Without bindings the output carries no binding fields (fully machine-local manifest).
    const plain = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    expect(["bindings", "pathOrigins", "targetHostCheck"].filter((k) => k in plain)).toEqual([])
    expect(hprof("render", w.file, "dev", "hermes", "--target", w.hermes).stdout).not.toContain("bindings:")
  })
})

// ------------------------------------------------------------------------------------------------
// Real Hermes cross-check: Hermes' own discovery on a disposable COPY of the fixture profile.

const hermesInstall = path.join(os.homedir(), ".hermes", "hermes-agent")
const hermesPython = path.join(hermesInstall, "venv", "bin", "python")
const hermesRevision = "3158e0779add50282a6fa69e16e4eb2a26a9a623"
const hermesSkip = (() => {
  if (!fs.existsSync(hermesPython) || !fs.existsSync(path.join(hermesInstall, "tools", "skills_tool.py"))) {
    return `Hermes install not found at ${hermesInstall}`
  }
  try {
    const head = Bun.spawnSync(["git", "-C", hermesInstall, "rev-parse", "HEAD"])
    if (head.exitCode !== 0 || head.stdout.toString().trim() !== hermesRevision) return "Hermes source must be pinned to v1.0.4"
    const status = Bun.spawnSync(["git", "--no-optional-locks", "-C", hermesInstall, "status", "--porcelain"])
    if (status.exitCode !== 0 || status.stdout.toString().trim() !== "") return "Hermes v1.0.4 checkout has local changes"
  } catch {
    return "Cannot verify Hermes v1.0.4 source with git"
  }
  return undefined
})()
if (hermesSkip) console.warn(`[hermes-render] real Hermes cross-check skipped: ${hermesSkip}`)

/** Hermes' discovered skills for a HERMES_HOME (no network, no bytecode writes, disposable HOME). */
const hermesDiscovery = (home: string): Record<string, string> => {
  const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-hermes-home-")))
  try {
    const r = Bun.spawnSync([hermesPython, "-c", [
      "import sys, json",
      `sys.path.insert(0, ${JSON.stringify(hermesInstall)})`,
      "from tools.skills_tool import find_all_skills",
      "print(json.dumps({s['name']: s['description'] for s in find_all_skills()}))"
    ].join("\n")], {
      cwd: scratch,
      env: { PATH: "/usr/bin:/bin", HOME: scratch, HERMES_HOME: home, PYTHONDONTWRITEBYTECODE: "1" },
      stdout: "pipe",
      stderr: "pipe"
    })
    if (r.exitCode !== 0) throw new Error(r.stderr.toString())
    return JSON.parse(r.stdout.toString().trim().split("\n").at(-1)!)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
}

describe.skipIf(hermesSkip !== undefined)("real Hermes discovery agrees with the render (installed source, disposable profile copy)", () => {
  test("current config: whole-store mount exposes ungranted skills; applied fragment: predicted grant effects hold", () => {
    const w = fresh()
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json", "--runtime", path.join(os.homedir(), ".local", "bin", "hermes")))
    // The Git guard identifies the discovery checkout separately from launcher metadata.
    // A stamped-install fixture above verifies version reporting.
    expect(r.runtime.qualifiedAgainst).toBe("1.0.4")
    // Negative control on the CURRENT config: the store mount really exposes s1/s2 to Hermes.
    const copy = path.join(w.root, "profile-copy")
    fs.cpSync(w.hermes, copy, { recursive: true })
    const config = parseYaml(fs.readFileSync(path.join(copy, "config.yaml"), "utf8"))
    config.skills.external_dirs = config.skills.external_dirs.filter((d: string) => !d.includes("$"))
    fs.writeFileSync(path.join(copy, "config.yaml"), stringifyYaml(config))
    const current = hermesDiscovery(copy)
    expect(Object.keys(current)).toEqual(expect.arrayContaining(["s1", "s2", "alpha", "local-only", "beta"]))
    expect(current.delta).toBeUndefined()
    expect(current["archived-old"]).toBeUndefined()

    // The test (not hprof) applies the rendered fragment to the copy.
    config.skills.external_dirs = parseYaml(r.fragment.text).skills.external_dirs
    fs.writeFileSync(path.join(copy, "config.yaml"), stringifyYaml(config))
    const after = hermesDiscovery(copy)
    expect(after.s1).toBeUndefined()
    expect(after.s2).toBeUndefined()
    for (const grant of r.grants) {
      if (grant.afterApply === "listed") expect(after[grant.name]).toBe(`fixture ${grant.name}`)
      if (grant.afterApply === "shadowed-by-local") expect(after[grant.name]).toBe("local copy")
      if (grant.afterApply === "disabled") expect(after[grant.name]).toBeUndefined()
      // platform_disabled applies to messaging platforms; the CLI context has none.
      if (grant.afterApply === "disabled-on-platform") expect(after[grant.name]).toBe(`fixture ${grant.name}`)
    }
    expect(after["local-only"]).toBe("fixture local-only")
    // The original fixture profile was never touched.
    expect(fs.readFileSync(path.join(w.hermes, "config.yaml"), "utf8")).toContain(w.store)
  }, 60_000)
})

describe.skipIf(hermesSkip !== undefined)("real Hermes agrees with the create_dir and essential-skill predictions", () => {
  test("create_dir copy wins over the external grant; hermes-agent stays listed while disabled", () => {
    const w = withCreateDir()
    const r = json(hprof("render", w.file, "dev", "hermes", "--target", w.hermes, "--json"))
    const copy = path.join(w.root, "profile-copy")
    fs.cpSync(w.hermes, copy, { recursive: true })
    const configFile = path.join(copy, "config.yaml")
    const config = parseYaml(fs.readFileSync(configFile, "utf8"))
    config.skills.external_dirs = parseYaml(r.fragment.text).skills.external_dirs
    fs.writeFileSync(configFile, stringifyYaml(config))
    const after = hermesDiscovery(copy)
    expect(after.alpha).toBe("create_dir copy")
    expect(after["hermes-agent"]).toBe("fixture hermes-agent")
    const skill = path.join(copy, "agent-skills", "alpha", "SKILL.md")
    fs.writeFileSync(skill, fs.readFileSync(skill, "utf8").replace("name: alpha", "name: alpha-renamed"))
    const afterRename = hermesDiscovery(copy)
    expect(afterRename.alpha).toBeUndefined()
    expect(afterRename["alpha-renamed"]).toBe("create_dir copy")
  }, 60_000)
})
