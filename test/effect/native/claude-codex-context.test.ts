// Claude Code and Codex native context through their public seams (synthetic fixtures only).
import { BunFileSystem } from "@effect/platform-bun"
import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Result, Schema } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  claudeKeychainService,
  claudeLaunchContribution,
  CLAUDE_BUILTIN_PLUGINS,
  ClaudeContextPolicy,
  describeClaudeContext,
  inspectClaudeContext,
  selectClaudeBase
} from "../../../src/native/claude/context.ts"
import {
  codexLaunchContribution,
  describeCodexContext,
  extractCodexConfig,
  inspectCodexContext,
  type CodexContextPolicy,
  type CodexPreferences
} from "../../../src/native/codex/context.ts"

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})
const tmp = () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-cc-context-")))
  roots.push(root)
  return root
}
const write = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}
const listing = (dir: string) => fs.readdirSync(dir).sort()
const run = <A>(effect: Effect.Effect<A, never, any>) => Effect.runPromise(effect.pipe(Effect.provide(BunFileSystem.layer)) as Effect.Effect<A>)
const target = { executable: "/bin/native", prefixArgs: [] as Array<string> }

describe("Claude Code context", () => {
  const claudeWorld = (settings: unknown = { model: "base-model" }) => {
    const root = tmp()
    const home = path.join(root, "home")
    if (settings !== null) write(path.join(home, ".claude", "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings))
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true })
    return { root, home, privateRoot: path.join(root, "state", "native") }
  }
  const describeWorld = async (w: ReturnType<typeof claudeWorld>, policy: ClaudeContextPolicy = {}, env: Record<string, string> = {}, prefs = {}, version: string | null = "2.1.333") =>
    describeClaudeContext(policy, await run(inspectClaudeContext(policy, { HOME: w.home, ...env })), prefs, w.privateRoot, version)

  test("Keychain naming: unset stays the ordinary item; any explicit CLAUDE_CONFIG_DIR (even ~/.claude) is another item", () => {
    expect(selectClaudeBase({}, { HOME: "/h" })).toEqual({ configDir: path.join("/h", ".claude"), rootSetting: "unset", selectedBy: "default:~/.claude" })
    expect(claudeKeychainService("/h/.claude", "unset")).toBe("Claude Code-credentials")
    // Same directory, set explicitly: a different (hashed) item — the trap hprof must avoid.
    expect(claudeKeychainService("/h/.claude", "set")).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/)
    expect(selectClaudeBase({}, { HOME: "/h", CLAUDE_CONFIG_DIR: "/x" })).toMatchObject({ configDir: "/x", rootSetting: "set" })
    expect(selectClaudeBase({}, { CLAUDE_CONFIG_DIR: "rel" }).configDir).toBeNull()
    expect(Result.isFailure(Schema.decodeUnknownResult(ClaudeContextPolicy)({ configDir: "rel" }))).toBe(true)
  })

  test("shared: model snapshot from base, root left unset, curated flags, plugin manifest; nothing secret read", async () => {
    const w = claudeWorld({ model: "base-model", permissions: { allow: ["SECRET-RULE"] } })
    const d = await describeWorld(w)
    expect(d).toMatchObject({ route: "shared-native-root", readiness: "ready", selection: "degraded" })
    expect(d.base).toEqual({ configDir: path.join(w.home, ".claude"), rootSetting: "unset", selectedBy: "default:~/.claude" })
    expect(d.auth).toMatchObject({ keychainService: "Claude Code-credentials", sharing: "shared-native", readiness: "not-checked" })
    expect(d.settings.model).toEqual({ value: "base-model", from: "base" })
    expect(JSON.stringify(d)).not.toContain("SECRET")
    const c = claudeLaunchContribution(d, { target, profileId: "dev" })
    if (Result.isFailure(c)) throw new Error(c.failure.message)
    expect(c.success.rootValue).toBeNull()
    expect(c.success.args).toEqual(["--setting-sources", "", "--settings", { generated: "settings.json" }, "--plugin-dir", { generated: "" }, "--strict-mcp-config"])
    expect(d.modelVisibleSkills).toBe("profile-only")
    expect(c.success.settings).toEqual({ permissions: { additionalDirectories: [], deny: ["Skill(doctor)"] }, enabledPlugins: Object.fromEntries(CLAUDE_BUILTIN_PLUGINS.map((name) => [`${name}@builtin`, false])), model: "base-model" })
    expect(c.success.env).toEqual({ CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" })
    expect(c.success.args).not.toContain("--bare")
    expect(c.success.args).not.toContain("--safe-mode")
    expect(c.success.generated.map((g) => g.relative)).toEqual([".claude-plugin/plugin.json"])
    expect(JSON.parse(c.success.generated[0]!.content).name).toBe("hprof-dev")
  })

  test("profile prompt: exactly one inline --append-system-prompt after the plugin dir; byte cap refuses typed", async () => {
    const w = claudeWorld()
    const d = await describeWorld(w)
    const prompt = "PROFILE_PROMPT_MARKER\n\tsecond line"
    const c = claudeLaunchContribution(d, { target, profileId: "dev", prompt })
    if (Result.isFailure(c)) throw new Error(c.failure.message)
    expect(c.success.args).toEqual(["--setting-sources", "", "--settings", { generated: "settings.json" }, "--plugin-dir", { generated: "" }, "--append-system-prompt", prompt, "--strict-mcp-config"])
    expect(c.success.args.filter((a) => a === "--append-system-prompt" || a === "--system-prompt")).toEqual(["--append-system-prompt"])
    // The cap counts UTF-8 bytes: 40,000 three-byte characters (120,000 bytes) are refused before any launch.
    const big = claudeLaunchContribution(d, { target, profileId: "dev", prompt: "\u4e2d".repeat(40_000) })
    expect(Result.isFailure(big) && big.failure.code).toBe("CLAUDE_PROMPT_TOO_LARGE")
    expect(Result.isFailure(big) && big.failure.message).not.toContain("\u4e2d")
  })

  test("profile-only model context from 2.1.333 on; newer and unreadable versions launch with it and a note", async () => {
    const w = claudeWorld()
    for (const version of ["2.1.333", "2.1.337", "2.1.339"]) expect((await describeWorld(w, {}, {}, {}, version)).modelVisibleSkills).toBe("profile-only")
    const older = await describeWorld(w, {}, {}, {}, "2.1.74")
    expect(older.modelVisibleSkills).toBe("native-defaults")
    const oldLaunch = claudeLaunchContribution(older, { target, profileId: "dev" })
    expect(Result.isSuccess(oldLaunch) && oldLaunch.success.env).toEqual({})
    for (const version of ["2.1.340", "3.0.0", null]) {
      const untested = await describeWorld(w, {}, {}, {}, version)
      expect(untested.readiness).toBe("ready")
      expect(untested.modelVisibleSkills).toBe("profile-only")
      expect(untested.version.status).toBe(version === null ? "unknown" : "untested")
      expect(untested.limitations.at(-1)).toMatch(version === null ? /^Claude Code version could not be read/ : new RegExp(`^Claude Code ${version} is not a tested version`))
      expect(Result.isSuccess(claudeLaunchContribution(untested, { target, profileId: "dev" }))).toBe(true)
    }
  })

  test("an ordinary CLAUDE_CONFIG_DIR is passed through identically; the profile model wins", async () => {
    const w = claudeWorld(null)
    const configDir = path.join(w.root, "custom-claude")
    write(path.join(configDir, "settings.json"), JSON.stringify({ model: "custom-base" }))
    const d = await describeWorld(w, {}, { CLAUDE_CONFIG_DIR: configDir }, { model: "profile-model" })
    expect(d.base.rootSetting).toBe("set")
    expect(d.settings.model).toEqual({ value: "profile-model", from: "profile" })
    const c = claudeLaunchContribution(d, { target, profileId: "dev" })
    expect(Result.isSuccess(c) && c.success.rootValue).toBe(configDir)
  })

  test("D1a: an explicit configDir is shared only when it reproduces the ordinary root decision", async () => {
    const w = claudeWorld({ model: "m" })
    const ordinaryDefault = path.join(w.home, ".claude")
    const launch = (d: Awaited<ReturnType<typeof describeWorld>>) => claudeLaunchContribution(d, { target, profileId: "dev" })
    // Ordinary env unset + binding equal to $HOME/.claude: keep it unset (ordinary Keychain item).
    const same = await describeWorld(w, { configDir: ordinaryDefault })
    expect(same.readiness).toBe("ready")
    expect(same.base.rootSetting).toBe("unset")
    expect(same.auth.keychainService).toBe("Claude Code-credentials")
    const sameLaunch = launch(same)
    expect(Result.isSuccess(sameLaunch) && sameLaunch.success.rootValue).toBeNull()
    // Ordinary env unset + binding elsewhere: setting it would select another item -> refused.
    const other = path.join(w.root, "other-claude")
    fs.mkdirSync(other)
    const differs = await describeWorld(w, { configDir: other })
    expect(differs.readiness).toBe("blocked:claude-config-dir-differs-from-ordinary")
    const refused = launch(differs)
    expect(Result.isFailure(refused) && refused.failure.code).toBe("CLAUDE_CONFIG_DIR_DIFFERS")
    expect(Result.isFailure(refused) && refused.failure.message).toContain("Claude Code-credentials")
    expect(Result.isFailure(refused) && refused.failure.message).toContain(claudeKeychainService(other, "set"))
    // Ordinary env set to X: the binding must be exactly X (it is set, and Claude hashes the exact string).
    const exact = await describeWorld(w, { configDir: other }, { CLAUDE_CONFIG_DIR: other })
    expect(exact.readiness).toBe("ready")
    const exactLaunch = launch(exact)
    expect(Result.isSuccess(exactLaunch) && exactLaunch.success.rootValue).toBe(other)
    expect((await describeWorld(w, { configDir: ordinaryDefault }, { CLAUDE_CONFIG_DIR: other })).readiness).toBe("blocked:claude-config-dir-differs-from-ordinary")
    expect((await describeWorld(w, { configDir: `${other}/` }, { CLAUDE_CONFIG_DIR: other })).readiness).toBe("blocked:claude-config-dir-differs-from-ordinary")
  })

  test("identity-bearing user settings block by key NAME (values never surface)", async () => {
    const w = claudeWorld({ apiKeyHelper: "/SECRET/helper.sh", env: { ANTHROPIC_BASE_URL: "https://SECRET.example", EDITOR: "vim" }, model: "m" })
    const d = await describeWorld(w)
    expect(d.readiness).toBe("blocked:claude-identity-in-user-settings")
    expect(d.settings.identityKeys).toEqual(["apiKeyHelper", "env.ANTHROPIC_BASE_URL"])
    expect(JSON.stringify(d)).not.toContain("SECRET")
    const c = claudeLaunchContribution(d, { target, profileId: "dev" })
    expect(Result.isFailure(c) && c.failure.code).toBe("CLAUDE_IDENTITY_IN_USER_SETTINGS")
  })

  test("unreadable settings, untested versions and isolation", async () => {
    expect((await describeWorld(claudeWorld("{not json"))).readiness).toBe("blocked:claude-user-settings-unreadable")
    const old = await describeWorld(claudeWorld(), {}, {}, {}, "2.0.1")
    expect(old.readiness).toBe("ready")
    expect(old.modelVisibleSkills).toBe("native-defaults")
    expect((await describeWorld(claudeWorld(), {}, {}, {}, "2.1.337")).version.status).toBe("tested")
    const w = claudeWorld({ apiKeyHelper: "/x" })
    const d = await describeWorld(w, { identity: "isolated" })
    expect(d).toMatchObject({ route: "isolated", readiness: "ready", base: { configDir: null, rootSetting: "private" } })
    expect(d.auth.keychainService).toBe(claudeKeychainService(w.privateRoot, "set"))
    const c = claudeLaunchContribution(d, { target, profileId: "dev" })
    expect(Result.isSuccess(c) && c.success.rootValue).toBe(w.privateRoot)
  })
})

describe("Codex context", () => {
  const codexWorld = (config: string | null = 'model = "base-model"\nmodel_provider = "openai"\n', auth = true) => {
    const root = tmp()
    const base = path.join(root, "codex-home")
    fs.mkdirSync(base, { recursive: true })
    if (config !== null) write(path.join(base, "config.toml"), config)
    if (auth) write(path.join(base, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-FAKE-SECRET" }))
    const privateRoot = path.join(root, "state", "native")
    fs.mkdirSync(privateRoot, { recursive: true })
    return { root, base, privateRoot, requirements: path.join(root, "requirements.toml") }
  }
  const inspect = (w: ReturnType<typeof codexWorld>, policy: CodexContextPolicy = {}) =>
    run(inspectCodexContext(policy, { HOME: path.join(w.root, "home"), CODEX_HOME: w.base }, w.privateRoot, { requirementsFile: w.requirements }))
  const describeWorld = async (w: ReturnType<typeof codexWorld>, policy: CodexContextPolicy = {}, prefs: CodexPreferences = {}, version: string | null = "0.171.0") => {
    const facts = await inspect(w, policy)
    return { facts, d: describeCodexContext(policy, facts, prefs, w.privateRoot, version) }
  }

  test("config extraction keeps only allowlisted keys and names other provider fields", () => {
    const facts = extractCodexConfig([
      'model = "m"', 'model_provider = "corp"', 'cli_auth_credentials_store = "file"', 'notify = ["SECRET"]',
      "[model_providers.corp]", 'name = "Corp"', 'base_url = "https://corp.example/v1"', 'env_key = "CORP_KEY"',
      'experimental_bearer_token = "SECRET-TOKEN"', 'http_headers = { "X-Key" = "SECRET" }'
    ].join("\n"))
    expect(facts.preferences).toEqual({ model: "m", model_provider: "corp" })
    expect(facts.provider).toEqual({ id: "corp", fields: { name: "Corp", base_url: "https://corp.example/v1", env_key: "CORP_KEY" }, otherKeys: ["experimental_bearer_token", "http_headers"] })
    expect(JSON.stringify(facts)).not.toContain("SECRET")
    expect(extractCodexConfig("[[[").state).toBe("invalid")
  })

  test("shared file store: owned auth.json link, overlays with provenance, env-key names, reference text", async () => {
    const w = codexWorld([
      'model = "base-model"', 'model_provider = "corp"', 'model_reasoning_effort = "high"',
      "[model_providers.corp]", 'name = "Corp"', 'base_url = "http://127.0.0.1:9/v1"', 'env_key = "CORP_KEY"', 'wire_api = "responses"'
    ].join("\n"))
    const { facts, d } = await describeWorld(w, {}, { model: "profile-model" })
    expect(d).toMatchObject({ route: "private-home-file-link", readiness: "ready", selection: "degraded", modelVisibleSkills: "profile-references", projectInstructions: "not-injected" })
    expect(d.auth).toMatchObject({ store: "file", source: path.join(w.base, "auth.json"), sharing: "shared-file-link", reference: { state: "missing" } })
    expect(d.preferences.values).toEqual({ model: { value: "profile-model", from: "profile" }, model_provider: { value: "corp", from: "base" }, model_reasoning_effort: { value: "high", from: "base" } })
    expect(JSON.stringify(d)).not.toContain("sk-FAKE")
    const c = codexLaunchContribution(d, facts, { target, skills: [{ id: "alpha", path: "/canon/alpha" }], mcp: { overlays: ["-c", "mcp_servers.docs={ command = \"node\" }"], envNames: ["DOCS_TOKEN"] } })
    if (Result.isFailure(c)) throw new Error(c.failure.message)
    expect(c.success.nativeLinks).toEqual([{ relative: "auth.json", target: path.join(w.base, "auth.json") }])
    expect(c.success.rootValue).toBe(w.privateRoot)
    expect([...c.success.envNames].sort()).toEqual(["CORP_KEY", "DOCS_TOKEN"])
    const args = c.success.args as Array<string>
    for (const control of ["skills.include_instructions=false", "skills.bundled.enabled=false", "project_doc_max_bytes=0"]) expect(args).toContain(control)
    expect(args).toContain('cli_auth_credentials_store="file"')
    expect(args).toContain('model="profile-model"')
    expect(args).toContain('model_providers.corp={ name = "Corp", base_url = "http://127.0.0.1:9/v1", env_key = "CORP_KEY", wire_api = "responses" }')
    const instructions = args.find((a) => a.startsWith("developer_instructions="))!
    const skillDoc = path.join("/canon/alpha", "SKILL.md")
    expect(JSON.parse(instructions.slice("developer_instructions=".length))).toContain(JSON.stringify(skillDoc))
    expect(args.slice(-2)).toEqual(["-c", "mcp_servers.docs={ command = \"node\" }"])
  })

  test("profile prompt: one developer_instructions overlay, prompt first then skill references; prompt-only profiles too", async () => {
    const { facts, d } = await describeWorld(codexWorld())
    const prompt = 'PROFILE_PROMPT_MARKER "quoted" \\ backslash\n\tindented'
    const decoded = (args: ReadonlyArray<unknown>) => {
      const overlays = (args as Array<string>).filter((a) => a.startsWith("developer_instructions="))
      expect(overlays).toHaveLength(1)
      return JSON.parse(overlays[0]!.slice("developer_instructions=".length)) as string
    }
    const both = codexLaunchContribution(d, facts, { target, skills: [{ id: "alpha", path: "/canon/alpha" }], prompt })
    if (Result.isFailure(both)) throw new Error(both.failure.message)
    const text = decoded(both.success.args)
    expect(text.startsWith(`${prompt}\n\nOperator-selected canonical skill references:`)).toBe(true)
    // A prompt-only profile still gets the overlay (otherwise the prompt would silently drop).
    const only = codexLaunchContribution(d, facts, { target, skills: [], prompt })
    if (Result.isFailure(only)) throw new Error(only.failure.message)
    expect(decoded(only.success.args)).toBe(prompt)
    // Neither: no overlay at all (unchanged).
    const none = codexLaunchContribution(d, facts, { target, skills: [] })
    expect(Result.isSuccess(none) && (none.success.args as Array<string>).some((a) => a.startsWith("developer_instructions="))).toBe(false)
  })

  test("profile prompt: the TOML-escaped overlay is capped at 100,000 bytes (escapes count)", async () => {
    const { facts, d } = await describeWorld(codexWorld())
    // 50,000 newlines are 50,000 characters but 100,000 escaped bytes.
    const tooBig = codexLaunchContribution(d, facts, { target, skills: [], prompt: `x${"\n".repeat(50_000)}x` })
    expect(Result.isFailure(tooBig) && tooBig.failure.code).toBe("CODEX_PROMPT_TOO_LARGE")
    const fits = codexLaunchContribution(d, facts, { target, skills: [], prompt: "x".repeat(60_000) })
    expect(Result.isSuccess(fits)).toBe(true)
  })

  test("keyring/auto/ephemeral stores and admin requirements block shared identity", async () => {
    for (const store of ["keyring", "auto", "ephemeral"]) {
      const { d } = await describeWorld(codexWorld(`cli_auth_credentials_store = "${store}"\n`))
      expect(d.readiness).toBe("blocked:codex-keyring-per-home")
    }
    const w = codexWorld()
    write(w.requirements, 'cli_auth_credentials_store = "keyring"\n')
    const { facts, d } = await describeWorld(w)
    expect(d.readiness).toBe("blocked:codex-keyring-per-home")
    const c = codexLaunchContribution(d, facts, { target, skills: [] })
    expect(Result.isFailure(c) && c.failure.code).toBe("CODEX_KEYRING_PER_HOME")
  })

  test("missing base auth.json: readiness missing, refused, nothing created", async () => {
    const w = codexWorld(undefined, false)
    const before = listing(w.base)
    const { facts, d } = await describeWorld(w)
    expect(d.readiness).toBe("missing")
    const c = codexLaunchContribution(d, facts, { target, skills: [] })
    expect(Result.isFailure(c) && c.failure.code).toBe("CODEX_BASE_AUTH_MISSING")
    expect(listing(w.base)).toEqual(before)
    expect(listing(w.privateRoot)).toEqual([])
  })

  test("reference drift: an owned link is fine; a replaced file or foreign link is refused, never repaired", async () => {
    const w = codexWorld()
    const reference = path.join(w.privateRoot, "auth.json")
    fs.symlinkSync(path.join(w.base, "auth.json"), reference)
    expect((await describeWorld(w)).d.auth.reference?.state).toBe("owned-link")
    expect((await describeWorld(w)).d.readiness).toBe("ready")
    // A profile logout unlinks the reference; a profile login then writes a private file.
    fs.unlinkSync(reference)
    write(reference, JSON.stringify({ OPENAI_API_KEY: "sk-PRIVATE" }))
    const replaced = await describeWorld(w)
    expect(replaced.d.readiness).toBe("blocked:codex-auth-reference-replaced")
    const c = codexLaunchContribution(replaced.d, replaced.facts, { target, skills: [] })
    expect(Result.isFailure(c) && c.failure.code).toBe("CODEX_AUTH_REFERENCE_REPLACED")
    expect(fs.readFileSync(reference, "utf-8")).toContain("sk-PRIVATE")
    fs.rmSync(reference)
    fs.symlinkSync(path.join(w.root, "elsewhere.json"), reference)
    expect((await describeWorld(w)).d.readiness).toBe("blocked:codex-auth-reference-replaced")
  })

  test("a base provider table with secret-capable fields is not inherited", async () => {
    const w = codexWorld(['model_provider = "corp"', "[model_providers.corp]", 'base_url = "https://x"', 'experimental_bearer_token = "SECRET"'].join("\n"))
    const { d } = await describeWorld(w)
    expect(d.readiness).toBe("blocked:codex-provider-not-inheritable")
    expect(d.preferences.provider).toEqual({ id: "corp", inherited: false, otherKeys: ["experimental_bearer_token"] })
    // An explicit profile provider takes over and nothing from the table is needed.
    expect((await describeWorld(w, {}, { model_provider: "openai" })).d.readiness).toBe("ready")
  })

  test("isolated: no base reads, no link, profile-only preferences; untested versions launch with a note", async () => {
    const w = codexWorld('cli_auth_credentials_store = "keyring"\nmodel = "base"\n')
    const { facts, d } = await describeWorld(w, { identity: "isolated" }, { model: "own" })
    expect(d).toMatchObject({ route: "isolated", readiness: "ready", base: { home: null } })
    expect(d.preferences.values.model).toEqual({ value: "own", from: "profile" })
    const c = codexLaunchContribution(d, facts, { target, skills: [] })
    expect(Result.isSuccess(c) && c.success.nativeLinks).toEqual([])
    for (const version of ["0.170.0", "0.200.0", null]) {
      const { facts: f, d: u } = await describeWorld(codexWorld(), {}, {}, version)
      expect(u.readiness).toBe("ready")
      expect(u.version.status).toBe(version === null ? "unknown" : "untested")
      expect(u.limitations.at(-1)).toContain("hprof launches it anyway")
      expect(Result.isSuccess(codexLaunchContribution(u, f, { target, skills: [] }))).toBe(true)
    }
  })

  test("a Windows npm .cmd shim target is refused by name, even with an unreadable version (no shell, no shim parsing)", async () => {
    // A .cmd target cannot be spawned without a shell, so its `--version` read fails and readiness is
    // version-unverified; the shim refusal must win so the operator sees the actionable cause.
    const { facts, d } = await describeWorld(codexWorld(), {}, {}, null)
    const shim = { executable: "C:\\Users\\someone\\AppData\\Roaming\\npm\\codex.cmd", prefixArgs: [] }
    for (const platform of ["win32"] as const) {
      const c = codexLaunchContribution(d, facts, { target: shim, skills: [], platform })
      if (Result.isSuccess(c)) throw new Error("expected refusal")
      expect(c.failure.code).toBe("LAUNCH_SHELL_SHIM")
      expect(c.failure.message).toContain("codex.cmd")
      expect(c.failure.message).toMatch(/codex\.exe|node\.exe/)
      expect(c.failure.message).not.toContain("someone")
    }
    const bat = codexLaunchContribution(d, facts, { target: { executable: "D:\\tools\\CODEX.BAT", prefixArgs: [] }, skills: [], platform: "win32" })
    expect(Result.isFailure(bat) && bat.failure.code).toBe("LAUNCH_SHELL_SHIM")
    // Elsewhere a .cmd name is an ordinary file name; an unreadable version is reported, not refused.
    const posix = codexLaunchContribution(d, facts, { target: { executable: "/opt/codex.cmd", prefixArgs: [] }, skills: [], platform: "linux" })
    expect(Result.isSuccess(posix)).toBe(true)
    const exe = codexLaunchContribution(d, facts, { target: { executable: "C:\\tools\\codex.exe", prefixArgs: [] }, skills: [], platform: "win32" })
    expect(Result.isSuccess(exe)).toBe(true)
  })
})
