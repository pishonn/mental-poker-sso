/**
 * Build-time deployment (vite.config.ts `define`): the JSON text of
 * dist/deployment.json, or null for a build without MP_DEPLOYMENT_FILE.
 * Only main.ts reads it, and it re-validates it with parseDeployment.
 */
declare const __MP_DEPLOYMENT__: string | null;

/**
 * FS-12: the dedicated match origin pinned at build time (MP_MATCH_ORIGIN,
 * validated by resolveMatchOrigin; scripts/match-origin.mjs LOCAL_MATCH_ORIGIN
 * for an Anvil build without it), or null for a build without a deployment. Only main.ts reads it.
 */
declare const __MP_MATCH_ORIGIN__: string | null;
