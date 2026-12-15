// The installed Claude Code for real-native tests: HPROF_CLAUDE_BIN, else the native installer's
// ~/.local/bin/claude, else `claude` on PATH. Never a list of pinned versions. Its version only
// decides whether the profile-only skill-catalog cases apply (>= 2.1.333, PROFILE_SKILL_CONTEXT_SINCE);
// tests skip with a reason when no Claude is installed.
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const nativeLauncher = path.join(os.homedir(), ".local/bin/claude")
const resolved = process.env.HPROF_CLAUDE_BIN ?? (fs.existsSync(nativeLauncher) ? nativeLauncher : Bun.which("claude") ?? undefined)
/** Real path of the installed Claude Code binary, if any. */
export const INSTALLED_CLAUDE: string | undefined = resolved && fs.existsSync(resolved) ? fs.realpathSync(resolved) : undefined

const version = (() => {
  if (!INSTALLED_CLAUDE) return undefined
  const out = Bun.spawnSync([INSTALLED_CLAUDE, "--version"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, DISABLE_AUTOUPDATER: "1" } }).stdout.toString()
  return /(\d+)\.(\d+)\.(\d+)/.exec(out)?.slice(1).map(Number)
})()
const atLeast = (v: ReadonlyArray<number>, min: ReadonlyArray<number>) => (v[0]! - min[0]! || v[1]! - min[1]! || v[2]! - min[2]!) >= 0

/** Installed Claude, as a list so per-binary tests run once (or are skipped when none is installed). */
export const CLAUDE: ReadonlyArray<string> = INSTALLED_CLAUDE ? [INSTALLED_CLAUDE] : []
/** The installed Claude when it has the profile-only model-context controls. */
export const PROFILE_ONLY_CLAUDE: ReadonlyArray<string> = INSTALLED_CLAUDE && version && atLeast(version, [2, 1, 333]) ? [INSTALLED_CLAUDE] : []
