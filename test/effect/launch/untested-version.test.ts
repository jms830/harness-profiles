// Harness versions are reported, never gated: an untested or unreadable version composes a
// launch (not a refusal) that carries one stderr notice, and the plan states it as a limitation.
import { BunServices } from "@effect/platform-bun"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import * as fs from "node:fs"
import * as path from "node:path"
import type { Plan } from "../../../src/domain/plan.ts"
import { planContribution } from "../../../src/launch/contributor.ts"
import { composeCodex, composeOmp, EdgeEnvironment, NativeVersion } from "../../../src/native/compose.ts"
import { atLeast } from "../../../src/native/versions.ts"
import { fixture } from "../domain/fixture.ts"

const codexAt = (version: string | null) => {
  const f = fixture()
  const home = path.join(f.root, "codex-home")
  fs.mkdirSync(home)
  fs.writeFileSync(path.join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-FAKE" }))
  return Effect.runPromise(
    composeCodex({ privateRoot: path.join(f.root, "state/native"), target: { executable: "/bin/codex", prefixArgs: [] }, skills: [], preferences: {}, mcp: [] }).pipe(
      Effect.provideService(EdgeEnvironment, { CODEX_HOME: home, HOME: f.root }),
      Effect.provideService(NativeVersion, { read: () => Effect.succeed(version) }),
      Effect.provide(BunServices.layer)
    )
  )
}

describe("untested harness versions", () => {
  test("Codex: past, future and unreadable versions launch with one notice; a tested version has none", async () => {
    for (const version of ["0.100.0", "0.172.0", "1.0.0", null]) {
      const c = await codexAt(version)
      expect("refused" in c.launch).toBe(false)
      if ("refused" in c.launch) continue
      expect(c.launch.notices).toHaveLength(1)
      expect(c.launch.notices![0]).toMatch(/^hprof: Codex .*\(tested: 0\.171\.0\); hprof launches it anyway/)
      expect(c.limitations).toContain(c.launch.notices![0]!.slice("hprof: ".length))
      const plan = { agent: "codex", environment: { rootVariable: "CODEX_HOME" }, launch: c.launch } as unknown as Plan
      expect(planContribution(plan, "/gen")).toMatchObject({ readiness: { ok: true }, notices: c.launch.notices })
    }
    const tested = await codexAt("0.171.0")
    expect("refused" in tested.launch || tested.launch.notices).toBeUndefined()
  })

  test("OMP: prompt refusal is visible in the native context", async () => {
    for (const [version, prompt, code, readiness] of [
      ["19.6.1-rc.1", "fixture", "OMP_PROMPT_UNQUALIFIED", "blocked:omp-prompt-unqualified"],
      ["19.6.1", "🍎".repeat(25_001), "OMP_PROMPT_TOO_LARGE", "blocked:omp-prompt-too-large"]
    ] as const) {
      const c = await Effect.runPromise(
        composeOmp({ viewRoot: "/profile/generations", target: { executable: "/bin/omp", prefixArgs: [] }, grants: [], mcp: [], prompt }).pipe(
          Effect.provideService(NativeVersion, { read: () => Effect.succeed(version) })
        )
      )
      expect(c.launch).toMatchObject({ refused: { code } })
      expect(c.nativeContext.readiness).toBe(readiness)
      expect(c.nativeContext.limitations.join(" ")).not.toContain("hprof launches it anyway")
    }
  })

  test("OMP: a too-long Windows base command is blocked during planning", async () => {
    const c = await Effect.runPromise(
      composeOmp({
        target: { executable: "C:\\Program Files\\OMP\\omp.exe", prefixArgs: [] },
        viewRoot: "C:\\Profile Store\\generations", platform: "win32", grants: [], mcp: [], prompt: "x".repeat(40_000)
      }).pipe(Effect.provideService(NativeVersion, { read: () => Effect.succeed("19.6.1") }))
    )
    expect(c.launch).toMatchObject({ refused: { code: "LAUNCH_ARGUMENT_TOO_LARGE" } })
    expect(c.nativeContext.readiness).toBe("blocked:launch-argument-too-large")
  })

  test("OMP: an untested version composes the launch instead of refusing", async () => {
    const c = await Effect.runPromise(
      composeOmp({ viewRoot: "/profile/generations", target: { executable: "/bin/omp", prefixArgs: [] }, grants: [], mcp: [] }).pipe(
        Effect.provideService(NativeVersion, { read: () => Effect.succeed("20.0.0") })
      )
    )
    expect("refused" in c.launch).toBe(false)
    expect("refused" in c.launch ? [] : c.launch.notices).toEqual([
      "hprof: OMP 20.0.0 is not a tested version (tested: 19.4.1, 19.4.8, 19.4.9); hprof launches it anyway and its curation is unverified on this version."
    ])
  })

  test("version order is numeric", () => {
    expect(atLeast("2.1.340", "2.1.333")).toBe(true)
    expect(atLeast("2.1.74", "2.1.333")).toBe(false)
    expect(atLeast("3.0.0", "2.1.333")).toBe(true)
    expect(atLeast("2.1.333", "2.1.333")).toBe(true)
  })
})
