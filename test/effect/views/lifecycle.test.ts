// Scoped lock lifetime, step-group interruption policy, extensible generated
// files, and the Pi-preference view cases ported from test/preferences.test.js.
import { describe, expect, test } from "bun:test"
import { Deferred, Effect, Exit, Fiber } from "effect"
import { systemError } from "effect/PlatformError"
import * as fs from "node:fs"
import * as path from "node:path"
import { withLease, withLock } from "../../../src/views/lock.ts"
import { applyView, recoverView, removeView, rollbackView, viewLocation } from "../../../src/views/transactions.ts"
import { fixture } from "../domain/fixture.ts"
import { crash, current, failure, hprof, layer, linkType, realFs, realHost, replan, run } from "./helpers.ts"

describe("scoped writer lock", () => {
  test("released exactly once on success and failure; never a lock that is no longer ours", async () => {
    const f = fixture(); const p = await current(f); const root = viewLocation(p); const lock = path.join(root, ".lock")
    let removals = 0
    const fsHooks = { remove: (file: string, options?: any) => { if (file === lock) removals++; return realFs.remove(file, options) } }
    expect(await run(withLock(root, Effect.sync(() => fs.existsSync(lock))), { fs: fsHooks })).toBe(true)
    expect(fs.existsSync(lock)).toBe(false); expect(removals).toBe(1)
    await run(Effect.exit(withLock(root, Effect.fail("boom"))), { fs: fsHooks })
    expect(fs.existsSync(lock)).toBe(false); expect(removals).toBe(2)
    const foreign = JSON.stringify({ pid: 1, host: "x", token: "someone-else" })
    await run(withLock(root, Effect.sync(() => { fs.unlinkSync(lock); fs.writeFileSync(lock, foreign) })), { fs: fsHooks })
    expect(fs.readFileSync(lock, "utf8")).toBe(foreign); expect(removals).toBe(2)
  })

  test("an interrupt during a journaled step group takes effect only after the group commits", async () => {
    const f = fixture(); const p = await current(f); const root = viewLocation(p)
    const exit = await Effect.runPromise(Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const makeDirectory = (dir: string, options?: any) =>
        Effect.andThen(realFs.makeDirectory(dir, options), dir.endsWith("skills")
          ? Effect.andThen(Deferred.succeed(entered, undefined), Effect.sleep("50 millis"))
          : Effect.void)
      const fiber = yield* Effect.forkChild(applyView(p, replan(f)).pipe(Effect.provide(layer({ fs: { makeDirectory } }))))
      yield* Deferred.await(entered)
      return yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    }))
    expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
    expect(JSON.parse(fs.readFileSync(path.join(root, "receipt.json"), "utf8")).current).toBe(p.id)
    for (const leftover of ["journal.json", "receipt.json.next", ".lock"]) expect(fs.existsSync(path.join(root, leftover))).toBe(false)
  })
})

describe("session leases", () => {
  const applied = async () => {
    const f = fixture(); const p = await current(f); await run(applyView(p, replan(f)))
    const root = viewLocation(p)
    return { f, p, root, leases: path.join(root, "leases") }
  }

  test("a held lease makes every mutator refuse; a current plan may join; released exactly once", async () => {
    const { f, p, root, leases } = await applied()
    let removals = 0
    const fsHooks = { remove: (file: string, options?: any) => { if (file.startsWith(leases)) removals++; return realFs.remove(file, options) } }
    await run(withLease(root, Effect.void, () => Effect.promise(async () => {
      expect(fs.readdirSync(leases)).toHaveLength(1)
      expect(fs.existsSync(path.join(root, ".lock"))).toBe(false) // the gate is free while the session runs
      expect(await failure(removeView(p))).toMatch(/^VIEW_IN_USE: /)
      expect(await failure(rollbackView(p))).toMatch(/^VIEW_IN_USE: /)
      expect(await failure(applyView(p, replan(f)))).toMatch(/^VIEW_IN_USE: /)
      expect((await run(applyView(p, replan(f), { join: true }))).unchanged).toBe(true)
      // A second session of the same view holds its own lease.
      await run(withLease(root, Effect.void, () => Effect.sync(() => expect(fs.readdirSync(leases)).toHaveLength(2))), { fs: fsHooks })
      expect(fs.readdirSync(leases)).toHaveLength(1)
    })), { fs: fsHooks })
    expect(fs.readdirSync(leases)).toEqual([]); expect(removals).toBe(2)
    expect((await run(removeView(p))).removed).toBe(true)
  })

  test("a launch adds and switches to a changed plan beside running sessions; their generation stays intact", async () => {
    const { f, p, root } = await applied()
    f.data.profiles.dev.add = []; f.save(); const q = await current(f)
    await run(withLease(root, Effect.void, () => Effect.promise(async () => {
      expect(await failure(applyView(q, replan(f)))).toMatch(/^VIEW_IN_USE: /) // explicit apply still waits
      expect((await run(applyView(q, replan(f), { join: true }))).unchanged).toBe(false)
      expect(JSON.parse(fs.readFileSync(path.join(root, "receipt.json"), "utf8")).current).toBe(q.id)
      expect(fs.existsSync(path.join(root, "generations", p.id, "skills", "alpha"))).toBe(true) // still serving the running session
      expect((await run(applyView(p, replan(f, "dev").pipe(Effect.as(p)), { join: true }))).unchanged).toBe(false) // and back again
      expect(await failure(removeView(q))).toMatch(/^VIEW_IN_USE: /) // nothing a session uses is removed
    })))
  })

  test("recover finishes launch steps beside running sessions, but an interrupted removal waits for them", async () => {
    const { f, p, root } = await applied()
    expect(crash("remove", f.file, "remove", path.join("skills", "alpha"), 76)).toBe(76)
    const lease = path.join(root, "leases", "live.json")
    fs.mkdirSync(path.dirname(lease), { recursive: true }); fs.writeFileSync(lease, JSON.stringify({ pid: process.pid, host: realHost.identity.host, token: "live" }))
    expect(await failure(recoverView(p))).toMatch(/^VIEW_IN_USE: /)
    fs.rmSync(lease)
    expect(await run(recoverView(p))).toEqual({ recovered: true, committed: true })
  })

  test("the lease is released on failure and interruption; a failed admission registers nothing", async () => {
    const { root, leases } = await applied()
    await run(Effect.exit(withLease(root, Effect.void, () => Effect.fail("boom"))))
    expect(fs.readdirSync(leases)).toEqual([])
    const exit = await Effect.runPromise(Effect.gen(function*() {
      const entered = yield* Deferred.make<void>()
      const fiber = yield* Effect.forkChild(
        withLease(root, Effect.void, () => Effect.andThen(Deferred.succeed(entered, undefined), Effect.never)).pipe(Effect.provide(layer()))
      )
      yield* Deferred.await(entered)
      expect(fs.readdirSync(leases)).toHaveLength(1)
      return yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)))
    }))
    expect(Exit.isFailure(exit) && Exit.hasInterrupts(exit)).toBe(true)
    expect(fs.readdirSync(leases)).toEqual([])
    await run(Effect.exit(withLease(root, Effect.fail("not admitted"), () => Effect.void)))
    expect(fs.readdirSync(leases)).toEqual([]); expect(fs.existsSync(path.join(root, ".lock"))).toBe(false)
  })

  test("a dead same-host owner's lease is pruned; anything else fails closed", async () => {
    const { p, root, leases } = await applied()
    const ours = realHost.identity.host
    const lease = (name: string, content: string) => { fs.mkdirSync(leases, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(leases, name), content) }
    const record = (host: string) => JSON.stringify({ pid: 4242, host, token: "t" })
    const withState = (state: "alive" | "dead" | "unknown") => ({ host: { processState: () => Effect.succeed(state) } })
    lease("dead.json", record(ours))
    expect(await failure(removeView(p), withState("alive"))).toMatch(/^VIEW_IN_USE: /)
    expect(await failure(removeView(p), withState("unknown"))).toMatch(/^VIEW_IN_USE: /)
    expect(fs.existsSync(path.join(leases, "dead.json"))).toBe(true)
    fs.writeFileSync(path.join(leases, "dead.json"), record("another-host"))
    expect(await failure(removeView(p), withState("dead"))).toMatch(/^VIEW_IN_USE: /) // a foreign host's liveness is unknowable
    fs.writeFileSync(path.join(leases, "dead.json"), "not json")
    expect(await failure(removeView(p), withState("dead"))).toMatch(/^VIEW_IN_USE: /)
    fs.rmSync(path.join(leases, "dead.json"))
    fs.symlinkSync(path.join(root, "receipt.json"), path.join(leases, "link.json"))
    expect(await failure(removeView(p), withState("dead"))).toMatch(/^VIEW_IN_USE: /) // never followed
    fs.rmSync(path.join(leases, "link.json"))
    lease("dead.json", record(ours))
    expect((await run(removeView(p), withState("dead"))).removed).toBe(true)
    expect(fs.readdirSync(leases)).toEqual([])
  })

  test("OS metadata and a lease released during the scan never block a mutator", async () => {
    const { p, leases } = await applied()
    fs.mkdirSync(leases, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(leases, ".DS_Store"), "finder")
    // A session that exits between the listing and the read: listed, but gone when inspected.
    const readDirectory = (dir: string, options?: any) =>
      dir === leases ? Effect.map(realFs.readDirectory(dir, options), (names) => [...names, "released.json"]) : realFs.readDirectory(dir, options)
    expect(await failure(rollbackView(p), { fs: { readDirectory } })).toMatch(/^VIEW_NO_PREVIOUS: /) // got past the lease check
    expect((await run(removeView(p), { fs: { readDirectory } })).removed).toBe(true)
  })

  test("the VIEW_IN_USE message names the lease directory to inspect", async () => {
    const { p, root, leases } = await applied()
    await run(withLease(root, Effect.void, () => Effect.promise(async () => {
      expect(await failure(removeView(p))).toBe(`VIEW_IN_USE: view in use by a running session; stop it before changing the view (a lease left by a dead process on this host is cleared automatically; inspect ${leases} for any other)`)
    })))
  })

  test("a launch waits for a transaction holding the gate; a plain lock does not wait", async () => {
    const { root } = await applied()
    const admitted = await run(Effect.all([
      withLock(root, Effect.sleep("300 millis")),
      Effect.sleep("50 millis").pipe(Effect.andThen(withLease(root, Effect.void, () => Effect.succeed("ran"))))
    ], { concurrency: 2 }))
    expect(admitted[1]).toBe("ran")
    const impatient = await run(Effect.all([
      withLock(root, Effect.sleep("200 millis")),
      Effect.sleep("50 millis").pipe(Effect.andThen(Effect.flip(withLock(root, Effect.void))))
    ], { concurrency: 2 }))
    expect(impatient[1]).toMatchObject({ code: "VIEW_LOCKED" })
  })
})

describe("generated files declared by the plan", () => {
  const module = { relative: "hprof-mcp.mjs", content: "export default {}\n" }

  test("are written 0600, owned by hash, drift-checked and removed", async () => {
    const f = fixture(); const p = { ...(await current(f)), generated: [module] }
    const result = await run(applyView(p, replan(f)))
    const file = path.join(result.generation, module.relative)
    expect(fs.readFileSync(file, "utf8")).toBe(module.content)
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    const receipt = JSON.parse(fs.readFileSync(path.join(viewLocation(p), "receipt.json"), "utf8"))
    expect(Object.keys(receipt.generations[0].entries)).toEqual(["settings.json", "hprof-mcp.mjs", "skills/alpha", "skills/gamma"])
    fs.writeFileSync(file, "tampered")
    expect(await failure(removeView(p))).toBe("VIEW_DRIFT: owned entry drift: hprof-mcp.mjs")
    fs.writeFileSync(file, module.content)
    await run(removeView(p))
    expect(fs.existsSync(result.generation)).toBe(false)
  })

  test("unsafe or shadowing names are refused before any write", async () => {
    const f = fixture(); const base = await current(f)
    for (const generated of [[{ relative: "../escape.mjs", content: "" }], [{ relative: ".hidden", content: "" }], [{ relative: "settings.json", content: "" }], [{ relative: "skills", content: "" }], [{ relative: "a/b.mjs", content: "" }], [module, module]]) {
      expect(await failure(applyView({ ...base, generated }, replan(f)))).toBe("VIEW_UNSAFE_PATH: unsafe generated file name")
    }
    expect(fs.existsSync(f.data.stateRoot)).toBe(false)
  })

  test("an interrupted apply's generated file is removed by recover", async () => {
    const f = fixture(); const p = { ...(await current(f)), generated: [module] }
    const denied = { host: { linkDirectory: () => Effect.fail(systemError({ _tag: "PermissionDenied", module: "test", method: "linkDirectory" })) } }
    expect(await failure(applyView(p, replan(f)), denied)).toMatch(/^VIEW_LINK_UNSUPPORTED/)
    const dir = path.join(viewLocation(p), "generations", p.id)
    expect(fs.existsSync(path.join(dir, module.relative))).toBe(true)
    expect(await run(recoverView(p))).toEqual({ recovered: true, committed: false })
    expect(fs.existsSync(dir)).toBe(false)
  })
})

describe("Pi preferences in owned views (port of test/preferences.test.js; native run is Phase 3)", () => {
  test("two profiles apply distinct declared preferences without changing curation or ordinary settings", async () => {
    const f = fixture()
    f.data.profiles.dev.settings = { pi: { defaultProvider: "anthropic", defaultModel: "fixture-model-a", defaultThinkingLevel: "low", quietStartup: false } }
    f.data.profiles.other = structuredClone(f.data.profiles.dev)
    f.data.profiles.other.settings.pi = { defaultProvider: "openai", defaultModel: "fixture-model-b", defaultThinkingLevel: "high", quietStartup: "header" }
    f.save()
    const ordinary = path.join(f.root, "work/.pi/settings.json"); fs.mkdirSync(path.dirname(ordinary), { recursive: true })
    fs.writeFileSync(ordinary, '{"quietStartup":true}'); const original = fs.readFileSync(ordinary)
    const plans = ["dev", "other"].map((id) => { const r = hprof("plan", f.file, id, "--json"); expect(r.status).toBe(0); return JSON.parse(r.stdout) })
    expect(fs.existsSync(f.data.stateRoot)).toBe(false); expect(plans[0].privateRoot).not.toBe(plans[1].privateRoot)
    for (const [i, id] of ["dev", "other"].entries()) {
      expect(hprof("apply", f.file, id).status).toBe(0)
      const settings = JSON.parse(fs.readFileSync(path.join(plans[i].privateRoot, "settings.json"), "utf8"))
      for (const [key, value] of Object.entries(f.data.profiles[id].settings.pi)) expect(settings[key]).toEqual(value)
      expect(settings.skills).toEqual([]); expect(settings.packages).toEqual([]); expect(settings.defaultProjectTrust).toBe("never")
    }
    expect(fs.readFileSync(ordinary)).toEqual(original)
  })

  test("preference fields/types are explicit; discovery/root/env/auth and other-agent preferences fail before writes", () => {
    const f = fixture()
    const attempts = [{ pi: { skills: [] } }, { pi: { packages: [] } }, { pi: { extensions: [] } }, { pi: { prompts: [] } }, { pi: { themes: [] } }, { pi: { defaultProjectTrust: "always" } }, { pi: { sessionDir: "/outside" } }, { pi: { env: { API_KEY: "not-allowed" } } }, { pi: { auth: {} } }, { pi: { defaultProvider: 1 } }, { pi: { defaultModel: "" } }, { pi: { defaultModel: "bad\nvalue" } }, { pi: { defaultThinkingLevel: "superhigh" } }, { pi: { quietStartup: "yes" } }, { claude: { quietStartup: true } }]
    for (const settings of attempts) {
      f.data.profiles.dev.settings = settings; f.save()
      for (const command of ["plan", "apply"]) {
        const r = hprof(command, f.file, "dev")
        expect(r.status).toBe(1); expect(r.stderr).toMatch(/^hprof: error\[MANIFEST_INVALID\]/); expect(r.stderr).not.toContain("not-allowed")
      }
      expect(fs.existsSync(f.data.stateRoot)).toBe(false)
    }
  }, 60_000)

  test("changing preferences replaces the owned native settings in place and preserves native/unowned state", () => {
    const f = fixture(); f.data.profiles.dev.settings = { pi: { defaultModel: "fixture-model-a", quietStartup: true } }; f.save()
    const p = JSON.parse(hprof("plan", f.file, "dev", "--json").stdout)
    expect(hprof("apply", f.file, "dev").status).toBe(0)
    const nativeFile = path.join(p.privateRoot, "settings.json")
    fs.writeFileSync(path.join(p.privateRoot, "auth.json"), "fixture-only")
    fs.symlinkSync(path.join(f.root, "manual"), path.join(p.privateRoot, "user-link"), linkType)
    f.data.profiles.dev.settings.pi.defaultModel = "fixture-model-b"; f.save()
    const changed = hprof("apply", f.file, "dev")
    expect(changed).toMatchObject({ status: 0, stderr: "" }) // no explicit remove step
    expect(JSON.parse(fs.readFileSync(nativeFile, "utf8")).defaultModel).toBe("fixture-model-b")
    const root = path.dirname(p.privateRoot)
    const receipt = JSON.parse(fs.readFileSync(path.join(root, "receipt.json"), "utf8"))
    expect(receipt.previous).toBe(p.id); expect(receipt.generations).toHaveLength(2)
    for (const leftover of ["journal.json", "receipt.json.next", ".lock"]) expect(fs.existsSync(path.join(root, leftover))).toBe(false)
    expect(fs.existsSync(path.join(p.privateRoot, ".hprof-settings.json.next"))).toBe(false)
    expect(fs.readFileSync(path.join(p.privateRoot, "auth.json"), "utf8")).toBe("fixture-only")
    expect(fs.lstatSync(path.join(p.privateRoot, "user-link")).isSymbolicLink()).toBe(true)
    // Rollback brings the previous selection's settings back from its own generation copy.
    expect(hprof("rollback", f.file, "dev").status).toBe(0)
    expect(JSON.parse(fs.readFileSync(nativeFile, "utf8")).defaultModel).toBe("fixture-model-a")
    expect(hprof("remove", f.file, "dev").status).toBe(0)
    expect(fs.existsSync(nativeFile)).toBe(false)
    expect(fs.readFileSync(path.join(p.privateRoot, "auth.json"), "utf8")).toBe("fixture-only")
  }, 30_000)

  test("a hand-edited native settings file is never replaced", async () => {
    const f = fixture(); f.data.profiles.dev.settings = { pi: { defaultModel: "fixture-model-a" } }; f.save()
    const p = await current(f); await run(applyView(p, replan(f)))
    const nativeFile = path.join(p.privateRoot, "settings.json"); fs.writeFileSync(nativeFile, '{"user":"edit"}\n')
    f.data.profiles.dev.settings.pi.defaultModel = "fixture-model-b"; f.save()
    expect(await failure(applyView(await current(f), replan(f)))).toBe("VIEW_DRIFT: owned entry drift: settings.json")
    expect(fs.readFileSync(nativeFile, "utf8")).toBe('{"user":"edit"}\n')
  })

  for (const [point, suffix] of [["before the native rename", ".hprof-settings.json.next"], ["before the receipt commit", "receipt.json.next"]] as const) {
    test(`a crash ${point} rolls the native settings replacement forward on recover`, async () => {
      const f = fixture(); f.data.profiles.dev.settings = { pi: { defaultModel: "fixture-model-a" } }; f.save()
      const p = await current(f); await run(applyView(p, replan(f)))
      f.data.profiles.dev.settings.pi.defaultModel = "fixture-model-b"; f.save()
      expect(crash("apply", f.file, "rename", suffix, 74)).toBe(74)
      const root = viewLocation(p)
      expect(JSON.parse(fs.readFileSync(path.join(root, "journal.json"), "utf8")).kind).toBe("native")
      const q = await current(f)
      expect(await run(recoverView(q))).toEqual({ recovered: true, committed: true })
      const nativeFile = path.join(p.privateRoot, "settings.json")
      expect(JSON.parse(fs.readFileSync(nativeFile, "utf8")).defaultModel).toBe("fixture-model-b")
      for (const leftover of ["journal.json", "receipt.json.next", ".lock"]) expect(fs.existsSync(path.join(root, leftover))).toBe(false)
      expect(fs.existsSync(path.join(p.privateRoot, ".hprof-settings.json.next"))).toBe(false)
      const receipt = JSON.parse(fs.readFileSync(path.join(root, "receipt.json"), "utf8"))
      expect(receipt.current).toBe(p.id) // the selection commit had not happened yet
      expect((await run(applyView(q, replan(f)))).unchanged).toBe(false)
      expect(JSON.parse(fs.readFileSync(path.join(root, "receipt.json"), "utf8")).current).toBe(q.id)
    })
  }
})

describe("generated contributions outside the plan id", () => {
  test("changed generated content for an existing generation is refused, never silently reused", async () => {
    const f = fixture(); const p = await current(f)
    await run(applyView({ ...p, generated: [{ relative: "hprof-mcp.mjs", content: "v1\n" }] }, replan(f)))
    expect((await run(applyView({ ...p, generated: [{ relative: "hprof-mcp.mjs", content: "v1\n" }] }, replan(f)))).unchanged).toBe(true)
    for (const generated of [[{ relative: "hprof-mcp.mjs", content: "v2\n" }], [], [{ relative: "hprof-mcp.mjs", content: "v1\n" }, { relative: "extra.json", content: "{}" }]]) {
      expect(await failure(applyView({ ...p, generated }, replan(f)))).toBe("VIEW_SETTINGS_CHANGED: generated files changed for this plan; remove view explicitly first")
    }
    await run(removeView(p))
    expect((await run(applyView({ ...p, generated: [{ relative: "hprof-mcp.mjs", content: "v2\n" }] }, replan(f)))).unchanged).toBe(false)
  })
})
