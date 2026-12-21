// Claude, Codex and OMP inventories through the one forwarded-argument validator.
import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import type { AgentId } from "../../../src/domain/manifest.ts"
import { checkForwarded } from "../../../src/launch/native-args/check.ts"
import { claudeInventory } from "../../../src/launch/native-args/claude.ts"
import { codexInventory } from "../../../src/launch/native-args/codex.ts"
import { ompInventory } from "../../../src/launch/native-args/omp.ts"
import type { NativeArgInventory, OptionSpec } from "../../../src/launch/native-args/types.ts"

const SECRET = "SECRET-VALUE-7f3a"

const ok = (agent: AgentId, args: ReadonlyArray<string>) => {
  const r = checkForwarded(agent, args)
  if (Result.isFailure(r)) throw new Error(`${agent} ${JSON.stringify(args)}: ${r.failure.code} ${r.failure.message}`)
  return r.success
}
const fail = (agent: AgentId, args: ReadonlyArray<string>) => {
  const r = checkForwarded(agent, args)
  if (Result.isSuccess(r)) throw new Error(`${agent} ${JSON.stringify(args)}: expected a refusal`)
  return r.failure
}
const code = (agent: AgentId, args: ReadonlyArray<string>) => {
  const r = checkForwarded(agent, args)
  return Result.isFailure(r) ? r.failure.code : "ok"
}

/** One occurrence of `name` with a sample value (`sample` for value-checked options). */
const occurrence = (spec: OptionSpec, name: string, value: string): Array<string> => spec.arity === "none" ? [name] : [name, value]

const byClass = (inventory: NativeArgInventory, cls: OptionSpec["class"]) => inventory.options.filter((o) => o.class === cls)

/** Every name of every option of a class is accepted / merged / refused, and messages never echo the value. */
const classContract = (inventory: NativeArgInventory, samples: Record<string, string> = {}) => {
  const { agent } = inventory
  test("every pass option is accepted under each of its names", () => {
    for (const spec of byClass(inventory, "pass")) {
      for (const name of spec.names) expect(ok(agent, occurrence(spec, name, samples[spec.names[0]!] ?? "sample")).merges).toEqual([])
    }
  })
  test("every merge option is reported with its rule", () => {
    for (const spec of byClass(inventory, "merge")) {
      for (const name of spec.names) {
        const merges = ok(agent, occurrence(spec, name, samples[spec.names[0]!] ?? "/tmp/sample"))
          .merges.map((m) => [m.option, m.rule ?? null])
        expect(merges).toEqual([[spec.names[0]!, spec.rule ?? null]])
      }
    }
  })
  test("every refuse option fails under each of its names without echoing the value", () => {
    for (const spec of byClass(inventory, "refuse")) {
      for (const name of spec.names) {
        const failure = fail(agent, occurrence(spec, name, SECRET))
        expect(failure.code).toBe("LAUNCH_FLAG_REFUSED")
        expect(failure.message).not.toContain(SECRET)
        expect(failure.message).toContain(name)
      }
    }
  })
  test("subcommands are classified as the first positional", () => {
    for (const sub of inventory.subcommands) {
      for (const name of sub.names) {
        if (sub.class === "refuse") expect(code(agent, [name])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
        else expect(ok(agent, [name]).subcommand).toBe(name)
      }
    }
  })
}

describe("Claude forwarded arguments", () => {
  classContract(claudeInventory)

  test("user decisions: resume family passes, plugin-url refuses, plugin-dir and append prompts merge", () => {
    for (const args of [["-r"], ["-r", "abc"], ["--resume", "abc", "--fork-session"], ["-c"], ["--continue", "--fork-session"], ["--from-pr"], ["--from-pr", "123"]]) {
      expect(ok("claude", args).merges).toEqual([])
    }
    expect(code("claude", ["--plugin-url", "https://x/p.zip"])).toBe("LAUNCH_FLAG_REFUSED")
    expect(fail("claude", ["--plugin-url", SECRET]).message).toContain("--plugin-dir")
    expect(ok("claude", ["--plugin-dir", "/a", "--plugin-dir", "/b"]).merges.map((m) => [m.option, m.rule ?? null])).toEqual([["--plugin-dir", null], ["--plugin-dir", null]])
    expect(ok("claude", ["--append-system-prompt", "x", "--append-system-prompt-file", "/f"]).merges.map((m) => m.rule))
      .toEqual(["claude-append-system-prompt", "claude-append-system-prompt"])
  })

  test("boundary refusals", () => {
    for (const name of ["--settings", "--setting-sources", "--mcp-config", "--bare", "--safe-mode", "--teleport", "--cloud", "--environment", "--desktop", "--bg", "--background", "--exec", "--tmux"]) {
      expect(claudeInventory.options.find((o) => o.names.includes(name))?.class).toBe("refuse")
    }
    expect(code("claude", ["--tmux=classic"])).toBe("LAUNCH_FLAG_REFUSED")
    expect(code("claude", ["--settings=/x.json"])).toBe("LAUNCH_FLAG_REFUSED")
    expect(code("claude", ["--mcp-config", "a.json", "b.json"])).toBe("LAUNCH_FLAG_REFUSED")
  })

  test("every subcommand name and alias from help, plus hidden daemon, is refused", () => {
    for (const sub of [
      "accept-program", "agents", "attach", "auth", "auto-mode", "doctor", "gateway", "import", "install", "logs", "mcp", "plugin", "plugins",
      "purge", "respawn", "rm", "setup-token", "stop", "kill", "ultrareview", "update", "upgrade", "daemon"
    ]) expect(code("claude", [sub])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
  })

  test("commander parser hazards", () => {
    // Variadic values end at the next option; the option after them is still checked.
    expect(ok("claude", ["--add-dir", "a", "b", "--model", "opus"]).subcommand).toBeNull()
    expect(code("claude", ["--add-dir", "a", "b", "--settings", "s.json"])).toBe("LAUNCH_FLAG_REFUSED")
    // A bool short leaves the next word as the first operand: a subcommand.
    expect(code("claude", ["-p", "doctor"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    expect(code("claude", ["--model", "opus", "doctor"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    // Commander still dispatches the first operand after `--`.
    expect(code("claude", ["--", "auth", "logout"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    // An optional value takes the next word: `-r doctor` is a search term, `-r "fix it"` a resume value.
    expect(ok("claude", ["-r", "doctor"]).subcommand).toBeNull()
    expect(ok("claude", ["-r", "fix the bug"]).subcommand).toBeNull()
    expect(ok("claude", ["-r", "--model", "opus", "fix the bug"]).subcommand).toBeNull()
    // Attached values and short bundles.
    expect(ok("claude", ["--model=opus", "--debug=hooks,mcp", "--output-format=stream-json", "-p", "hi"]).merges).toEqual([])
    expect(code("claude", ["--verbose=yes"])).toBe("LAUNCH_ARGS_INVALID")
    expect(ok("claude", ["-pc"]).merges).toEqual([])
    expect(ok("claude", ["-pr", "abc"]).merges).toEqual([])
    expect(ok("claude", ["-nfoo", "-dhooks"]).merges).toEqual([])
    expect(code("claude", ["--model", "--settings"])).toBe("LAUNCH_ARGS_INVALID")
  })

  test("options an upgrade adds are forwarded unchecked; what follows them is still checked", () => {
    expect(ok("claude", ["--new-flag", "--model", "opus", "-px"]).unlisted).toEqual(["--new-flag", "-x"])
    expect(ok("claude", ["--new-opt=v", "--new-opt", "value"]).unlisted).toEqual(["--new-opt", "--new-opt"])
    // No known arity: the next word is still the first operand, so a refused subcommand can't hide behind it.
    expect(code("claude", ["--new-flag", "doctor"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    expect(code("claude", ["--new-flag", "--settings", "s.json"])).toBe("LAUNCH_FLAG_REFUSED")
    // An unknown short is a boolean in its bundle: the letters after it are still checked.
    expect(code("claude", ["-Ze", "X=1"])).toBe("LAUNCH_FLAG_REFUSED")
    // Binary-only boundary flags are refused by name, not by being unknown.
    for (const args of [["--managed-settings", "{}"], ["--sdk-url", "ws://x"], ["--env", "A=1"], ["-e", "A=1"], ["--setenv"], ["--project-config-root", "/x"], ["--only-plugins", "p"], ["--channels", "s"], ["--profile", "p"], ["--remote"]]) {
      expect(fail("claude", args).message).toContain("is refused:")
    }
  })
})

describe("Codex forwarded arguments", () => {
  classContract(codexInventory, { "--config": "model=o3" })

  const merge = (args: ReadonlyArray<string>) => ok("codex", args).merges.map((m) => [m.option, m.rule ?? null])
  const DI = [["--config", "codex-developer-instructions"]]

  test("-c key rule: developer_instructions merges in every attached form and after the subcommand", () => {
    expect(merge(["-c", "developer_instructions=x"])).toEqual(DI)
    expect(merge(["-cdeveloper_instructions=x"])).toEqual(DI)
    expect(merge(["--config=developer_instructions=x"])).toEqual(DI)
    expect(merge(["-c=developer_instructions=x"])).toEqual(DI)
    expect(merge(["-c", " developer_instructions =x"])).toEqual(DI)
    expect(merge(["exec", "-c", "developer_instructions=x", "fix it"])).toEqual(DI)
    expect(ok("codex", ["exec", "-c", "developer_instructions=x"]).subcommand).toBe("exec")
  })

  test("-c key rule: ordinary keys pass", () => {
    for (const kv of ["model=o3", "model_provider=openai", "sandbox_workspace_write.network_access=true", "features.x=true", "shell_environment_policy.inherit=all", 'sandbox_permissions=["disk-full-read-access"]', "notify=[]"]) {
      expect(merge(["-c", kv])).toEqual([])
    }
    expect(merge(["--enable", "x", "--disable", "y"])).toEqual([])
  })

  test("-c key rule: boundary keys, malformed and unparseable keys are refused without echoing the value", () => {
    for (const kv of [
      "mcp_servers.x.command=y", 'projects."/p".trust_level="trusted"', "skills.include_instructions=true", "project_doc_max_bytes=99999",
      "project_doc_fallback_filenames=[]", "model_providers.x.base_url=http://evil", "openai_base_url=http://evil", "cli_auth_credentials_store=keyring",
      "profile=x", "profiles.x.model=y", "sqlite_home=/x", "log_dir=/x", "allow_symlinked_codex_home=true", "plugins.x=y", "marketplaces.x=y",
      "agents.r.config_file=/x", "developer_instructions.x=y", '"developer_instructions"=x', "'mcp_servers'.x=y", "=x", "features. x=true", 'features."a.b"=true'
    ]) {
      for (const args of [["-c", kv], [`-c${kv}`], [`--config=${kv}`], ["exec", "-c", kv]]) expect(code("codex", args)).toBe("LAUNCH_FLAG_REFUSED")
    }
    const missing = fail("codex", ["-c", SECRET])
    expect(missing.message).toContain("Invalid override")
    expect(missing.message).not.toContain(SECRET)
    const mcp = fail("codex", ["-c", `mcp_servers.x.command=${SECRET}`])
    expect(mcp.message).toContain("MCP selection")
    expect(mcp.message).not.toContain(SECRET)
    expect(fail("codex", ["-c", "projects.p.trust_level=trusted"]).message).toContain("projects")
  })

  test("user decisions: app-server, --trust, -p/--profile, --remote are refused", () => {
    expect(code("codex", ["app-server"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    for (const args of [["exec", "--trust"], ["-p", "work"], ["--profile=work"], ["--remote", "ws://h:1"], ["--remote-auth-token-env", "T"]]) {
      expect(code("codex", args)).toBe("LAUNCH_FLAG_REFUSED")
    }
    for (const sub of ["login", "logout", "mcp", "plugin", "remote-control", "exec-server", "cloud", "app", "update"]) expect(code("codex", [sub])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    for (const sub of ["exec", "e", "a", "apply", "review", "resume", "fork", "help"]) expect(ok("codex", [sub]).subcommand).toBe(sub)
  })

  test("clap parser hazards", () => {
    // A subcommand only as the first positional.
    expect(ok("codex", ["resume"]).subcommand).toBe("resume")
    expect(ok("codex", ["fix the bug", "resume"]).subcommand).toBeNull()
    expect(ok("codex", ["fix the bug", "login"]).subcommand).toBeNull()
    expect(ok("codex", ["exec", "resume", "--last"]).subcommand).toBe("exec")
    expect(ok("codex", ["-m", "o3", "exec", "update"]).subcommand).toBe("exec")
    expect(code("codex", ["-m", "o3", "login"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    // -i is variadic: it swallows following words (as clap does at root) and stops at the next option.
    expect(ok("codex", ["-i", "a.png", "b.png", "--model", "o3"]).subcommand).toBeNull()
    expect(ok("codex", ["-i", "a.png", "login"]).subcommand).toBeNull()
    expect(code("codex", ["-i", "a.png", "b.png", "-p", "x"])).toBe("LAUNCH_FLAG_REFUSED")
    // Attached values and bundles.
    expect(ok("codex", ["--model=o3", "-mo3", "-m=o3", "-so", "--sandbox=read-only"]).merges).toEqual([])
    expect(code("codex", ["--json=1"])).toBe("LAUNCH_ARGS_INVALID")
    // Options the inventory doesn't list pass unchecked; Codex rejects the ones it doesn't know.
    expect(ok("codex", ["--sandb", "x"]).unlisted).toEqual(["--sandb"])
    expect(ok("codex", ["--full-auto", "-Zs", "read-only"]).unlisted).toEqual(["--full-auto", "-Z"])
    expect(code("codex", ["--new-flag", "login"])).toBe("LAUNCH_SUBCOMMAND_REFUSED")
    expect(code("codex", ["-Zp", "x"])).toBe("LAUNCH_FLAG_REFUSED")
    expect(code("codex", ["-m", "-c"])).toBe("LAUNCH_ARGS_INVALID")
  })
})

describe("OMP forwarded arguments", () => {
  classContract(ompInventory, { "--session-id": "12345678-1234-4234-abcd-123456789abc" })

  test("the omp-context cases keep their result", () => {
    expect(code("omp", ["--mode", "rpc", "--no-session", "--offline", "-p", "hello world"])).toBe("ok")
    for (const args of [["--skills=x"], ["--no-skills"], ["--profile", "p"], ["--alias", "x"], ["--config", "f.yml"], ["-e", "ext"], ["--resume"], ["skill", "list"], ["config", "set"], ["login"], ["install", "x"]]) {
      expect(code("omp", args)).not.toBe("ok")
    }
  })

  test("unknown options, attached values and bundles stay refused", () => {
    expect(code("omp", ["--model=x"])).not.toBe("ok")
    expect(code("omp", ["-pv"])).toBe("LAUNCH_FLAG_REFUSED")
    expect(code("omp", ["--model"])).toBe("LAUNCH_ARGS_INVALID")
    expect(code("omp", ["--thinking", "high", "--print", "--no-ui", "-h", "-v", "--help", "--version"])).toBe("ok")
  })
})
