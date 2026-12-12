#!/usr/bin/env node
// Claude Code shared-identity and curation probe.
// Disposable HOME/project/generated files; fake ANTHROPIC_API_KEY; ANTHROPIC_BASE_URL points at a
// local capture server that records the request body (model, system prompt, tool names) and
// answers 400, so no real model request happens. A fake `security` executable first on PATH logs
// the Keychain service names Claude asks for and answers "item not found" (exit 44): the real
// Keychain is never queried. Never reads ~/.claude or the real ~/.claude.json.
//   node probes/native-context/claude-identity-probe.mjs [claudeBinary...]
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const BINARIES = process.argv.slice(2).length ? process.argv.slice(2) : [join(process.env.HOME, ".local/share/claude/versions/2.1.333")]
const root = realpathSync(mkdtempSync(join(tmpdir(), "hprof-claude-id-")))
const P = (...s) => join(root, ...s)
const W = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s) }
const J = (o) => JSON.stringify(o, null, 2)
const skill = (name, marker) => `---\nname: ${name}\ndescription: ${marker} skill ${name}\n---\n# ${name}\n`
const MARKERS = ["USER_CLAUDEMD_MARKER", "PROJ_CLAUDEMD_MARKER", "USER_SKILL_MARKER", "PROJ_SKILL_MARKER", "SELECTED_SKILL_MARKER", "USER_AGENT_MARKER", "USER_CMD_MARKER", "PROFILE_APPEND", "FORWARDED_APPEND", "FORWARDED_REPLACE"]

function fixtures() {
  // Fake Keychain CLI: log argv, report "item could not be found".
  W(P("fakebin/security"), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${J(P("security.log"))}\nexit 44\n`)
  chmodSync(P("fakebin/security"), 0o755)
  // User config (stands in for ~/.claude).
  W(P("home/.claude/settings.json"), J({ model: "base-model-marker" }))
  W(P("home/.claude/CLAUDE.md"), "USER_CLAUDEMD_MARKER\n")
  W(P("home/.claude/skills/userskill/SKILL.md"), skill("userskill", "USER_SKILL_MARKER"))
  W(P("home/.claude/agents/useragent.md"), "---\nname: useragent\ndescription: USER_AGENT_MARKER agent\n---\nagent\n")
  W(P("home/.claude/commands/usercmd.md"), "---\ndescription: USER_CMD_MARKER command\n---\ncmd\n")
  W(P("home/.claude.json"), J({ hasCompletedOnboarding: true, projects: { [P("proj")]: { hasTrustDialogAccepted: true } } }))
  // Project.
  W(P("proj/.git/HEAD"), "ref: refs/heads/main\n")
  W(P("proj/CLAUDE.md"), "PROJ_CLAUDEMD_MARKER\n")
  W(P("proj/.claude/skills/projskill/SKILL.md"), skill("projskill", "PROJ_SKILL_MARKER"))
  // hprof-generated profile files.
  W(P("gen/settings.json"), J({ model: "profile-model-marker" }))
  W(P("gen/mcp.json"), J({ mcpServers: {} }))
  W(P("gen/plugin/.claude-plugin/plugin.json"), J({ name: "hprof-profile", version: "0.0.0", description: "selected skills" }))
  W(P("gen/plugin/skills/selected/SKILL.md"), skill("selected", "SELECTED_SKILL_MARKER"))
}

// Capture server: record each request body, answer a non-retryable 400.
const captured = []
const server = createServer((req, res) => {
  let body = ""
  req.on("data", (d) => (body += d))
  req.on("end", () => {
    try { captured.push({ url: req.url, body: JSON.parse(body) }) } catch { captured.push({ url: req.url, body: null }) }
    res.writeHead(400, { "content-type": "application/json" })
    res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "hprof probe endpoint" } }))
  })
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
const port = server.address().port

function run(bin, name, { args = [], env = {} } = {}) {
  captured.length = 0
  rmSync(P("security.log"), { force: true })
  return new Promise((resolve) => {
    const child = spawn(bin, ["-p", "probe", "--output-format", "stream-json", "--verbose", ...args], {
      cwd: P("proj"),
      env: {
        PATH: `${P("fakebin")}:${process.env.PATH}`, HOME: P("home"), TMPDIR: process.env.TMPDIR,
        ANTHROPIC_API_KEY: "sk-ant-fake-probe", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = "", err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    const kill = setTimeout(() => child.kill("SIGKILL"), 60000)
    child.on("close", (code, signal) => {
      clearTimeout(kill)
      const events = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
      const init = events.find((e) => e.type === "system" && e.subtype === "init") ?? {}
      const req = captured.find((c) => c.body?.messages)?.body
      // Whole request body: CLAUDE.md and skill listings may arrive in system, tools or messages.
      const system = req ? JSON.stringify(req) : ""
      resolve({
        name, args: args.map((a) => a.replaceAll(root, "<tmp>")), env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, String(v).replaceAll(root, "<tmp>")])),
        exit: { code, signal },
        requestModel: req?.model ?? null,
        requestCaptured: Boolean(req),
        markersInRequest: MARKERS.filter((m) => system.includes(m)),
        init: {
          model: init.model ?? null, apiKeySource: init.apiKeySource ?? null,
          skills: init.skills ?? null, slashCommands: (init.slash_commands ?? []).filter((c) => /userskill|projskill|selected|usercmd/.test(c)),
          agents: (init.agents ?? []).filter((a) => /useragent/.test(a)), plugins: (init.plugins ?? []).map((p) => p.name ?? p),
        },
        keychainQueries: existsSync(P("security.log")) ? [...new Set(readFileSync(P("security.log"), "utf-8").split("\n").filter(Boolean).map((l) => {
          const s = / -s (\S+(?: \S+)*?)(?: -|$)/.exec(l); return (s ? s[1] : l).replaceAll(root, "<tmp>")
        }))] : [],
        stderrTail: err.split("\n").filter(Boolean).slice(-3).map((l) => l.replaceAll(root, "<tmp>").slice(0, 300)),
      })
    })
  })
}

const curated = [
  "--setting-sources", "", "--settings", P("gen/settings.json"),
  `--mcp-config=${P("gen/mcp.json")}`, "--strict-mcp-config", "--plugin-dir", P("gen/plugin"),
]
try {
  fixtures()
  const report = { kind: "Claude Code identity/curation probe; disposable dirs; local 400 capture endpoint; fake security CLI", platform: process.platform, versions: {} }
  for (const bin of BINARIES) {
    const version = await new Promise((r) => { const c = spawn(bin, ["--version"], { env: { PATH: process.env.PATH, HOME: P("home") } }); let o = ""; c.stdout.on("data", (d) => (o += d)); c.on("close", () => r(o.trim())) })
    const results = []
    results.push(await run(bin, "ordinary (CLAUDE_CONFIG_DIR unset)"))
    results.push(await run(bin, "ordinary, CLAUDE_CONFIG_DIR=$HOME/.claude explicitly", { env: { CLAUDE_CONFIG_DIR: P("home/.claude") } }))
    results.push(await run(bin, "ordinary, private CLAUDE_CONFIG_DIR", { env: { CLAUDE_CONFIG_DIR: P("private-claude") } }))
    results.push(await run(bin, "curated: --setting-sources '' --settings gen --strict-mcp-config --plugin-dir gen", { args: curated }))
    results.push(await run(bin, "curated + --safe-mode", { args: [...curated, "--safe-mode"] }))
    results.push(await run(bin, "curated + --disable-slash-commands", { args: [...curated, "--disable-slash-commands"] }))
    results.push(await run(bin, "curated + --append-system-prompt (no CLAUDE.md control)", { args: [...curated, "--append-system-prompt", "PROFILE_APPEND"] }))
    // hprof's merge rule: the profile prompt and a forwarded append travel as one combined argument.
    results.push(await run(bin, "curated + profile append merged with a forwarded append", { args: [...curated, "--append-system-prompt", "PROFILE_APPEND\n\nFORWARDED_APPEND"] }))
    // A forwarded --system-prompt replaces the default prompt; the profile append must survive it.
    results.push(await run(bin, "curated + profile append + forwarded --system-prompt", { args: [...curated, "--append-system-prompt", "PROFILE_APPEND", "--system-prompt", "FORWARDED_REPLACE"] }))
    report.versions[version] = results
  }
  process.stdout.write(J(report) + "\n")
} finally {
  server.close()
  if (!process.env.HPROF_KEEP) rmSync(root, { recursive: true, force: true }); else console.error("kept", root)
}
