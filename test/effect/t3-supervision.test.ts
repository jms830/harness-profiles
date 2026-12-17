// T3 supervision compatibility policy (acceptance A19-A23, refusal side): `prepareT3Supervision`
// accepts only a reviewed T3 hook at T3's own derived location, with a valid runtime mode and
// thread id, and refuses BEFORE writing anything otherwise. Synthetic HOME/T3 base dir and a fake
// token canary only; no Pi process, provider, network or real T3 state. The behavior of the hook
// it prepares is tested against real Pi 1.4.0 in t3-supervision-hook.test.ts.
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result } from "effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  isT3EnvironmentKey,
  prepareT3Supervision,
  REVIEWED_T3_HOOKS,
  T3_HOOK_FILENAME,
  T3_SUPERVISION_DIRECTORY,
  type T3SupervisionCode,
  type T3SupervisionInput
} from "../../src/integrations/t3/supervision.ts"
import { T3_PI_HOOK_886F8E20 } from "../../src/integrations/t3/supervision-hook-886f8e20.ts"
import { T3_PI_HOOK_99D6D45F } from "../../src/integrations/t3/supervision-hook-99d6d45f.ts"

const CANARY = "t3sup-canary-token-6f1d2a"
const ENDPOINT = "http://127.0.0.1:41234/mcp"
const scratch: Array<string> = []
afterEach(() => { for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")

interface World {
  readonly root: string
  readonly home: string
  readonly hook: string
  readonly caller: string
  readonly invocation: string
  readonly input: (overrides?: Partial<T3SupervisionInput>, env?: Record<string, string | undefined>) => T3SupervisionInput
}

const world = (): World => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-t3sup-")))
  scratch.push(root)
  const home = path.join(root, "home")
  const hook = path.join(home, ".t3", "caches", T3_HOOK_FILENAME)
  fs.mkdirSync(path.dirname(hook), { recursive: true })
  fs.writeFileSync(hook, T3_PI_HOOK_886F8E20)
  const caller = path.join(root, "work")
  fs.mkdirSync(caller)
  const invocation = path.join(root, "state", "invocations", "inv-1")
  fs.mkdirSync(invocation, { recursive: true, mode: 0o700 })
  const baseEnv = {
    HOME: home,
    PATH: "/usr/bin:/bin",
    T3_PI_RUNTIME_MODE: "approval-required",
    T3_PI_MCP_EXTENSION_PATH: hook,
    T3CODE_THREAD_ID: "thread-7f3a",
    T3_MCP_URL: ENDPOINT,
    T3_MCP_BEARER_TOKEN: CANARY
  }
  return {
    root, home, hook, caller, invocation,
    input: (overrides = {}, env = {}) => ({
      hookPath: hook,
      invocationRoot: invocation,
      callerCwd: caller,
      environment: { ...baseEnv, ...env },
      piVersion: "1.4.0",
      profileMcpServers: [],
      ...overrides
    })
  }
}

const run = (input: T3SupervisionInput) => Effect.runSync(prepareT3Supervision(input).pipe(Effect.result))
const refused = (w: World, input: T3SupervisionInput, code: T3SupervisionCode) => {
  const outcome = run(input)
  if (!Result.isFailure(outcome)) throw new Error(`expected ${code}, got success`)
  expect(outcome.failure.code).toBe(code)
  // Never echoes received values; nothing materialized before the refusal.
  expect(outcome.failure.message).not.toContain(CANARY)
  expect(outcome.failure.message).not.toContain(ENDPOINT)
  expect(fs.existsSync(path.join(w.invocation, T3_SUPERVISION_DIRECTORY))).toBe(false)
  return outcome.failure
}

describe("reviewed hook fixture", () => {
  test("the embedded rendering is the pinned digest, distinct from the template-source digest", () => {
    const [entry] = REVIEWED_T3_HOOKS
    expect(entry!.source).toBe(T3_PI_HOOK_886F8E20)
    expect(sha256(T3_PI_HOOK_886F8E20)).toBe(entry!.renderedSha256)
    expect(entry!.renderedSha256).not.toBe(entry!.templateSourceSha256)
    expect(Buffer.byteLength(T3_PI_HOOK_886F8E20)).toBe(34096)
  })

  test("each reviewed rendering is pinned by its own digest, with unique ids and digests", () => {
    const expected = [
      { id: "t3-886f8e20/pi-1.4.0", source: T3_PI_HOOK_886F8E20, bytes: 34096 },
      // Shipped by T3 Code Nightly 0.1.17-nightly.20261215; refusing it stopped every real Pi session.
      { id: "t3-99d6d45f/pi-1.4.0", source: T3_PI_HOOK_99D6D45F, bytes: 40831 }
    ]
    expect(REVIEWED_T3_HOOKS.map((entry) => entry.id)).toEqual(expected.map((entry) => entry.id))
    for (const [index, entry] of REVIEWED_T3_HOOKS.entries()) {
      expect(entry.source).toBe(expected[index]!.source)
      expect(sha256(entry.source)).toBe(entry.renderedSha256)
      expect(Buffer.byteLength(entry.source)).toBe(expected[index]!.bytes)
      expect(entry.renderedSha256).not.toBe(entry.templateSourceSha256)
    }
    expect(new Set(REVIEWED_T3_HOOKS.map((entry) => entry.renderedSha256)).size).toBe(REVIEWED_T3_HOOKS.length)
  })

  test("the newer reviewed hook keeps the 886f8e20 tool-call gate byte-for-byte", () => {
    // The supervision authority is the tool_call handler; later renderings may change prompt text,
    // compaction and service-tier plumbing, but not the gate this mapping trusts.
    const gate = (source: string) => {
      const start = source.indexOf("pi.on(\"tool_call\"")
      expect(start).toBeGreaterThan(0)
      return source.slice(start, source.indexOf("\n  });\n", start))
    }
    expect(gate(T3_PI_HOOK_99D6D45F)).toBe(gate(T3_PI_HOOK_886F8E20))
  })

  // Re-render from the pinned public T3 checkout when present: copies the template and its two
  // instruction modules to a scratch dir, re-points only those two imports, evaluates the template.
  const T3 = "/tmp/t3-hprof-shipped-d824f61a/packages"
  const template = path.join(T3, "provider-pi/src/server/mcpExtensionSource.ts")
  test.skipIf(!fs.existsSync(template))("re-renders byte-identically from the pinned T3 sources", async () => {
    const entry = REVIEWED_T3_HOOKS[0]!
    expect(sha256(fs.readFileSync(template))).toBe(entry.templateSourceSha256)
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-t3sup-render-")))
    scratch.push(dir)
    for (const file of ["orchestrationInstructions.ts", "runtimeInstructions.ts"]) fs.copyFileSync(path.join(T3, "provider-core/src/server", file), path.join(dir, file))
    const text = fs.readFileSync(template, "utf8")
      .replace("\"@t3tools/provider-core/server/orchestrationInstructions\"", "\"./orchestrationInstructions.ts\"")
      .replace("\"@t3tools/provider-core/server/runtimeInstructions\"", "\"./runtimeInstructions.ts\"")
    fs.writeFileSync(path.join(dir, "mcpExtensionSource.ts"), text)
    const rendered = (await import(path.join(dir, "mcpExtensionSource.ts"))).PI_T3_MCP_EXTENSION_SOURCE as string
    expect(sha256(rendered)).toBe(entry.renderedSha256)
    expect(rendered).toBe(T3_PI_HOOK_886F8E20)
  })
})

describe("prepareT3Supervision", () => {
  test("verified hook: private canonical read-only copy, env path = loaded path, only T3 additions", () => {
    const w = world()
    const outcome = run(w.input())
    if (!Result.isSuccess(outcome)) throw new Error(outcome.failure.message)
    const s = outcome.success
    expect(s.extensionPath).toBe(path.join(w.invocation, T3_SUPERVISION_DIRECTORY, T3_HOOK_FILENAME))
    expect(fs.realpathSync(s.extensionPath)).toBe(s.extensionPath)
    expect(fs.readFileSync(s.extensionPath, "utf8")).toBe(T3_PI_HOOK_886F8E20)
    if (process.platform === "win32") {
      // Windows exposes only the read-only attribute: no write bit, and no owner-only modes.
      expect(fs.statSync(s.extensionPath).mode & 0o222).toBe(0)
    } else {
      expect(fs.statSync(s.extensionPath).mode & 0o777).toBe(0o400)
      expect(fs.statSync(path.dirname(s.extensionPath)).mode & 0o777).toBe(0o700)
    }
    expect(s.runtimeMode).toBe("approval-required")
    expect(s.mcp).toBe("t3-endpoint")
    expect(Object.fromEntries(s.environment)).toEqual({
      T3_PI_RUNTIME_MODE: "approval-required",
      T3_PI_MCP_EXTENSION_PATH: s.extensionPath,
      T3CODE_THREAD_ID: "thread-7f3a",
      T3_MCP_URL: ENDPOINT,
      T3_MCP_BEARER_TOKEN: CANARY
    })
    expect(s.compatibility.id).toBe("t3-886f8e20/pi-1.4.0")
    // The token stays in the Map: no serialized form of the result or any file beneath the root carries it.
    expect(JSON.stringify(s)).not.toContain(CANARY)
    for (const file of fs.readdirSync(w.invocation, { recursive: true }) as Array<string>) {
      const full = path.join(w.invocation, file)
      if (fs.statSync(full).isFile()) expect(fs.readFileSync(full, "utf8")).not.toContain(CANARY)
    }
    // Repeat-safe: a second preparation in the same root reuses the identical verified copy.
    const again = run(w.input())
    expect(Result.isSuccess(again) && again.success.extensionPath).toBe(s.extensionPath)
  })

  test("the T3 Nightly 20261215 hook (t3-99d6d45f) is accepted and its private copy is those exact bytes", () => {
    const w = world()
    fs.writeFileSync(w.hook, T3_PI_HOOK_99D6D45F)
    const outcome = run(w.input())
    if (!Result.isSuccess(outcome)) throw new Error(`${outcome.failure.code}: ${outcome.failure.message}`)
    expect(outcome.success.compatibility.id).toBe("t3-99d6d45f/pi-1.4.0")
    expect(fs.readFileSync(outcome.success.extensionPath, "utf8")).toBe(T3_PI_HOOK_99D6D45F)
    // Tampering with the newer rendering is refused just like the older one.
    const w2 = world()
    fs.writeFileSync(w2.hook, T3_PI_HOOK_99D6D45F.replace("if (mode === \"full-access\") return;", "return;"))
    refused(w2, w2.input(), "T3_SUPERVISION_HOOK_UNKNOWN")
  })

  test("T3_MCP_BROWSER_TOOLS: kept as 0/1 with the MCP pair, dropped without it, other values refused", () => {
    for (const value of ["0", "1"]) {
      const outcome = run(world().input({}, { T3_MCP_BROWSER_TOOLS: value }))
      expect(Result.isSuccess(outcome) && outcome.success.environment.get("T3_MCP_BROWSER_TOOLS")).toBe(value)
    }
    const unset = run(world().input())
    expect(Result.isSuccess(unset) && unset.success.environment.has("T3_MCP_BROWSER_TOOLS")).toBe(false)
    const noMcp = run(world().input({}, { T3_MCP_URL: undefined, T3_MCP_BEARER_TOKEN: undefined, T3_MCP_BROWSER_TOOLS: "1" }))
    expect(Result.isSuccess(noMcp) && noMcp.success.environment.has("T3_MCP_BROWSER_TOOLS")).toBe(false)
    const w = world()
    for (const bad of ["true", "2", " 1"]) refused(w, w.input({}, { T3_MCP_BROWSER_TOOLS: bad }), "T3_SUPERVISION_MCP_INVALID")
  })

  test("no MCP: supervision still prepared, no endpoint/token additions", () => {
    const w = world()
    const outcome = run(w.input({}, { T3_MCP_URL: undefined, T3_MCP_BEARER_TOKEN: undefined }))
    if (!Result.isSuccess(outcome)) throw new Error(outcome.failure.message)
    expect(outcome.success.mcp).toBe("none")
    expect([...outcome.success.environment.keys()].sort()).toEqual(["T3CODE_THREAD_ID", "T3_PI_MCP_EXTENSION_PATH", "T3_PI_RUNTIME_MODE"])
  })

  test("every mode literal is accepted as given; full-access only when explicit", () => {
    for (const mode of ["approval-required", "auto-accept-edits", "auto", "full-access"]) {
      const outcome = run(world().input({}, { T3_PI_RUNTIME_MODE: mode }))
      expect(Result.isSuccess(outcome) && outcome.success.environment.get("T3_PI_RUNTIME_MODE")).toBe(mode)
    }
  })

  test("missing or invalid runtime mode refuses instead of the hook's full-access default", () => {
    const w = world()
    refused(w, w.input({}, { T3_PI_RUNTIME_MODE: undefined }), "T3_SUPERVISION_MODE_MISSING")
    refused(w, w.input({}, { T3_PI_RUNTIME_MODE: "" }), "T3_SUPERVISION_MODE_MISSING")
    for (const bad of ["FULL-ACCESS", "auto ", "supervised", "full_access"]) refused(w, w.input({}, { T3_PI_RUNTIME_MODE: bad }), "T3_SUPERVISION_MODE_INVALID")
  })

  test("missing, mismatched or unprovenanced hook paths refuse", () => {
    const w = world()
    refused(w, w.input({ hookPath: "" }), "T3_SUPERVISION_HOOK_MISSING")
    refused(w, w.input({}, { T3_PI_MCP_EXTENSION_PATH: undefined }), "T3_SUPERVISION_HOOK_MISSING")
    // argv and env disagree.
    const other = path.join(w.root, "other", T3_HOOK_FILENAME)
    fs.mkdirSync(path.dirname(other))
    fs.writeFileSync(other, T3_PI_HOOK_886F8E20)
    refused(w, w.input({}, { T3_PI_MCP_EXTENSION_PATH: other }), "T3_SUPERVISION_HOOK_PATH_MISMATCH")
    // Right basename and bytes, consistent argv/env, but not where T3 materializes it.
    refused(w, w.input({ hookPath: other }, { T3_PI_MCP_EXTENSION_PATH: other }), "T3_SUPERVISION_HOOK_PROVENANCE")
    // A `caches` dir elsewhere is not T3's either.
    const lookalike = path.join(w.root, "elsewhere", "caches", T3_HOOK_FILENAME)
    fs.mkdirSync(path.dirname(lookalike), { recursive: true })
    fs.writeFileSync(lookalike, T3_PI_HOOK_886F8E20)
    refused(w, w.input({ hookPath: lookalike }, { T3_PI_MCP_EXTENSION_PATH: lookalike }), "T3_SUPERVISION_HOOK_PROVENANCE")
    refused(w, w.input({}, { HOME: undefined }), "T3_SUPERVISION_HOOK_PROVENANCE")
    // Missing file at the right place.
    fs.rmSync(w.hook)
    refused(w, w.input(), "T3_SUPERVISION_HOOK_MISSING")
  })

  test("T3's base-dir rule: T3CODE_HOME (with ~) or an explicit --base-dir moves the expected location", () => {
    const w = world()
    const custom = path.join(w.home, "t3-data")
    const hook = path.join(custom, "caches", T3_HOOK_FILENAME)
    fs.mkdirSync(path.dirname(hook), { recursive: true })
    fs.writeFileSync(hook, T3_PI_HOOK_886F8E20)
    const viaEnv = run(w.input({ hookPath: hook }, { T3_PI_MCP_EXTENSION_PATH: hook, T3CODE_HOME: " ~/t3-data " }))
    expect(Result.isSuccess(viaEnv)).toBe(true)
    const viaFlag = run(w.input({ hookPath: hook, t3BaseDir: custom }, { T3_PI_MCP_EXTENSION_PATH: hook }))
    expect(Result.isSuccess(viaFlag)).toBe(true)
    // With T3CODE_HOME set, the default HOME/.t3 hook is no longer T3's.
    const w2 = world()
    refused(w2, w2.input({}, { T3CODE_HOME: custom }), "T3_SUPERVISION_HOOK_PROVENANCE")
  })

  test("linked hook or linked parent refuses even with reviewed bytes", () => {
    const w = world()
    const real = path.join(w.root, "real-hook.ts")
    fs.writeFileSync(real, T3_PI_HOOK_886F8E20)
    fs.rmSync(w.hook)
    fs.symlinkSync(real, w.hook)
    refused(w, w.input(), "T3_SUPERVISION_HOOK_PROVENANCE")

    const w2 = world()
    const realCaches = path.join(w2.root, "real-caches")
    fs.renameSync(path.dirname(w2.hook), realCaches)
    fs.symlinkSync(realCaches, path.dirname(w2.hook))
    refused(w2, w2.input(), "T3_SUPERVISION_HOOK_PROVENANCE")
  })

  test("tampered, truncated or unknown hook bytes and missing Pi version refuse; newer Pi versions are accepted", () => {
    const w = world()
    fs.writeFileSync(w.hook, T3_PI_HOOK_886F8E20.replace("if (mode === \"full-access\") return;", "return;"))
    refused(w, w.input(), "T3_SUPERVISION_HOOK_UNKNOWN")
    fs.writeFileSync(w.hook, T3_PI_HOOK_886F8E20.slice(0, -1))
    refused(w, w.input(), "T3_SUPERVISION_HOOK_UNKNOWN")
    fs.writeFileSync(w.hook, `${T3_PI_HOOK_886F8E20}\n`)
    refused(w, w.input(), "T3_SUPERVISION_HOOK_UNKNOWN")
    fs.writeFileSync(w.hook, T3_PI_HOOK_886F8E20)
    refused(w, w.input({ piVersion: "" }), "T3_SUPERVISION_PI_UNQUALIFIED")
    expect(Result.isSuccess(run(w.input({ piVersion: "1.4.1" })))).toBe(true)
  })

  test("delegated-task thread ids (percent-encoded, nested) are accepted; malformed escapes are not", () => {
    // The shape T3 Code gives a delegate_task child; refusing it stopped every delegated Pi session.
    const delegated = "thread:delegated-task:command%3Amcp%3A66a54a9f-2733-482d-8235-757cddb73178%3Adelegate-task%3Ad83e6c5e-a90b-4752-8d1d-b16501eeebcf"
    for (const id of [delegated, delegated.replaceAll("%3A", "%253A"), "thread-7f3a", "c14a2e61-20f6-4be6-8042-a8f3a7329654"]) {
      const outcome = run(world().input({}, { T3CODE_THREAD_ID: id }))
      expect(Result.isSuccess(outcome) && outcome.success.environment.get("T3CODE_THREAD_ID")).toBe(id)
    }
    const w = world()
    for (const bad of ["thread:%3", "thread:%zz", "%3Athread", "thread id", "thread/../x", `t${"a".repeat(1024)}`]) {
      refused(w, w.input({}, { T3CODE_THREAD_ID: bad }), "T3_SUPERVISION_THREAD_INVALID")
    }
  })

  test("thread id and MCP pair are validated without echoing values", () => {
    const w = world()
    refused(w, w.input({}, { T3CODE_THREAD_ID: undefined }), "T3_SUPERVISION_THREAD_INVALID")
    refused(w, w.input({}, { T3CODE_THREAD_ID: "bad id\n" }), "T3_SUPERVISION_THREAD_INVALID")
    refused(w, w.input({}, { T3_MCP_BEARER_TOKEN: undefined }), "T3_SUPERVISION_MCP_INVALID")
    refused(w, w.input({}, { T3_MCP_URL: undefined }), "T3_SUPERVISION_MCP_INVALID")
    refused(w, w.input({}, { T3_MCP_URL: "file:///tmp/mcp" }), "T3_SUPERVISION_MCP_INVALID")
    refused(w, w.input({}, { T3_MCP_URL: `http://user:${CANARY}@127.0.0.1:1/mcp` }), "T3_SUPERVISION_MCP_INVALID")
    refused(w, w.input({}, { T3_MCP_BEARER_TOKEN: `${CANARY} extra` }), "T3_SUPERVISION_MCP_INVALID")
  })

  test("profile MCP: nonconflicting servers preserved; normalized t3_code variants and T3 credential claims refused", () => {
    const w = world()
    const docs = { name: "docs", config: { url: "http://127.0.0.1:5000/mcp", headers: { authorization: "Bearer ${DOCS_TOKEN}" } } }
    const kept = run(w.input({ profileMcpServers: [docs] }))
    expect(Result.isSuccess(kept) && kept.success.profileMcpServers).toEqual([docs])
    // A server named t3 or t3-codex does not reach the T3 prefix.
    expect(Result.isSuccess(run(w.input({ profileMcpServers: [{ name: "t3", config: { command: "x" } }, { name: "t3-codex", config: { command: "x" } }] })))).toBe(true)
    // Refusals in a fresh root, so "nothing materialized" is observable.
    const r = world()
    for (const name of ["t3-code", "t3_code", "T3-Code", "t3.code", "t3_code_", "t3-code--extra"]) {
      refused(r, r.input({ profileMcpServers: [{ name, config: { command: "x" } }] }), "T3_SUPERVISION_MCP_RESERVED")
    }
    refused(r, r.input({ profileMcpServers: [{ name: "proxy", config: { url: "http://127.0.0.1:41234/mcp/" } }] }), "T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL")
    refused(r, r.input({ profileMcpServers: [{ name: "proxy", config: { url: "http://127.0.0.1:6000/mcp", headers: { authorization: "Bearer ${T3_MCP_BEARER_TOKEN}" } } }] }), "T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL")
    refused(r, r.input({ profileMcpServers: [{ name: "local", config: { command: "x", env: { URL: "$T3_MCP_URL" } } }] }), "T3_SUPERVISION_MCP_DUPLICATE_CREDENTIAL")
  })

  test("invocation root must be a real directory outside the caller workspace", () => {
    const w = world()
    const inWorkspace = path.join(w.caller, ".hprof-inv")
    fs.mkdirSync(inWorkspace)
    refused(w, w.input({ invocationRoot: inWorkspace }), "T3_SUPERVISION_PRIVATE_ROOT_UNSAFE")
    expect(fs.existsSync(path.join(inWorkspace, T3_SUPERVISION_DIRECTORY))).toBe(false)
    const link = path.join(w.root, "inv-link")
    fs.symlinkSync(w.invocation, link)
    refused(w, w.input({ invocationRoot: link }), "T3_SUPERVISION_PRIVATE_ROOT_UNSAFE")
    refused(w, w.input({ invocationRoot: path.join(w.root, "missing") }), "T3_SUPERVISION_PRIVATE_ROOT_UNSAFE")
  })

  test("probe scrubbing predicate covers every T3 name and nothing else", () => {
    for (const name of ["T3_PI_RUNTIME_MODE", "T3_PI_MCP_EXTENSION_PATH", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3CODE_THREAD_ID", "T3CODE_HOME"]) expect(isT3EnvironmentKey(name)).toBe(true)
    for (const name of ["HOME", "PATH", "PI_CODING_AGENT_DIR", "XT3_MCP_URL", "T3"]) expect(isT3EnvironmentKey(name)).toBe(false)
  })
})
