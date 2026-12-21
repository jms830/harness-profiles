#!/usr/bin/env node
// Cold-artifact smoke for a compiled hprof binary: `node scripts/artifact-smoke.mjs <binary> [--receipt out.json]`.
// Plain ESM runnable by Node or Bun, so it can run inside a Linux container that has no Bun and no
// source tree. Copies the binary to a renamed path in a fresh temp dir, works from an unrelated cwd
// containing poison .env/.env.local/bunfig.toml, and checks the public CLI contract. Fake natives
// are node scripts; nothing signs in, contacts a provider or reads real user configuration.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const [source, ...rest] = process.argv.slice(2)
if (!source) { console.error("usage: artifact-smoke.mjs <binary> [--receipt file]"); process.exit(2) }
const receiptAt = rest.indexOf("--receipt")
const node = process.execPath.includes("bun") ? (spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).stdout.trim() || process.execPath) : process.execPath
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "hprof-artifact-")))
const bin = path.join(root, "relocated", process.platform === "win32" ? "renamed-tool.exe" : "renamed-tool")
fs.mkdirSync(path.dirname(bin))
fs.copyFileSync(source, bin)
fs.chmodSync(bin, 0o755)
const cwd = path.join(root, "cwd")
const markers = path.join(root, "markers")
fs.mkdirSync(cwd); fs.mkdirSync(markers)
// Poison: Bun would autoload these at startup unless the artifact disables it.
fs.writeFileSync(path.join(cwd, ".env"), "HPROF_SMOKE_VAR=POISON_DOTENV\nPI_CODING_AGENT_DIR=/poison\n")
fs.writeFileSync(path.join(cwd, ".env.local"), "HPROF_SMOKE_VAR=POISON_DOTENV_LOCAL\n")
fs.writeFileSync(path.join(cwd, "bunfig.toml"), `preload = ["./poison.ts"]\n`)
fs.writeFileSync(path.join(cwd, "poison.ts"), `require("fs").writeFileSync(${JSON.stringify(path.join(markers, "bunfig-preload"))}, "1")\n`)

const env = { PATH: process.env.PATH, HOME: path.join(root, "home"), TMPDIR: os.tmpdir(), LANG: "C" }
fs.mkdirSync(env.HOME)
const hprof = (args, extraEnv = {}, input) => {
  const r = spawnSync(bin, args, { cwd, env: { ...env, ...extraEnv }, encoding: "utf8", input })
  return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr }
}
const checks = []
const check = (name, fn) => {
  try { const detail = fn(); checks.push({ name, ok: true, ...(detail ? { detail } : {}) }) }
  catch (error) { checks.push({ name, ok: false, error: String(error?.message ?? error).slice(0, 400) }) }
}
const assert = (cond, message) => { if (!cond) throw new Error(message) }

// Fixture: canonical skills (complete YAML features), manifest, fake natives.
const skill = (dir, front) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "SKILL.md"), `---\n${front}\n---\n# body\n`) }
skill(path.join(root, "skills", "alpha"), "name: alpha\ndescription: &d |\n  Block scalar\n  description\nmetadata:\n  copy: *d\n  \"quoted key\": [1, 2]")
skill(path.join(root, "skills", "beta"), "name: beta\ndescription: 'quoted ''single'''")
skill(path.join(root, "bad", "broken"), "name: broken\ndescription: [unclosed")
fs.mkdirSync(path.join(root, "work"))
const fakePi = path.join(root, "fake-pi.mjs")
fs.writeFileSync(fakePi, `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--sleep")) { process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(path.join(markers, "child-sigterm"))}, "1"); process.exit(143) }); fs.writeFileSync(${JSON.stringify(path.join(markers, "child-started"))}, "1"); setInterval(() => {}, 1000) }
else { let input = ""; process.stdin.on("data", (c) => input += c); process.stdin.on("end", () => { process.stdout.write(JSON.stringify({ args, root: process.env.PI_CODING_AGENT_DIR, smoke: process.env.HPROF_SMOKE_VAR ?? null, offline: process.env.PI_OFFLINE, input, cwd: process.cwd() }) + "\\n"); process.exit(37) }) }
`)
const manifest = {
  version: 2,
  stateRoot: path.join(root, "state"),
  sources: { authored: { root: path.join(root, "skills"), origin: "authored", owner: "user" } },
  bindings: {}, base: ["alpha"],
  profiles: { dev: { purpose: "Artifact smoke", cwd: path.join(root, "work"), add: ["beta"], exclude: [], native: { pi: { identity: "isolated" } } } },
  targets: { pi: { executable: node, prefixArgs: [fakePi], env: ["HPROF_SMOKE_VAR"] } },
  mcp: { servers: { docs: { command: node, args: ["/opt/docs.mjs"] }, other: { url: "http://127.0.0.1:9/mcp" } }, base: ["docs"] }
}
const file = path.join(root, "profiles.json")
fs.writeFileSync(file, JSON.stringify(manifest, null, 2))
const ordinary = path.join(env.HOME, ".pi", "agent", "settings.json")
fs.mkdirSync(path.dirname(ordinary), { recursive: true }); fs.writeFileSync(ordinary, "{\"defaultModel\":\"ordinary\"}")
const ordinaryBefore = fs.readFileSync(ordinary, "utf8")
const sha = (f) => createHash("sha256").update(fs.readFileSync(f)).digest("hex")

check("version and help run without the source tree; startup autoload disabled", () => {
  const v = hprof(["--version"]); assert(v.status === 0 && /^hprof v\d/.test(v.stdout), `version: ${v.status} ${v.stdout}${v.stderr}`)
  const h = hprof(["--help"]); assert(h.status === 0 && /SUBCOMMANDS/.test(h.stdout) && /run/.test(h.stdout), "help lists subcommands")
  assert(!fs.existsSync(path.join(markers, "bunfig-preload")), "cwd bunfig preload executed")
  return v.stdout.trim()
})
check("self-invocation names the relocated binary with no script argument", () => {
  const s = JSON.parse(hprof(["self-invocation"]).stdout)
  assert(s.kind === "standalone" && s.executable === bin && s.args.length === 0, JSON.stringify(s))
})
check("plan resolves complete YAML frontmatter and selected MCP only; creates nothing", () => {
  const p = hprof(["plan", file, "dev", "--json"]); assert(p.status === 0, p.stderr)
  const plan = JSON.parse(p.stdout)
  assert(JSON.stringify(plan.selected.map((s) => s.id)) === "[\"alpha\",\"beta\"]", "selected skills")
  assert(JSON.stringify(plan.mcp.selected) === "[\"docs\"]", "selected MCP")
  assert(plan.nativeContext.route === "isolated", "isolated route")
  assert(!fs.existsSync(manifest.stateRoot), "plan created state")
})
check("typed value-safe errors: malformed YAML and secret-bearing MCP", () => {
  const bad = structuredClone(manifest); bad.sources.authored.root = path.join(root, "bad")
  const badFile = path.join(root, "bad.json"); fs.writeFileSync(badFile, JSON.stringify({ ...bad, base: [], profiles: { dev: { ...bad.profiles.dev, add: [] } } }))
  // An unselected malformed bundle is skipped with a typed warning, not a failure.
  const r = hprof(["validate", badFile, "--json"])
  const warning = r.status === 0 ? JSON.parse(r.stderr).warning : undefined
  assert(warning?.code === "SKILL_BUNDLE_SKIPPED" && warning.message.includes("SKILL_FRONTMATTER"), `${r.status} ${r.stderr}`)
  const secret = "sk-test-0000000000000000"
  const leaky = structuredClone(manifest); leaky.mcp.servers.other.headers = { Authorization: `Bearer ${secret}` }
  const leakyFile = path.join(root, "leaky.json"); fs.writeFileSync(leakyFile, JSON.stringify(leaky))
  const s = hprof(["plan", leakyFile, "dev"])
  assert(s.status === 1 && /MCP_SECRET_LITERAL/.test(s.stderr) && !s.stderr.includes(secret), s.stderr)
})
check("run: literal argv, cwd, explicit inherited env only, stdin/stdout passthrough, native status", () => {
  const literal = "a b & ; $(x) \"q\""
  const r = hprof(["run", file, "dev", "pi", "strict", "--", "--print", literal], { HPROF_SMOKE_VAR: "from-real-env", UNLISTED_SECRET: "never" }, "stdin-bytes")
  assert(r.status === 37, `status ${r.status} ${r.stderr}`)
  const seen = JSON.parse(r.stdout)
  assert(seen.args.at(-1) === literal && seen.args.includes("--no-extensions"), "argv")
  assert(seen.cwd === path.join(root, "work"), "cwd")
  assert(seen.smoke === "from-real-env", `inherited env ${seen.smoke}`)
  assert(seen.input === "stdin-bytes" && seen.offline === "1", "stdin/offline")
  assert(seen.root === path.join(manifest.stateRoot, "profiles", "dev", "pi", "native"), "private root (isolated)")
  assert(!r.stdout.includes("never"), "unlisted env leaked")
  // Not set in the real environment: the poison .env/.env.local values must not appear.
  const unset = JSON.parse(hprof(["run", file, "dev", "pi", "strict", "--"], {}, "").stdout)
  assert(unset.smoke === null, `.env autoload leaked ${unset.smoke}`)
})
const lockFile = path.join(manifest.stateRoot, "profiles", "dev", "pi", ".lock")
const signalCheck = (variant) => new Promise((resolve) => {
  // trap: the child handles SIGTERM and exits 143 (hprof must report status 143);
  // die: the child is killed by SIGTERM (hprof must die by SIGTERM itself).
  const state = path.join(root, `state-${variant}`)
  const started = path.join(markers, `${variant}-started`)
  const got = path.join(markers, `${variant}-sigterm`)
  const sleeper = path.join(root, `sleeper-${variant}.mjs`)
  fs.writeFileSync(sleeper, `import fs from "node:fs";
${variant === "trap" ? `process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(got)}, "1"); process.exit(143) });` : ""}
fs.writeFileSync(${JSON.stringify(started)}, "1"); setInterval(() => {}, 1000)
`)
  // Its own state root: a view belongs to exactly one manifest file.
  const m2 = structuredClone(manifest); m2.targets.pi.prefixArgs = [sleeper]; m2.stateRoot = state
  const f2 = path.join(root, `${variant}.json`); fs.writeFileSync(f2, JSON.stringify(m2))
  const view = path.join(state, "profiles", "dev", "pi")
  const lock = path.join(view, ".lock")
  const leases = () => { try { return fs.readdirSync(path.join(view, "leases")).filter((name) => !name.startsWith(".")).length } catch { return 0 } }
  const child = spawn(bin, ["run", f2, "dev", "pi", "strict", "--"], { cwd, env, stdio: "ignore" })
  const begun = Date.now()
  const poll = setInterval(() => {
    if (fs.existsSync(started)) {
      clearInterval(poll)
      // A run holds a session lease, not the mutation lock, so other sessions can start beside it.
      const leasesDuring = leases()
      const lockDuring = fs.existsSync(lock)
      child.kill("SIGTERM")
      child.once("exit", (code, signal) => {
        const outcome = variant === "trap" ? code === 143 && signal === null && fs.existsSync(got) : signal === "SIGTERM"
        const leasesAfter = leases()
        const lockAfter = fs.existsSync(lock)
        checks.push({ name: `signal (${variant}): SIGTERM forwarded once; native outcome mirrored; session lease held during run (lock free), released after`, ok: outcome && leasesDuring === 1 && !lockDuring && leasesAfter === 0 && !lockAfter, detail: { code, signal, leasesDuring, lockDuring, leasesAfter, lockAfter } })
        resolve()
      })
    } else if (Date.now() - begun > 20000) { clearInterval(poll); child.kill("SIGKILL"); checks.push({ name: `signal (${variant})`, ok: false, error: "child never started" }); resolve() }
  }, 50)
})
if (process.platform !== "win32") {
  await signalCheck("trap")
  await signalCheck("die")
}
check("owned view lifecycle: remove preserves sources; recover takes over a dead writer lock only", () => {
  const before = sha(path.join(root, "skills", "alpha", "SKILL.md"))
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, host: os.hostname(), token: "dead" }))
  const blocked = hprof(["apply", file, "dev", "pi", "strict"])
  assert(blocked.status === 1 && /VIEW_LOCKED|locked/.test(blocked.stderr), `stale lock should block apply: ${blocked.stderr}`)
  const rec = hprof(["recover", file, "dev", "pi"]); assert(rec.status === 0, `recover ${rec.stderr}`)
  assert(hprof(["apply", file, "dev", "pi", "strict"]).status === 0, "apply after recover")
  const rm = hprof(["remove", file, "dev", "pi"]); assert(rm.status === 0, rm.stderr)
  assert(sha(path.join(root, "skills", "alpha", "SKILL.md")) === before, "source changed")
  assert(fs.readdirSync(path.join(manifest.stateRoot, "profiles", "dev", "pi", "generations")).length === 0, "generations left")
})
check("forged native ownership cannot delete private identity or unrelated state", () => {
  const m = { ...structuredClone(manifest), stateRoot: path.join(root, "state-ownership") }
  const f = path.join(root, "ownership.json"); fs.writeFileSync(f, JSON.stringify(m))
  const applied = hprof(["apply", f, "dev", "pi", "strict"]); assert(applied.status === 0, applied.stderr)
  const view = path.join(m.stateRoot, "profiles", "dev", "pi")
  const auth = path.join(view, "native", "auth.json")
  const session = path.join(view, "native", "sessions.json")
  const privateBytes = "synthetic private state; never owned by hprof\n"
  fs.writeFileSync(auth, privateBytes); fs.writeFileSync(session, privateBytes)
  const receiptFile = path.join(view, "receipt.json")
  const receipt = JSON.parse(fs.readFileSync(receiptFile, "utf8"))
  for (const entry of ["auth.json", "sessions.json"]) {
    fs.writeFileSync(receiptFile, JSON.stringify({ ...receipt, nativeEntries: { ...receipt.nativeEntries, [entry]: { kind: "file", hash: sha(auth) } } }))
    const removed = hprof(["remove", f, "dev", "pi"])
    assert(fs.existsSync(auth) && fs.readFileSync(auth, "utf8") === privateBytes, "private identity file deleted or changed")
    assert(fs.existsSync(session) && fs.readFileSync(session, "utf8") === privateBytes, "unrelated native state deleted or changed")
    assert(removed.status === 1 && /VIEW_METADATA_INVALID/.test(removed.stderr), `forged ownership not refused: ${removed.status} ${removed.stderr}`)
  }
})
check("ordinary native settings are never touched", () => {
  assert(fs.readFileSync(ordinary, "utf8") === ordinaryBefore, "ordinary settings changed")
  assert(!fs.existsSync(path.join(markers, "bunfig-preload")), "preload ran during commands")
})

// --- Phase 9 qualification additions: shared Pi readiness, bindings, read-only reports, render ---
const tree = (dir) => (fs.readdirSync(dir, { recursive: true }).sort().map((entry) => {
  const full = path.join(dir, entry); const info = fs.lstatSync(full)
  return [entry, info.isSymbolicLink() ? `link:${fs.readlinkSync(full)}` : info.isDirectory() ? "<dir>" : sha(full)]
}))
const FAKE_KEY = "fake-key-not-real-0123456789"
const base = path.join(root, "pi-base")
fs.mkdirSync(base)
fs.writeFileSync(path.join(base, "auth.json"), JSON.stringify({ fakeprov: { type: "api_key", key: FAKE_KEY } }))
fs.writeFileSync(path.join(base, "models.json"), JSON.stringify({ providers: { fakeprov: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: FAKE_KEY, models: [{ id: "fake-model" }] } } }))
fs.writeFileSync(path.join(base, "settings.json"), JSON.stringify({ defaultProvider: "fakeprov", defaultModel: "fake-model" }))

check("v2 shared Pi from a synthetic base: sdk-host refused (PI_PACKAGE_UNBOUND, no Pi package in the artifact env) before any write; isolated plans; base untouched", () => {
  const before = tree(base)
  const shared = { ...structuredClone(manifest), stateRoot: path.join(root, "state-shared"), native: { pi: { baseAgentDir: base } } }
  shared.profiles = { dev: { ...shared.profiles.dev, native: undefined }, iso: { ...shared.profiles.dev, native: { pi: { identity: "isolated" } } } }
  delete shared.profiles.dev.native
  const sharedFile = path.join(root, "shared.json"); fs.writeFileSync(sharedFile, JSON.stringify(shared))
  const p = hprof(["plan", sharedFile, "dev", "--json"]); assert(p.status === 0, `plan ${p.stderr}`)
  const plan = JSON.parse(p.stdout)
  assert(plan.nativeContext.route === "sdk-host", `route ${plan.nativeContext.route}`)
  assert(plan.launch?.refused?.code === "PI_PACKAGE_UNBOUND", `readiness ${JSON.stringify(plan.launch)}`)
  const r = hprof(["run", sharedFile, "dev", "pi", "strict", "--"])
  assert(r.status === 1 && r.stdout === "" && /error\[PI_PACKAGE_UNBOUND\]/.test(r.stderr), `run ${r.status} ${r.stderr}`)
  assert(!fs.existsSync(shared.stateRoot), "refused run created state")
  const iso = JSON.parse(hprof(["plan", sharedFile, "iso", "--json"]).stdout)
  assert(iso.nativeContext.route === "isolated" && iso.launch?.refused === undefined, `isolated ${JSON.stringify(iso.launch)}`)
  for (const text of [p.stdout, r.stderr, JSON.stringify(iso)]) assert(!text.includes(FAKE_KEY), "credential value leaked")
  assert(JSON.stringify(tree(base)) === JSON.stringify(before), "base agent dir changed")
  return { route: plan.nativeContext.route, readiness: plan.launch.refused.code }
})

check("--bindings: a portable manifest resolves through a host's bindings file with visible origins; wrong host refused before writes", () => {
  const portable = structuredClone(manifest)
  delete portable.stateRoot; delete portable.sources.authored.root; delete portable.profiles.dev.cwd; delete portable.targets.pi.executable; delete portable.targets.pi.prefixArgs
  const portableFile = path.join(root, "portable.json"); fs.writeFileSync(portableFile, JSON.stringify(portable))
  const bindings = { version: 1, host: "artifact-host", stateRoot: path.join(root, "state-bound"), sources: { authored: { root: path.join(root, "skills") } }, profiles: { dev: { cwd: path.join(root, "work") } }, targets: { pi: { executable: node, prefixArgs: [fakePi] } } }
  const bindingsFile = path.join(root, "artifact.bindings.json"); fs.writeFileSync(bindingsFile, JSON.stringify(bindings))
  const p = hprof(["plan", portableFile, "dev", "--json", "--bindings", bindingsFile], { HPROF_HOST: "artifact-host" }); assert(p.status === 0, `plan ${p.stderr}`)
  const plan = JSON.parse(p.stdout)
  assert(plan.cwd === path.join(root, "work") && plan.stateRoot === bindings.stateRoot, "bound paths")
  assert(plan.pathOrigins?.["/stateRoot"] === `bindings:${bindingsFile}#artifact-host`, `origin ${JSON.stringify(plan.pathOrigins)}`)
  const viaEnv = hprof(["plan", portableFile, "dev", "--json"], { HPROF_HOST: "artifact-host", HPROF_BINDINGS: bindingsFile })
  assert(viaEnv.status === 0 && JSON.parse(viaEnv.stdout).id === plan.id, `env selection ${viaEnv.stderr}`)
  for (const command of [["plan", portableFile, "dev"], ["apply", portableFile, "dev"], ["run", portableFile, "dev", "pi", "strict", "--"]]) {
    const wrong = hprof(["--bindings", bindingsFile, ...command], { HPROF_HOST: "another-host" })
    assert(wrong.status === 1 && wrong.stdout === "" && /error\[BINDINGS_WRONG_HOST\]/.test(wrong.stderr), `${command[0]} wrong host: ${wrong.status} ${wrong.stderr}`)
  }
  assert(!fs.existsSync(bindings.stateRoot), "wrong-host command created state")
  const none = hprof(["plan", portableFile, "dev"])
  assert(none.status === 1 && /MANIFEST_INVALID/.test(none.stderr), "portable manifest without bindings must be refused")
})

check("drafts and report are read-only", () => {
  const drafts = path.join(root, "drafts")
  skill(path.join(drafts, "idea"), "name: idea\ndescription: A draft idea")
  const m = structuredClone(manifest); m.stateRoot = path.join(root, "state-report"); m.sources.authored.draftRoot = drafts
  const mFile = path.join(root, "report.json"); fs.writeFileSync(mFile, JSON.stringify(m))
  const before = [tree(path.join(root, "skills")), tree(drafts)]
  const d = hprof(["drafts", mFile, "--json"]); assert(d.status === 0, `drafts ${d.stderr}`)
  assert(JSON.parse(d.stdout).total === 1, `drafts total ${d.stdout.slice(0, 200)}`)
  const r = hprof(["report", mFile, "dev", "--json"]); assert(r.status === 0, `report ${r.stderr}`)
  assert(JSON.parse(r.stdout).profile === "dev", "report profile")
  assert(!fs.existsSync(m.stateRoot), "report/drafts created state")
  assert(JSON.stringify([tree(path.join(root, "skills")), tree(drafts)]) === JSON.stringify(before), "sources or drafts changed")
})

check("render hermes on a fixture profile: desired fragment and diff, nothing written, secrets not read", () => {
  const SECRET = "hermes-secret-never-read-0123456789"
  const hermes = path.join(root, "hermes-profile")
  skill(path.join(hermes, "skills", "local-only"), "name: local-only\ndescription: local")
  fs.writeFileSync(path.join(hermes, "config.yaml"), ["model:", `  api_key: ${SECRET}`, "skills:", "  external_dirs:", "    - /does/not/exist", ""].join("\n"))
  fs.writeFileSync(path.join(hermes, ".env"), `OPENAI_API_KEY=${SECRET}\n`)
  const m = { ...structuredClone(manifest), stateRoot: path.join(root, "state-render"), targets: {} }
  const mFile = path.join(root, "render.json"); fs.writeFileSync(mFile, JSON.stringify(m))
  const before = tree(hermes)
  const r = hprof(["render", mFile, "dev", "hermes", "--target", hermes, "--json"]); assert(r.status === 0, `render ${r.stderr}`)
  const out = JSON.parse(r.stdout)
  assert(out.target?.kind === "hermes-profile" && typeof out.fragment?.text === "string", "render shape")
  assert(out.fragment.text.includes(JSON.stringify(path.join(root, "skills", "alpha"))) || out.fragment.text.includes(path.join(root, "skills", "alpha")), "granted skill in desired fragment")
  assert(!r.stdout.includes(SECRET) && !r.stderr.includes(SECRET), "secret echoed")
  assert(JSON.stringify(tree(hermes)) === JSON.stringify(before), "render wrote to the target")
  assert(!fs.existsSync(m.stateRoot), "render created state")
})

const receipt = {
  kind: "hprof-artifact-smoke",
  platform: process.platform, arch: process.arch, os: os.release(),
  runner: process.versions.bun ? `bun ${process.versions.bun}` : `node ${process.version}`,
  binarySha256: sha(source), relocatedAs: path.basename(bin),
  ...(process.platform === "win32" ? { notApplicable: ["POSIX signal forwarding and termination"] } : {}),
  passed: checks.every((c) => c.ok), checks
}
fs.rmSync(root, { recursive: true, force: true })
const text = `${JSON.stringify(receipt, null, 2)}\n`
if (receiptAt >= 0 && rest[receiptAt + 1]) fs.writeFileSync(rest[receiptAt + 1], text)
process.stdout.write(text)
process.exitCode = receipt.passed ? 0 : 1
