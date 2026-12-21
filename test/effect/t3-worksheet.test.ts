// T3 manual-native-UI worksheet review (A30–A34 as refined for native UI).
// The production preview binds an operator-transcribed review document to the
// actual preparation worksheet; synthetic explicit qualification then drives
// the pure reducer through create/acknowledge/repeat/adoption/conflict/
// interruption/orphan transitions. Synthetic registration, manifest and Pi
// package metadata only: no T3 settings, browser, provider or credential.
// A reviewed decision here is not evidence that T3 created anything.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import * as path from "node:path"
import { Result } from "effect"
import { fixture, type Fixture } from "./domain/fixture.ts"
import { main } from "./launch/helpers.ts"
import { acknowledge, type Acknowledgment, type ObservedRow, review, type Review, type ReviewRow } from "../../src/integrations/t3/worksheet.ts"
import { QUALIFIED_PLATFORMS } from "../../src/integrations/t3/facade.ts"

const NODE = Bun.which("node")
const NODE24 = NODE !== null && /^v24\./.test(spawnSync(NODE, ["--version"], { encoding: "utf8" }).stdout)

/** 18 canonical profiles (one aliased) bound to a synthetic Pi 1.4.0 package. */
const PROFILES = ["dev", ...Array.from({ length: 17 }, (_, i) => `role-${String(i + 1).padStart(2, "0")}`)]
interface T3Fixture extends Fixture { readonly config: string; readonly bin: string }
const t3Fixture = (): T3Fixture => {
  const f = fixture()
  const piRoot = path.join(f.root, "pi-package")
  fs.mkdirSync(piRoot)
  fs.writeFileSync(path.join(piRoot, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "1.4.0" }))
  f.data.version = 2
  f.data.native = { pi: { package: { root: piRoot, node: NODE ?? "/missing/node" } } }
  for (const id of PROFILES.slice(1)) f.data.profiles[id] = { purpose: `Synthetic ${id}`, cwd: path.join(f.root, "work"), add: [], exclude: [], ...(id === "role-01" ? { aliases: ["first"] } : {}) }
  f.save()
  const config = path.join(f.root, "config", "default.json")
  fs.mkdirSync(path.dirname(config))
  fs.writeFileSync(config, JSON.stringify({ version: 1, manifest: f.file }))
  return { ...f, config, bin: path.join(f.root, "state", "integrations", "t3", "bin") }
}
const cli = (f: T3Fixture, args: ReadonlyArray<string>) => {
  const { HPROF_BINDINGS: _b, ...rest } = process.env
  const r = Bun.spawnSync([process.execPath, main, ...args], { cwd: f.root, env: { ...rest, HPROF_CONFIG: f.config }, stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
const json = (r: { code: number; out: string; err: string }) => { expect(r.code, r.err).toBe(0); return JSON.parse(r.out) }
const writeReview = (f: T3Fixture, document: object) => {
  const file = path.join(f.root, `review-${Math.random().toString(36).slice(2)}.json`)
  fs.writeFileSync(file, JSON.stringify(document))
  return file
}

/** Historical, unrelated and default rows the worksheet must never touch. */
const HISTORICAL: ReadonlyArray<ObservedRow> = [
  { id: "pi-ux-expert-opus", driver: "pi", binaryPath: "/opt/legacy/pi-ux-expert-opus", launchArgs: "--profile ux", displayName: "UI Expert (Opus)" },
  { id: "pi-ux-expert-gpt-6-sol", driver: "pi", binaryPath: "/opt/legacy/pi-ux-expert-sol", launchArgs: "", displayName: "UI Expert (Sol)" },
  { id: "codex", driver: "codex", binaryPath: "codex", launchArgs: "", displayName: "Codex" },
  { id: "pi", driver: "pi", binaryPath: "pi", launchArgs: "", displayName: "Pi" }
]
const HISTORICAL_IDS = HISTORICAL.map((o) => o.id).sort()

const ok = <A, E>(r: Result.Result<A, E>): A => { if (Result.isFailure(r)) throw r.failure; return r.success }
const fails = <A, E extends { code: string; message: string }>(r: Result.Result<A, E>) => {
  if (Result.isSuccess(r)) throw new Error("expected a refusal")
  return r.failure
}

/** Synthetic stand-in for T3's Add provider dialog: id derived from the label, suffixed when taken; enabled row. */
const nativeCreate = (observed: ReadonlyArray<ObservedRow>, d: { displayName: string; binaryPath: string }): ObservedRow => {
  const base = d.displayName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
  let id = base
  for (let n = 2; observed.some((o) => o.id === id); n++) id = `${base}-${n}`
  return { id, driver: "pi", binaryPath: d.binaryPath, launchArgs: "", displayName: d.displayName }
}

/** Actual preparation worksheet (production CLI) mapped to reducer rows with an explicit synthetic qualification. */
const qualifiedRows = (worksheet: ReadonlyArray<any>, ready: (key: string) => boolean): Array<ReviewRow> =>
  worksheet.map((r) => ({ logicalKey: r.logicalKey, displayName: r.displayName, suggestedSlug: r.suggestedSlug, driver: r.driver, binaryPath: r.binaryPath, launchArgs: r.launchArgs, ready: ready(r.logicalKey) }))

/** Operator loop: create every reviewed `create` natively, acknowledging each actual id. */
const rollout = (subject: Review, observed: ReadonlyArray<ObservedRow>, acks: ReadonlyArray<Acknowledgment>, stopAfter = Infinity) => {
  let rows = [...observed]
  let current = [...acks]
  let done = 0
  for (const d of subject.decisions) {
    if (d.action !== "create" || done >= stopAfter) continue
    const created = nativeCreate(rows, d)
    rows = [...rows, created]
    current = [...ok(acknowledge(subject, current, { logicalKey: d.logicalKey, actualInstanceId: created.id, observed: rows }))]
    done++
  }
  return { observed: rows, acknowledgments: current }
}

describe("T3 worksheet review bound to the actual preparation", () => {
  test("A30: 18 x 2 canonical logical rows; without installed facades the real review requests zero creates and writes nothing", () => {
    const f = t3Fixture()
    const file = writeReview(f, { version: 1, observed: HISTORICAL, acknowledgments: [] })
    const p = json(cli(f, ["t3-pi-prepare", "--variant", "all", "--review", file, "--json"]))
    expect(p.counts.logicalRows).toBe(36)
    expect(p.counts.t3Creatable).toBe(0)
    expect(p.worksheet.map((r: any) => r.logicalKey)).toEqual(PROFILES.sort().flatMap((id) => [`${id}/pi`, `${id}/claude-bridge`]))
    // No alias duplication; every row driver pi, stable absolute facade path, empty launchArgs; T3 state untouched.
    expect(p.worksheet.some((r: any) => r.profile === "first")).toBe(false)
    for (const r of p.worksheet) {
      expect([r.driver, r.launchArgs, path.isAbsolute(r.binaryPath), r.t3]).toEqual(["pi", "", true, { state: "UNAPPLIED", create: false, actualInstanceId: null }])
    }
    expect(p.review.counts).toEqual({ noOp: 0, adopt: 0, create: 0, unapplied: 36, conflict: 0 })
    expect(new Set(p.review.decisions.map((d: any) => d.action))).toEqual(new Set(["unapplied"]))
    expect(p.review.untouched).toEqual(HISTORICAL_IDS)
    expect(p.review.rollback).toEqual([])
    expect("registered" in p).toBe(false)
    expect(fs.existsSync(path.join(f.root, "state"))).toBe(false)
    // The review document never changes the preview id that governs facade apply.
    expect(p.previewId).toBe(json(cli(f, ["t3-pi-prepare", "--variant", "all", "--json"])).previewId)
  })

  // Applying facades needs a qualified launcher host; elsewhere apply is refused (platform-unqualified).
  test.skipIf(!NODE24 || !QUALIFIED_PLATFORMS.includes(process.platform))("A30: installed ordinary facades on a qualified host request one native create per row", () => {
    const f = t3Fixture()
    const first = json(cli(f, ["t3-pi-prepare", "--variant", "pi", "--json"]))
    json(cli(f, ["t3-pi-prepare", "--variant", "pi", "--apply", "--expect", first.previewId, "--json"]))
    const file = writeReview(f, { version: 1, observed: [], acknowledgments: [] })
    const p = json(cli(f, ["t3-pi-prepare", "--variant", "pi", "--review", file, "--json"]))
    expect(p.counts.unchanged).toBe(18)
    expect(p.counts.t3Creatable).toBe(18)
    expect(p.review.counts).toEqual({ noOp: 0, adopt: 0, create: 18, unapplied: 0, conflict: 0 })
  })

  test("review is preview-only, strictly shaped and never echoes transcribed values", () => {
    const f = t3Fixture()
    const good = writeReview(f, { version: 1, observed: [], acknowledgments: [] })
    const apply = cli(f, ["t3-pi-prepare", "--variant", "pi", "--review", good, "--apply", "--expect", "x", "--json"])
    expect(apply.code).not.toBe(0)
    expect(apply.out + apply.err).toContain("T3_REVIEW_INVALID")
    const leaky = writeReview(f, { version: 1, observed: [{ ...HISTORICAL[0], environment: { API_KEY: "canary-s3cr3t" } }], acknowledgments: [] })
    const refused = cli(f, ["t3-pi-prepare", "--variant", "pi", "--review", leaky, "--json"])
    expect(refused.code).not.toBe(0)
    expect(refused.out + refused.err).toContain("T3_REVIEW_INVALID")
    expect(refused.out + refused.err).not.toContain("canary-s3cr3t")
    const absent = cli(f, ["t3-pi-prepare", "--variant", "pi", "--review", path.join(f.root, "absent.json"), "--json"])
    expect(absent.code).not.toBe(0)
    expect(absent.out + absent.err).toContain("T3_REVIEW_INVALID")
    expect(fs.existsSync(path.join(f.root, "state"))).toBe(false)
  })

  test("A34: acknowledgments for unregistered profiles are review-only orphans; out-of-scope keys are not", () => {
    const f = t3Fixture()
    const worksheet = json(cli(f, ["t3-pi-prepare", "--variant", "all", "--json"])).worksheet
    const devPi = worksheet.find((r: any) => r.logicalKey === "dev/pi")
    const gone = { id: "hprof-retired-pi", driver: "pi", binaryPath: path.join(f.bin, "retired--pi"), launchArgs: "", displayName: "hprof retired (Pi)" }
    const file = writeReview(f, {
      version: 1,
      observed: [...HISTORICAL, gone],
      acknowledgments: [
        { logicalKey: "retired/pi", actualInstanceId: gone.id, driver: "pi", binaryPath: gone.binaryPath, launchArgs: "", via: "created" },
        { logicalKey: "dev/claude-bridge", actualInstanceId: "hprof-dev-bridge", driver: "pi", binaryPath: devPi.binaryPath.replace("--pi", "--claude-bridge"), launchArgs: "", via: "created" }
      ]
    })
    const p = json(cli(f, ["t3-pi-prepare", "--variant", "pi", "--review", file, "--json"]))
    expect(p.review.orphans).toEqual([{ logicalKey: "retired/pi", actualInstanceId: gone.id, observed: true }])
    expect(p.review.decisions.map((d: any) => d.logicalKey)).not.toContain("retired/pi")
    expect(p.review.untouched).toEqual(HISTORICAL_IDS)
    expect(p.review.counts.create).toBe(0)
    expect(p.orphans).toEqual([])
  })
})

describe("T3 worksheet reducer with synthetic explicit qualification", () => {
  const setup = () => {
    const f = t3Fixture()
    const worksheet = json(cli(f, ["t3-pi-prepare", "--variant", "all", "--json"])).worksheet as Array<any>
    const registered = worksheet.map((r) => r.logicalKey)
    const rows = (ready: (key: string) => boolean) => qualifiedRows(worksheet, ready)
    const run = (input: { rows: ReadonlyArray<ReviewRow>; observed: ReadonlyArray<ObservedRow>; acknowledgments: ReadonlyArray<Acknowledgment> }) => review({ registered, ...input })
    return { f, worksheet, registered, rows, run }
  }
  const all = () => true
  const ordinary = (key: string) => key.endsWith("/pi")

  test("A31: staged 18 ordinary then 18 Bridge creates bind 36 actual ids; a second complete review requests zero creates", () => {
    const { rows, run } = setup()
    // Only qualified rows request native creation; unqualified Bridge rows stay unapplied.
    const stage1 = ok(run({ rows: rows(ordinary), observed: HISTORICAL, acknowledgments: [] }))
    expect(stage1.counts).toEqual({ noOp: 0, adopt: 0, create: 18, unapplied: 18, conflict: 0 })
    const afterOrdinary = rollout(stage1, HISTORICAL, [])
    const repeatOrdinary = ok(run({ rows: rows(ordinary), ...afterOrdinary }))
    expect(repeatOrdinary.counts).toEqual({ noOp: 18, adopt: 0, create: 0, unapplied: 18, conflict: 0 })

    const stage2 = ok(run({ rows: rows(all), ...afterOrdinary }))
    expect(stage2.counts).toEqual({ noOp: 18, adopt: 0, create: 18, unapplied: 0, conflict: 0 })
    const complete = rollout(stage2, afterOrdinary.observed, afterOrdinary.acknowledgments)
    expect(complete.acknowledgments).toHaveLength(36)
    for (const a of complete.acknowledgments) {
      const row = rows(all).find((r) => r.logicalKey === a.logicalKey)!
      // Actual T3 ids are acknowledged, not assumed to equal the suggested hprof slug.
      expect(complete.observed.find((o) => o.id === a.actualInstanceId)).toEqual({ id: a.actualInstanceId, driver: "pi", binaryPath: row.binaryPath, launchArgs: "", displayName: row.displayName })
    }

    const second = ok(run({ rows: rows(all), ...complete }))
    expect(second.counts).toEqual({ noOp: 36, adopt: 0, create: 0, unapplied: 0, conflict: 0 })
    expect(second.untouched).toEqual(HISTORICAL_IDS)
    expect(second.rollback.map((b) => b.actualInstanceId).sort()).toEqual(complete.acknowledgments.map((a) => a.actualInstanceId).sort())
    expect(second.rollback.some((b) => HISTORICAL_IDS.includes(b.actualInstanceId))).toBe(false)
    // Deterministic: the same review yields the same receipt.
    expect(ok(run({ rows: rows(all), ...complete }))).toEqual(second)
  })

  test("A32: matching unacknowledged rows need explicit adoption; nothing is inferred from labels or created as a suffix duplicate", () => {
    const { rows, run } = setup()
    const target = rows(all).find((r) => r.logicalKey === "dev/pi")!
    const only = (key: string): boolean => key === "dev/pi"
    const subset = rows(all).filter((r) => r.logicalKey === "dev/pi")
    const exactRow: ObservedRow = { id: "operator-made", driver: "pi", binaryPath: target.binaryPath, launchArgs: "", displayName: "something else" }

    const adopt = ok(run({ rows: subset, observed: [...HISTORICAL, exactRow], acknowledgments: [] }))
    expect(adopt.decisions).toEqual([{ logicalKey: "dev/pi", action: "adopt", candidateId: "operator-made", binaryPath: target.binaryPath }])
    expect(fails(acknowledge(adopt, [], { logicalKey: "dev/pi", actualInstanceId: "pi", observed: [...HISTORICAL, exactRow] })).code).toBe("T3_ACK_REFUSED")
    const adopted = ok(acknowledge(adopt, [], { logicalKey: "dev/pi", actualInstanceId: "operator-made", observed: [...HISTORICAL, exactRow] }))
    expect(adopted).toEqual([{ logicalKey: "dev/pi", actualInstanceId: "operator-made", driver: "pi", binaryPath: target.binaryPath, launchArgs: "", via: "adopted" }])
    expect(ok(run({ rows: subset, observed: [...HISTORICAL, exactRow], acknowledgments: adopted })).decisions[0]!.action).toBe("no-op")

    const conflict = (observed: ReadonlyArray<ObservedRow>, acks: ReadonlyArray<Acknowledgment> = [], ready = only) => {
      const d = ok(run({ rows: rows(ready).filter((r) => r.logicalKey === "dev/pi"), observed: [...HISTORICAL, ...observed], acknowledgments: acks })).decisions[0]!
      expect(d.action).toBe("conflict")
      return d.action === "conflict" ? { reasons: d.reasons, ids: d.ids } : undefined
    }
    expect(conflict([{ ...exactRow, binaryPath: "/elsewhere", displayName: target.displayName }])).toEqual({ reasons: ["label-collision"], ids: ["operator-made"] })
    expect(conflict([{ ...exactRow, id: target.suggestedSlug, binaryPath: "/elsewhere" }])).toEqual({ reasons: ["label-collision"], ids: [target.suggestedSlug] })
    expect(conflict([{ ...exactRow, launchArgs: "--offline" }])).toEqual({ reasons: ["path-collision"], ids: ["operator-made"] })
    expect(conflict([{ ...exactRow, driver: "codex" }])).toEqual({ reasons: ["path-collision"], ids: ["operator-made"] })
    expect(conflict([exactRow, { ...exactRow, id: "operator-made-2" }])).toEqual({ reasons: ["ambiguous"], ids: ["operator-made", "operator-made-2"] })
    // A Bridge-style row created before qualification is never adopted.
    expect(conflict([exactRow], [], () => false)).toEqual({ reasons: ["unqualified-row-present"], ids: ["operator-made"] })
    // Acknowledged rows: edited, missing, duplicated, path changed or claimed by another key.
    expect(conflict([{ ...exactRow, launchArgs: "--x" }], adopted)).toEqual({ reasons: ["edited"], ids: ["operator-made"] })
    expect(conflict([], adopted)).toEqual({ reasons: ["acknowledged-missing"], ids: [] })
    expect(conflict([exactRow, { ...exactRow, id: "operator-made-2" }], adopted)).toEqual({ reasons: ["duplicate"], ids: ["operator-made", "operator-made-2"] })
    expect(conflict([exactRow], [{ ...adopted[0]!, binaryPath: "/old/state/dev--pi" }])).toEqual({ reasons: ["acknowledged-fields-changed"], ids: ["operator-made"] })
    expect(conflict([exactRow], [{ ...adopted[0]!, logicalKey: "role-01/pi" }])).toEqual({ reasons: ["acknowledged-by-other-key"], ids: ["operator-made"] })
    // Inconsistent review input stops the whole review.
    expect(fails(run({ rows: subset, observed: [exactRow, exactRow], acknowledgments: [] })).code).toBe("T3_REVIEW_INVALID")
    expect(fails(run({ rows: subset, observed: [], acknowledgments: [adopted[0]!, { ...adopted[0]!, logicalKey: "role-01/pi" }] })).code).toBe("T3_REVIEW_INVALID")
  })

  test("A33: interruption after every acknowledgment resumes only missing logical keys; create-without-ack resumes as adoption", () => {
    const { rows, run } = setup()
    const first = ok(run({ rows: rows(all), observed: HISTORICAL, acknowledgments: [] }))
    const creates = first.decisions.filter((d) => d.action === "create").map((d) => d.logicalKey)
    expect(creates).toHaveLength(36)
    for (let k = 0; k <= 36; k++) {
      const partial = rollout(first, HISTORICAL, [], k)
      const resumed = ok(run({ rows: rows(all), ...partial }))
      const acked = new Set(partial.acknowledgments.map((a) => a.logicalKey))
      expect(resumed.counts).toEqual({ noOp: k, adopt: 0, create: 36 - k, unapplied: 0, conflict: 0 })
      expect(resumed.decisions.filter((d) => d.action === "create").map((d) => d.logicalKey)).toEqual(creates.filter((key) => !acked.has(key)))
      if (k === 36) expect(rollout(resumed, partial.observed, partial.acknowledgments).acknowledgments).toEqual(partial.acknowledgments)
    }

    // Interrupted between the native create and its acknowledgment: never created again, explicit adoption instead.
    const target = first.decisions.find((d) => d.logicalKey === "dev/pi")!
    if (target.action !== "create") throw new Error("expected create")
    const made = nativeCreate(HISTORICAL, target)
    const resumed = ok(run({ rows: rows(all), observed: [...HISTORICAL, made], acknowledgments: [] }))
    expect(resumed.decisions.find((d) => d.logicalKey === "dev/pi")).toEqual({ logicalKey: "dev/pi", action: "adopt", candidateId: made.id, binaryPath: target.binaryPath })
    expect(resumed.counts).toEqual({ noOp: 0, adopt: 1, create: 35, unapplied: 0, conflict: 0 })

    // Acknowledgment refuses anything the review did not authorize.
    const observed = [...HISTORICAL, made]
    expect(fails(acknowledge(first, [], { logicalKey: "dev/pi", actualInstanceId: "pi", observed })).message).toContain("exact owned fields")
    expect(fails(acknowledge(first, [], { logicalKey: "dev/pi", actualInstanceId: made.id, observed: HISTORICAL })).code).toBe("T3_ACK_REFUSED")
    expect(fails(acknowledge(first, [], { logicalKey: "dev/pi", actualInstanceId: made.id, observed: [...observed, { ...made, id: `${made.id}-2` }] })).message).toContain("more than one new")
    const once = ok(acknowledge(first, [], { logicalKey: "dev/pi", actualInstanceId: made.id, observed }))
    expect(fails(acknowledge(first, once, { logicalKey: "dev/pi", actualInstanceId: made.id, observed })).message).toContain("already acknowledged")
    // A pre-existing unrelated row edited to the facade path after review is not a creation.
    const role01 = first.decisions.find((d) => d.logicalKey === "role-01/pi")!
    if (role01.action !== "create") throw new Error("expected create")
    const repointed = HISTORICAL.map((o) => o.id === "pi" ? { ...o, binaryPath: role01.binaryPath } : o)
    expect(fails(acknowledge(first, [], { logicalKey: "role-01/pi", actualInstanceId: "pi", observed: repointed })).message).toContain("did not exist at review time")
    const noop = ok(run({ rows: rows(all), observed, acknowledgments: once }))
    expect(fails(acknowledge(noop, once, { logicalKey: "dev/pi", actualInstanceId: made.id, observed })).message).toContain("reviewed as no-op")
    expect(fails(acknowledge(noop, once, { logicalKey: "missing/pi", actualInstanceId: "x", observed })).message).toContain("not in the reviewed")
  })

  test("acknowledgment refuses a fresh observation where another current row also uses the facade path", () => {
    const row: ReviewRow = { logicalKey: "ui-expert/pi", displayName: "hprof ui-expert Pi", suggestedSlug: "hprof-ui-expert-pi", driver: "pi", binaryPath: "/facade", launchArgs: "", ready: true }
    const before: ObservedRow = { id: "existing", driver: "pi", binaryPath: "/unrelated", launchArgs: "", displayName: "unrelated" }
    const made: ObservedRow = { id: "new", driver: "pi", binaryPath: "/facade", launchArgs: "", displayName: row.displayName }
    const create = ok(review({ rows: [row], registered: [row.logicalKey], observed: [before], acknowledgments: [] }))
    expect(create.decisions[0]!.action).toBe("create")
    // A pre-existing row repointed to the facade since review collides with the new row.
    expect(fails(acknowledge(create, [], { logicalKey: row.logicalKey, actualInstanceId: "new", observed: [{ ...before, binaryPath: "/facade" }, made] })).code).toBe("T3_ACK_REFUSED")
    // A fresh observation repeating the acknowledged id is the same ambiguity.
    expect(fails(acknowledge(create, [], { logicalKey: row.logicalKey, actualInstanceId: "new", observed: [before, made, { ...made, displayName: "copy" }] })).code).toBe("T3_ACK_REFUSED")
    // Adoption: another row moved onto the facade path after review is the same collision.
    const adopt = ok(review({ rows: [row], registered: [row.logicalKey], observed: [before, made], acknowledgments: [] }))
    expect(adopt.decisions[0]!.action).toBe("adopt")
    expect(fails(acknowledge(adopt, [], { logicalKey: row.logicalKey, actualInstanceId: "new", observed: [{ ...before, binaryPath: "/facade", launchArgs: "--x" }, made] })).code).toBe("T3_ACK_REFUSED")
    // Unrelated rows elsewhere remain irrelevant: the clean observations still acknowledge.
    expect(ok(acknowledge(create, [], { logicalKey: row.logicalKey, actualInstanceId: "new", observed: [{ ...before, launchArgs: "--edited" }, made] }))).toHaveLength(1)
    expect(ok(acknowledge(adopt, [], { logicalKey: row.logicalKey, actualInstanceId: "new", observed: [before, made] }))).toHaveLength(1)
  })

  test("A34: rename/removal and rollback stay review-only; unqualified Bridge rows are never created", () => {
    const { rows, run, registered } = setup()
    const complete = rollout(ok(run({ rows: rows(ordinary), observed: HISTORICAL, acknowledgments: [] })), HISTORICAL, [])
    // "dev" renamed to "developer": the old binding is an orphan suggestion, not a deletion or migration.
    const renamed = rows(ordinary).map((r) => r.logicalKey.startsWith("dev/")
      ? { ...r, logicalKey: r.logicalKey.replace("dev/", "developer/"), binaryPath: r.binaryPath.replace("dev--", "developer--"), displayName: r.displayName.replace("dev", "developer"), suggestedSlug: r.suggestedSlug.replace("dev", "developer") }
      : r)
    const after = ok(review({ rows: renamed, registered: registered.map((k) => k.replace(/^dev\//, "developer/")), ...complete }))
    const devAck = complete.acknowledgments.find((a) => a.logicalKey === "dev/pi")!
    expect(after.orphans).toEqual([{ logicalKey: "dev/pi", actualInstanceId: devAck.actualInstanceId, observed: true }])
    expect(after.counts).toEqual({ noOp: 17, adopt: 0, create: 1, unapplied: 18, conflict: 0 })
    expect(after.rollback.map((b) => b.logicalKey)).not.toContain("dev/pi")
    expect(after.rollback).toHaveLength(17)
    expect(after.untouched).toEqual(HISTORICAL_IDS)
    // Bridge rows stay unapplied while unqualified, whatever else is present.
    expect(after.decisions.filter((d) => d.logicalKey.endsWith("/claude-bridge")).every((d) => d.action === "unapplied")).toBe(true)
  })
})
