// Pi native context through its public seams: policy schema, inspection over the real
// filesystem (synthetic fixtures only), the plan section and the launch contribution.
import { BunFileSystem } from "@effect/platform-bun"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result, Schema } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  describePiContext,
  EMPTY_PROMPT_FILE,
  inspectPiContext,
  type PiContextDescription,
  PiContextPolicy,
  piLaunchContribution,
  type PiLaunchInput,
  PROFILE_PROMPT_FILE,
  resolvePiPolicy,
  selectPiBase
} from "../../../src/native/pi/context.ts"
import { validGeneratedFiles } from "../../../src/views/transactions.ts"
import { PI_HOST_CONFIG_FILE, PI_HOST_FILE } from "../../../src/native/pi/context-host.ts"
import { piInventory } from "../../../src/launch/native-args/pi.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const tmp = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-pi-context-")))
  roots.push(root)
  return root
}
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body, { mode: 0o600 })
}
const listing = (dir: string) => fs.readdirSync(dir).sort()
const bytes = (dir: string) => Object.fromEntries(listing(dir).map((f) => [f, fs.readFileSync(path.join(dir, f), "utf-8")]))

const decode = (input: unknown) => Schema.decodeUnknownResult(PiContextPolicy)(input, { onExcessProperty: "error", errors: "first" })

/** Synthetic world: base agent dir (fake identity + noisy settings), Pi package stub, private root. */
const world = (options: { auth?: boolean; piVersion?: string } = {}) => {
  const root = tmp()
  const base = path.join(root, "base")
  fs.mkdirSync(base)
  if (options.auth !== false) write(path.join(base, "auth.json"), JSON.stringify({ fakeprov: { type: "api_key", key: "FAKE-SECRET-AUTH" } }))
  write(path.join(base, "models.json"), JSON.stringify({ providers: { fakeprov: { apiKey: "FAKE-SECRET-MODELS", models: [{ id: "m" }] } } }))
  write(path.join(base, "settings.json"), JSON.stringify({
    defaultProvider: "fakeprov",
    defaultModel: "base-model",
    defaultThinkingLevel: "low",
    enabledModels: ["fakeprov/m", "other/*"],
    packages: ["npm:SECRET-PACKAGE"],
    extensions: ["/SECRET/ext.js"],
    shellCommandPrefix: "SECRET-PREFIX"
  }))
  write(path.join(base, "mcp.json"), JSON.stringify({ mcpServers: { secretsrv: { command: "SECRET-CMD" } } }))
  const pkg = path.join(root, "pi-package")
  write(path.join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: options.piVersion ?? "1.4.0" }))
  const node = path.join(root, "node")
  write(node, "")
  const privateRoot = path.join(root, "state", "native")
  return { root, base, pkg, node, privateRoot }
}

const run = <A>(effect: Effect.Effect<A, never, any>) => Effect.runPromise(effect.pipe(Effect.provide(BunFileSystem.layer)) as Effect.Effect<A>)
const describeWorld = async (
  w: ReturnType<typeof world>,
  policy: PiContextPolicy = {},
  profile: Record<string, string | ReadonlyArray<string>> = {},
  env: { PI_CODING_AGENT_DIR?: string; HOME?: string } = {}
) => {
  const resolved = resolvePiPolicy({ baseAgentDir: w.base, package: { root: w.pkg, node: w.node } }, policy)
  const facts = await run(inspectPiContext(resolved, env))
  return describePiContext(resolved, facts, profile, w.privateRoot)
}
const launchInput: PiLaunchInput = { target: { executable: "/bin/pi", prefixArgs: [] }, skills: ["alpha"], profilePreferences: {} }

describe("policy schema and selection", () => {
  test("accepts the documented shape and rejects route on isolated identity", () => {
    expect(Result.isSuccess(decode({ identity: "shared", route: "sdk-host", baseAgentDir: "/a/b", package: { root: "/p", node: "/n" }, providerModules: [{ path: "/m", version: "1.0.0" }] }))).toBe(true)
    const isolatedRoute = decode({ identity: "isolated", route: "sdk-host" })
    expect(Result.isFailure(isolatedRoute)).toBe(true)
    expect(Result.isFailure(decode({ baseAgentDir: "relative/dir" }))).toBe(true)
    expect(Result.isFailure(decode({ authLinks: true }))).toBe(true)
  })

  test("defaults to shared via the sdk-host route; profile fields win", () => {
    expect(resolvePiPolicy().route).toBe("sdk-host")
    expect(resolvePiPolicy({ identity: "isolated" }).route).toBe("isolated")
    expect(resolvePiPolicy({ route: "base-agent-dir" }, { identity: "shared" }).route).toBe("sdk-host")
    expect(resolvePiPolicy({ route: "base-agent-dir" }, {}).route).toBe("base-agent-dir")
    expect(resolvePiPolicy({ baseAgentDir: "/m" }, { baseAgentDir: "/p" }).baseAgentDir).toEqual({ path: "/p", selectedBy: "profile" })
  })

  test("base precedence: explicit binding, then PI_CODING_AGENT_DIR, then ~/.pi/agent", () => {
    expect(selectPiBase(resolvePiPolicy({ baseAgentDir: "/m" }), { PI_CODING_AGENT_DIR: "/env", HOME: "/h" })).toEqual({ agentDir: "/m", selectedBy: "manifest" })
    expect(selectPiBase(resolvePiPolicy(), { PI_CODING_AGENT_DIR: "~/alt", HOME: "/h" })).toEqual({ agentDir: path.join("/h", "alt"), selectedBy: "env:PI_CODING_AGENT_DIR" })
    expect(selectPiBase(resolvePiPolicy(), { HOME: "/h" })).toEqual({ agentDir: path.join("/h", ".pi", "agent"), selectedBy: "default:~/.pi/agent" })
    expect(selectPiBase(resolvePiPolicy(), { PI_CODING_AGENT_DIR: "rel" }).agentDir).toBeNull()
  })
})

describe("plan section", () => {
  test("shared sdk-host: canonical base references, allowlisted preferences with provenance, nothing secret", async () => {
    const w = world()
    const before = bytes(w.base)
    const d = await describeWorld(w, {}, { defaultModel: "profile-model" })
    expect(d.readiness).toBe("ready")
    expect(d.route).toBe("sdk-host")
    expect(d.auth).toMatchObject({ path: path.join(w.base, "auth.json"), entry: "file", sharing: "shared-canonical", readiness: "ready" })
    expect(d.models.sharing).toBe("shared-canonical")
    expect(d.mcpAuth).toMatchObject({ path: path.join(w.privateRoot, "mcp-auth.json"), sharing: "private", readiness: "private" })
    expect(d.preferences.values).toEqual({
      defaultProvider: { value: "fakeprov", from: "base" },
      defaultModel: { value: "profile-model", from: "profile" },
      defaultThinkingLevel: { value: "low", from: "base" },
      enabledModels: { value: ["fakeprov/m", "other/*"], from: "base" }
    })
    expect(d.preferences.source).toBe(path.join(w.base, "settings.json"))
    const text = JSON.stringify(d)
    for (const secret of ["SECRET", "base-model"]) expect(text).not.toContain(secret)
    expect(d.limitations.join(" ")).toContain("MCP OAuth is private per profile")
    expect(bytes(w.base)).toEqual(before)
  })

  test("D1b: an explicit base is compared with the ordinary selection; notes say whether ordinary sessions share it", async () => {
    const w = world()
    // Ordinary sessions here: PI_CODING_AGENT_DIR unset, HOME/.pi/agent where HOME/.pi -> a symlink to w.root.
    const home = path.join(w.root, "home")
    fs.mkdirSync(home)
    fs.mkdirSync(path.join(w.root, "agent-real"))
    fs.renameSync(w.base, path.join(w.root, "agent-real", "agent"))
    fs.symlinkSync(path.join(w.root, "agent-real"), path.join(home, ".pi"))
    const ordinary = path.join(home, ".pi", "agent")
    const real = path.join(w.root, "agent-real", "agent")
    const at = (baseAgentDir: string) => describeWorld({ ...w, base: baseAgentDir }, {}, {}, { HOME: home })
    // Lexically equal to the ordinary spelling: unchanged.
    expect((await at(ordinary)).auth.note).toBe("same path and lock identity as ordinary Pi sessions")
    // Same realpath, different spelling (parent-directory alias): ready, accurate note.
    const alias = await at(real)
    expect(alias.readiness).toBe("ready")
    expect(alias.auth.note).toBe(`a different spelling of the ordinary base dir ${ordinary}; Pi's lock directory resolves through parent directories to the same physical path (tested), so ordinary sessions share this identity`)
    // A different directory: ready for this profile, but ordinary sessions do not share it.
    const elsewhere = path.join(w.root, "elsewhere")
    fs.mkdirSync(elsewhere)
    fs.writeFileSync(path.join(elsewhere, "auth.json"), JSON.stringify({ fakeprov: { type: "api_key", key: "FAKE" } }))
    const other = await at(elsewhere)
    expect(other.readiness).toBe("ready")
    expect(other.auth.note).toBe(`a different base agent dir than ordinary sessions (${ordinary}); they do not share this identity`)
  })

  test("a symlinked base auth.json (dotfiles) stays the same lexical, lock-identical path", async () => {
    const w = world({ auth: false })
    write(path.join(w.root, "dotfiles", "auth.json"), "{}")
    fs.symlinkSync(path.join(w.root, "dotfiles", "auth.json"), path.join(w.base, "auth.json"))
    const d = await describeWorld(w)
    expect(d.auth).toMatchObject({ path: path.join(w.base, "auth.json"), entry: "symlink", readiness: "ready" })
  })

  test("source rotation (replace-by-rename) is not drift: the plan section is unchanged", async () => {
    const w = world()
    const first = await describeWorld(w)
    write(path.join(w.base, "auth.json.new"), JSON.stringify({ rotated: { type: "api_key", key: "FAKE-ROTATED" } }))
    fs.renameSync(path.join(w.base, "auth.json.new"), path.join(w.base, "auth.json"))
    expect(await describeWorld(w)).toEqual(first)
  })

  test("missing or dangling base auth: readiness missing, launch refused, base untouched", async () => {
    for (const dangling of [false, true]) {
      const w = world({ auth: false })
      if (dangling) fs.symlinkSync(path.join(w.root, "gone.json"), path.join(w.base, "auth.json"), "file")
      const before = listing(w.base)
      const d = await describeWorld(w)
      expect(d.auth.readiness).toBe("missing")
      expect(d.auth.entry).toBe(dangling ? "dangling" : "missing")
      expect(d.readiness).toBe("missing")
      const launch = piLaunchContribution(d, launchInput)
      expect(Result.isFailure(launch) && launch.failure.code).toBe("PI_BASE_AUTH_MISSING")
      expect(listing(w.base)).toEqual(before)
      expect(fs.existsSync(path.join(w.root, "gone.json"))).toBe(false)
    }
  })

  test("P3: a missing auth.json under a base taken from PI_CODING_AGENT_DIR says where it came from", async () => {
    const w = world({ auth: false })
    const resolved = resolvePiPolicy({ package: { root: w.pkg, node: w.node } })
    const facts = await run(inspectPiContext(resolved, { PI_CODING_AGENT_DIR: w.base, HOME: w.root }))
    const d = describePiContext(resolved, facts, {}, w.privateRoot)
    const launch = piLaunchContribution(d, launchInput)
    expect(Result.isFailure(launch) && launch.failure.code).toBe("PI_BASE_AUTH_MISSING")
    expect(Result.isFailure(launch) && launch.failure.message).toContain(`selected from PI_CODING_AGENT_DIR=${w.base}`)
    expect(Result.isFailure(launch) && launch.failure.message).toContain("bind native.pi.baseAgentDir explicitly")
  })

  test("missing models.json is reported, not blocking, and never created", async () => {
    const w = world()
    fs.rmSync(path.join(w.base, "models.json"))
    const d = await describeWorld(w)
    expect(d.models.readiness).toBe("missing")
    expect(d.readiness).toBe("ready")
    expect(fs.existsSync(path.join(w.base, "models.json"))).toBe(false)
  })

  test("per-file links are refused with the native lock-identity reason", async () => {
    const w = world()
    const d = await describeWorld(w, { route: "per-file-links" })
    expect(d.readiness).toBe("blocked:native-lock-identity")
    expect(d.limitations[0]).toContain("realpath:false")
    const launch = piLaunchContribution(d, launchInput)
    expect(Result.isFailure(launch) && launch.failure.code).toBe("PI_LOCK_IDENTITY")
  })

  test("sdk-host requires a bound Pi package and version-checked provider modules; any Pi version launches", async () => {
    const untested = await describeWorld(world({ piVersion: "1.5.0" }))
    expect(untested.readiness).toBe("ready")
    expect(untested.runtime).toMatchObject({ version: "1.5.0", versionStatus: "untested", testedVersions: ["1.4.0"] })
    expect(untested.limitations.at(-1)).toBe("Pi 1.5.0 is not a tested version (tested: 1.4.0); hprof launches it anyway and its curation is unverified on this version.")
    expect(Result.isSuccess(piLaunchContribution(untested, launchInput))).toBe(true)
    const older = await describeWorld(world({ piVersion: "1.3.9" }))
    expect(older.readiness).toBe("ready")
    expect((await describeWorld(world())).runtime.versionStatus).toBe("tested")

    const w = world()
    const resolved = resolvePiPolicy({ baseAgentDir: w.base })
    const unbound = describePiContext(resolved, await run(inspectPiContext(resolved, {})), {}, w.privateRoot)
    expect(unbound.readiness).toBe("blocked:pi-package-unbound")

    write(path.join(w.root, "provider", "package.json"), JSON.stringify({ version: "2.0.0" }))
    const ok = await describeWorld(w, { providerModules: [{ path: path.join(w.root, "provider"), version: "2.0.0" }] })
    expect(ok.readiness).toBe("ready")
    const wrong = await describeWorld(w, { providerModules: [{ path: path.join(w.root, "provider"), version: "1.0.0" }] })
    expect(wrong.readiness).toBe("blocked:provider-module-version")
    const missing = await describeWorld(w, { providerModules: [{ path: path.join(w.root, "nope.js") }] })
    expect(missing.readiness).toBe("blocked:provider-module-missing")
  })

  test("isolated never inspects or references the base", async () => {
    const w = world()
    const d = await describeWorld(w, { identity: "isolated" })
    expect(d.readiness).toBe("ready")
    expect(d.base).toEqual({ agentDir: null, selectedBy: "not-used" })
    expect(d.auth).toMatchObject({ sharing: "private", path: path.join(w.privateRoot, "auth.json") })
    const launch = piLaunchContribution(d, launchInput)
    expect(Result.isSuccess(launch)).toBe(true)
    expect(JSON.stringify(Result.isSuccess(launch) && launch.success)).not.toContain(w.base)
  })
})

describe("launch contribution", () => {
  const contribution = (d: PiContextDescription, input: Partial<PiLaunchInput> = {}) => {
    const r = piLaunchContribution(d, { ...launchInput, ...input })
    if (Result.isFailure(r)) throw new Error(r.failure.message)
    return r.success
  }

  test("sdk-host: node runs the generated host with the private agent dir; base paths are lexical", async () => {
    const w = world()
    const d = await describeWorld(w, {}, { defaultThinkingLevel: "high" })
    const c = contribution(d, { mcp: { extensions: [{ generated: "hprof-mcp.mjs" }], builtins: ["codemode"] }, profilePreferences: { defaultThinkingLevel: "high", quietStartup: true } })
    expect(c.executable).toBe(w.node)
    expect(c.args).toEqual([{ generated: PI_HOST_FILE }])
    expect(c.env).toEqual({ PI_CODING_AGENT_DIR: w.privateRoot })
    expect(c.generated.map((g) => g.relative)).toEqual([PI_HOST_FILE, PI_HOST_CONFIG_FILE])
    const config = JSON.parse(c.generated[1]!.content)
    // MCP modules/builtins are kept apart from the profile's other extensions so `--no-mcp` can drop them.
    expect(config).toMatchObject({ baseAgentDir: w.base, privateAgentDir: w.privateRoot, piPackage: w.pkg, skills: ["skills/alpha"], extensions: [], mcpExtensions: ["hprof-mcp.mjs"], mcpBuiltins: ["codemode"] })
    expect(c.settings).toMatchObject({ packages: [], extensions: [], defaultProjectTrust: "never", defaultProvider: "fakeprov", defaultThinkingLevel: "high", enabledModels: ["fakeprov/m", "other/*"], quietStartup: true })
    const overriddenDescription = await describeWorld(w, {}, { enabledModels: ["fakeprov/only"] })
    const overridden = contribution(overriddenDescription)
    expect(overridden.settings).toMatchObject({ enabledModels: ["fakeprov/only"] })
    expect(c.generated[0]!.content).not.toContain("`")
  })

  test("base-agent-dir (experimental): curated flags, owned empty prompts, explicit overrides only", async () => {
    const w = world()
    const d = await describeWorld(w, { route: "base-agent-dir" }, { defaultModel: "x" })
    expect(d.experimental).toBe(true)
    expect(d.mcpAuth.sharing).toBe("shared-canonical")
    const c = contribution(d, { profilePreferences: { defaultModel: "x", enabledModels: ["fakeprov/only", "other/*"] } })
    expect(c.env).toEqual({ PI_CODING_AGENT_DIR: w.base })
    expect(c.settings).toBeNull()
    expect(c.args).toContainEqual({ generated: "hprof-empty-prompt.md" })
    expect(c.args).toEqual(expect.arrayContaining(["--no-extensions", "--no-mcp", "--no-context-files", "--session-dir", path.join(w.privateRoot, "sessions"), "--model", "x", "--models", "fakeprov/only,other/*"]))
    expect(c.args).not.toContain("--provider")
    expect(c.generated).toEqual([{ relative: "hprof-empty-prompt.md", content: "" }])
  })

  test("sdk-host config: no flag allowlist; refused options and subcommands come from the Pi inventory", async () => {
    const w = world()
    const c = contribution(await describeWorld(w))
    expect(c).not.toHaveProperty("forwardable")
    const config = JSON.parse(c.generated.find((g) => g.relative === PI_HOST_CONFIG_FILE)!.content)
    expect(config).not.toHaveProperty("valuedFlags")
    expect(config).not.toHaveProperty("flags")
    const refusedOptions = piInventory.options.filter((o) => o.class === "refuse")
    expect(config.refusedOptions).toEqual(refusedOptions.map((o) => ({ names: [...o.names], field: expect.any(String), reason: o.reason })))
    expect(config.refusedOptions.map((o: { field: string }) => o.field)).toEqual(["apiKey", "sessionDir"])
    expect(config.refusedSubcommands).toEqual(piInventory.subcommands.filter((s) => s.class === "refuse").flatMap((s) => s.names.map((name) => ({ name, reason: s.reason }))))
    expect(config.refusedSubcommands.map((s: { name: string }) => s.name)).toContain("list")
    expect(c.generated[0]!.content).not.toContain("PI_HOST_FLAGS")
  })

  test("native CLI routes: profile MCP modules are conditional on a forwarded --no-mcp, not curated args", async () => {
    const w = world()
    const mcp = { extensions: [{ generated: "hprof-mcp.mjs" }, "builtin:codemode"], builtins: ["codemode" as const] }
    for (const route of [{ identity: "isolated" as const }, { route: "base-agent-dir" as const }]) {
      const c = contribution(await describeWorld(w, route), { mcp })
      expect(c).not.toHaveProperty("forwardable")
      expect(c.args).not.toContainEqual({ generated: "hprof-mcp.mjs" })
      expect(c.args).not.toContain("builtin:codemode")
      expect(c.conditionalArgs).toEqual([{ omitWhen: "--no-mcp", args: ["-e", { generated: "hprof-mcp.mjs" }, "-e", "builtin:codemode"] }])
    }
    // Nothing selected: no conditional group at all.
    expect(contribution(await describeWorld(w, { identity: "isolated" })).conditionalArgs ?? []).toEqual([])
  })

  test("profile prompt: one generated file in the append slot on every route; never --system-prompt", async () => {
    const w = world()
    const prompt = "PROFILE_PROMPT_MARKER\nsecond line"
    const file = { relative: PROFILE_PROMPT_FILE, content: prompt }
    const appendPair = ["--append-system-prompt", { generated: PROFILE_PROMPT_FILE }]
    const pairs = (args: ReadonlyArray<unknown>, flag: string) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []))
    for (const route of [{}, { identity: "isolated" as const }, { route: "base-agent-dir" as const }]) {
      const c = contribution(await describeWorld(w, route), { prompt })
      expect(c.generated.filter((g) => g.relative === PROFILE_PROMPT_FILE)).toEqual([file])
      expect(pairs(c.args, "--append-system-prompt")).toEqual([{ generated: PROFILE_PROMPT_FILE }])
      expect(JSON.stringify(c.args)).not.toContain("PROFILE_PROMPT_MARKER")
      expect(pairs(c.args, "--system-prompt")).not.toContainEqual({ generated: PROFILE_PROMPT_FILE })
      const at = c.args.findIndex((a) => a === "--append-system-prompt")
      expect(c.args.slice(at, at + 2)).toEqual(appendPair)
    }
    // sdk-host: the prompt follows the host module, before forwarded arguments.
    expect(contribution(await describeWorld(w), { prompt }).args).toEqual([{ generated: PI_HOST_FILE }, ...appendPair])
  })

  test("base-agent-dir substitution table: both prompt slots are always occupied", async () => {
    const w = world()
    const d = await describeWorld(w, { route: "base-agent-dir" })
    const slots = (c: { args: ReadonlyArray<unknown> }) =>
      ["--system-prompt", "--append-system-prompt"].map((flag) => c.args.filter((a, i) => c.args[i - 1] === flag))
    expect(slots(contribution(d))).toEqual([[{ generated: EMPTY_PROMPT_FILE }], [{ generated: EMPTY_PROMPT_FILE }]])
    const withPrompt = contribution(d, { prompt: "PROFILE" })
    expect(slots(withPrompt)).toEqual([[{ generated: EMPTY_PROMPT_FILE }], [{ generated: PROFILE_PROMPT_FILE }]])
    expect(withPrompt.generated).toEqual([{ relative: EMPTY_PROMPT_FILE, content: "" }, { relative: PROFILE_PROMPT_FILE, content: "PROFILE" }])
    expect(validGeneratedFiles(withPrompt.generated)).toBe(true)
  })

  test("no profile prompt: routes are unchanged (no prompt file, no isolated/sdk-host prompt flag)", async () => {
    const w = world()
    for (const route of [{}, { identity: "isolated" as const }]) {
      const c = contribution(await describeWorld(w, route))
      expect(c.args).not.toContain("--append-system-prompt")
      expect(c.generated.map((g) => g.relative)).not.toContain(PROFILE_PROMPT_FILE)
    }
  })
})
