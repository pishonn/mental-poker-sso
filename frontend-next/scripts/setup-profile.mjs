// FS-29: which circuit manifest a build may pin.
//
//   local (default)  only the DEV ONLY setup of circuits/build (Anvil demo).
//   submission       never DEV ONLY; the manifest bytes must hash to the
//                    approved digest given out of band
//                    (MP_APPROVED_MANIFEST_SHA256, 64 lower-case hex) — e.g.
//                    the record of a real multi-party ceremony approved by a
//                    person. A missing or different digest fails.
//   solo-demo        only the explicitly labeled single-contributor Sepolia demo.
//
// Pure function so test/setupProfile.test.ts can check every branch; the
// script (sync-artifacts.mjs) exits non-zero on any returned problem before it
// copies a single artifact or rewrites the pin.

/**
 * @param {{ profile?: string, manifestSetup: unknown, manifestSha256: string, approvedSha256?: string }} input
 * @returns {string | null} a problem, or null when the manifest may be pinned
 */
export function setupProfileProblem({ profile = "local", manifestSetup, manifestSha256, approvedSha256 }) {
  if (profile === "local") {
    if (manifestSetup !== "DEV ONLY") return "expected a DEV ONLY local setup, got " + JSON.stringify(manifestSetup);
    if (approvedSha256 !== undefined) return "MP_APPROVED_MANIFEST_SHA256 requires MP_SETUP_PROFILE=submission or solo-demo";
    return null;
  }
  if (profile === "submission" || profile === "solo-demo") {
    if (typeof manifestSetup !== "string" || !/^[A-Za-z0-9 ._-]{1,64}$/.test(manifestSetup)) return "malformed setup label";
    if (manifestSetup === "DEV ONLY") return "a DEV ONLY setup cannot be pinned into a submission build";
    if ((profile === "solo-demo") !== (manifestSetup === "SOLO SEPOLIA DEMO")) return "solo-demo requires a SOLO SEPOLIA DEMO manifest and its own build profile";
    if (typeof approvedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(approvedSha256)) {
      return "MP_APPROVED_MANIFEST_SHA256 (64 lower-case hex) is required for a Sepolia build";
    }
    if (approvedSha256 !== manifestSha256) return "manifest digest differs from MP_APPROVED_MANIFEST_SHA256";
    return null;
  }
  return "unknown MP_SETUP_PROFILE " + JSON.stringify(profile);
}
