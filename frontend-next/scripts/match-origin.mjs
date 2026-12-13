// Build-only default of the FS-12 dedicated match origin (MP_MATCH_ORIGIN).
//
// This is the only redirect URI / Web Origin registered in
// backend/keycloak/mental-poker-demo-realm.json. vite.config.ts passes it to
// resolveMatchOrigin (src/config/deployment.ts) for an Anvil build without
// MP_MATCH_ORIGIN, so existing external runners keep working. It lives outside
// src/ on purpose: the application bundle only ever receives the validated
// value through `__MP_MATCH_ORIGIN__`, and application sources contain no
// URL literals (test/policy.test.ts).
export const LOCAL_MATCH_ORIGIN = "http://localhost:5173";
