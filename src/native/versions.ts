/**
 * Ordinary launches report whether the installed version is outside the
 * tested set. Adapters can require qualification for specific features. Version-dependent behaviour picks the newest qualified
 * behaviour for unknown and newer versions (`atLeast`).
 */

/** tested: in the tested set; untested: read but not tested; unknown: `--version` could not be read. */
export type VersionStatus = "tested" | "untested" | "unknown"

export const versionStatus = (version: string | null, tested: ReadonlyArray<string>): VersionStatus =>
  version === null ? "unknown" : tested.includes(version) ? "tested" : "untested"

const parts = (version: string): ReadonlyArray<number> => version.split(".").map((p) => Number.parseInt(p, 10) || 0)

/** True when `version` is `minimum` or newer (numeric x.y.z comparison). */
export const atLeast = (version: string, minimum: string): boolean => {
  const a = parts(version)
  const b = parts(minimum)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return true
}

/**
 * One line for the plan's limitations and the launch's stderr, or null for a tested version.
 * `name` is the harness's product name, e.g. "Claude Code".
 */
export const untestedVersionNote = (
  name: string, version: string | null, tested: ReadonlyArray<string>,
  policy = "hprof launches it anyway and its curation is unverified on this version."
): string | null => {
  const status = versionStatus(version, tested)
  if (status === "tested") return null
  const which = status === "unknown" ? `${name} version could not be read (<executable> --version)` : `${name} ${version} is not a tested version`
  return `${which} (tested: ${tested.join(", ")}); ${policy}`
}
