import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { recordsSubject } from "./records-access.mjs";
const { privateKey, publicKey } = await generateKeyPair("RS256");
const issuer = "https://issuer.example.test/realms/course";
const claims = {
  iss: issuer,
  sub: "player1",
  azp: "poker-b",
  aud: "records-api",
  scope: "openid records.read",
  exp: Math.floor(Date.now() / 1000) + 60,
};
async function issue(overrides) {
  return new SignJWT({ ...claims, ...overrides })
    .setProtectedHeader({ alg: "RS256" })
    .sign(privateKey);
}
test("B token scoped for the records API identifies its owner", async () => {
  assert.equal(
    await recordsSubject(await issue({}), publicKey, issuer),
    "player1",
  );
});
for (const [label, overrides] of Object.entries({
  "another audience": { aud: "different-api" },
  "another issuer": { iss: "https://other.example.test" },
  "missing read permission": { scope: "openid" },
  "another client": { azp: "poker-a" },
  "expired token": { exp: 1 },
}))
  test(label + " is refused", async () =>
    assert.rejects(recordsSubject(await issue(overrides), publicKey, issuer)),
  );
