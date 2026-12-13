import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { admissionProfile } from "../src/admission-profile.mjs";
import { createAdmissionService, bindingTypes, admissionTypes } from "../src/admission.mjs";
import { createHandler } from "../src/http.mjs";
import { decodeMatchPolicy, localBandUpperBoundsWei } from "../src/match-policy.mjs";
import { createTokenVerifier } from "../src/oidc.mjs";

const { Wallet, utils } = createRequire(import.meta.url)("ethers");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: "synthetic-key" };
const issuer = "http://localhost:8080/realms/mental-poker-demo";
const audience = "mental-poker-admission";
const clientId = "mental-poker-browser";
const startTime = 1_782_000_000_000;
const options = {
  issuer,
  chainId: 31337,
  table: "0x" + "11".repeat(20),
  accountKey: Buffer.alloc(32, 7),
  issuerPrivateKey: "0x" + "41".repeat(32)
};
const alice = new Wallet("0x" + "51".repeat(32));
const bob = new Wallet("0x" + "52".repeat(32));
const body = { wallet: alice.address, chainId: "31337", epoch: "1", maxWei: "17" };
const origin = "http://localhost:5173";

function jwt(claimOverrides = {}, headerOverrides = {}, signingKey = privateKey) {
  const json = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const time = Math.floor(startTime / 1000);
  const header = json({ alg: "RS256", kid: jwk.kid, ...headerOverrides });
  const claims = json({
    sub: "synthetic-account-A",
    preferred_username: "synthetic-private-username",
    email: "private@example.invalid",
    iss: issuer,
    aud: [audience],
    azp: clientId,
    typ: "Bearer",
    iat: time - 1,
    exp: time + 900,
    ...claimOverrides
  });
  const input = header + "." + claims;
  return "Bearer " + input + "." + sign("RSA-SHA256", Buffer.from(input), signingKey).toString("base64url");
}

function fixture(stakePolicy) {
  let time = startTime;
  let loadCount = 0;
  let unavailable = false;
  const now = () => time;
  const service = createAdmissionService({ ...options, now, stakePolicy });
  const verifyBearer = createTokenVerifier({
    issuer, audience, clientId, now,
    async fetchJwks(url, request) {
      ++loadCount;
      assert.equal(url, issuer + "/protocol/openid-connect/certs");
      assert.equal(request.redirect, "error");
      if (unavailable) return new Response(null, { status: 503 });
      return Response.json({ keys: [jwk] });
    }
  });
  const handler = createHandler({ service, verifyBearer, origins: [origin] });
  return {
    service, verifyBearer, handler,
    advance: (seconds) => { time += seconds * 1000; },
    setUnavailable: () => { unavailable = true; },
    count: () => loadCount
  };
}

async function request(handler, path, bodyData, overrides = {}) {
  const raw = typeof bodyData === "string" ? bodyData : JSON.stringify(bodyData);
  const req = Readable.from(raw === undefined ? [] : [Buffer.from(raw)]);
  req.method = overrides.method ?? "POST";
  req.url = path;
  req.headers = { origin, authorization: jwt(), "content-type": "application/json", ...overrides.headers };
  const headers = {};
  const result = {};
  await handler(req, {
    setHeader(name, value) { headers[name] = value; },
    set statusCode(code) { result.status = code; },
    end(data) { result.body = data === undefined ? undefined : JSON.parse(data); }
  });
  return { ...result, headers };
}

async function signedChallenge(service, subject, wallet = alice, requested = body) {
  const challenge = service.challenge(subject, requested);
  const { domain, message } = challenge.typedData;
  const signature = await wallet._signTypedData(domain, bindingTypes, message);
  return { challengeId: challenge.challengeId, signature };
}

function persistentStore(t) {
  const directory = mkdtempSync(fileURLToPath(new URL("./.admission-db-", import.meta.url)));
  const path = join(directory, "admission.sqlite");
  const instances = new Set();
  t.after(() => {
    for (const service of instances) service.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    path,
    open(config) {
      const service = createAdmissionService({ ...options, storePath: path, ...config });
      instances.add(service);
      return service;
    },
    close(service) {
      instances.delete(service);
      service.close();
    }
  };
}

test("HTTP verifies a signed Keycloak-shaped access token and emits a Solidity EIP-712 admission", async () => {
  const { handler, service } = fixture();
  const challenge = await request(handler, "/v1/wallet/challenge", body);
  assert.equal(challenge.status, 200);
  assert.equal(challenge.headers["Cache-Control"], "no-store");
  assert.equal(challenge.headers["Access-Control-Allow-Origin"], origin);
  const { typedData, challengeId } = challenge.body;
  assert.equal(typedData.primaryType, "WalletBinding");
  assert.equal(typedData.domain.name, "MentalPokerWalletBinding");
  assert.equal(typedData.domain.chainId, "31337");
  assert.equal(typedData.message.maxWei, "17");
  const signature = await alice._signTypedData(typedData.domain, bindingTypes, typedData.message);
  const signed = await request(handler, "/v1/wallet/bind", { challengeId, signature });
  assert.equal(signed.status, 200);
  const { admission, issuerSig } = signed.body;
  assert.deepEqual(Object.keys(signed.body).sort(), ["admission", "issuerSig"]);
  assert.deepEqual(Object.keys(admission).sort(), ["accountTag", "epoch", "expiresAt", "maxWei", "nonce", "wallet"]);
  assert.equal(admission.wallet, alice.address);
  assert.equal(admission.epoch, "1");
  assert.equal(admission.maxWei, "17");
  assert.notEqual(admission.nonce, challengeId);
  const domain = { name: "MentalPokerAdmission", version: "1", chainId: 31337, verifyingContract: options.table };
  assert.equal(utils.verifyTypedData(domain, admissionTypes, admission, issuerSig), service.issuerAddress);
  const typeHash = utils.id(
    "Admission(address wallet,bytes32 accountTag,uint64 epoch,uint256 maxWei,bytes32 nonce,uint64 expiresAt)"
  );
  const structHash = utils.keccak256(utils.defaultAbiCoder.encode(
    ["bytes32", "address", "bytes32", "uint64", "uint256", "bytes32", "uint64"],
    [typeHash, admission.wallet, admission.accountTag, admission.epoch, admission.maxWei, admission.nonce, admission.expiresAt]
  ));
  const digest = utils.keccak256(utils.concat(["0x1901", utils._TypedDataEncoder.hashDomain(domain), structHash]));
  assert.equal(utils.recoverAddress(digest, issuerSig), service.issuerAddress);
  for (const secret of ["synthetic-account-A", "synthetic-private-username", "private@example.invalid", jwt(), signature]) {
    assert.ok(!JSON.stringify([challenge.body, signed.body]).includes(secret));
  }
});

test("rejects wrong wallet, another OIDC subject, expired or replayed challenge without consuming the rightful wallet's use", async () => {
  const { service, advance } = fixture();
  const valid = await signedChallenge(service, "account");
  const wrong = await signedChallenge(service, "account", bob);
  await assert.rejects(service.bind("account", wrong), { code: "invalid_signature" });
  await assert.rejects(service.bind("other-account", valid), { code: "invalid_challenge" });
  const concurrent = await Promise.allSettled([service.bind("account", valid), service.bind("account", valid)]);
  assert.equal(concurrent.filter(({ status }) => status === "fulfilled").length, 1);
  const expired = await signedChallenge(service, "account");
  advance(120);
  await assert.rejects(service.bind("account", expired), { code: "invalid_challenge" });
});

test("HTTP distinguishes authentication, challenge ownership, and wallet signature errors", async () => {
  const { handler, service } = fixture();
  const path = "/v1/wallet/bind";
  const subject = "synthetic-account-A";
  const valid = await signedChallenge(service, subject);
  const wrong = await signedChallenge(service, subject, bob);
  const missingBearer = await request(handler, path, valid, { headers: { authorization: undefined } });
  const wrongAccount = await request(handler, path, valid, { headers: { authorization: jwt({ sub: "other-account" }) } });
  const wrongSignature = await request(handler, path, wrong);
  for (const [reply, error] of [
    [missingBearer, "unauthorized"], [wrongAccount, "invalid_challenge"], [wrongSignature, "invalid_signature"]
  ]) {
    assert.equal(reply.status, 401);
    assert.deepEqual(reply.body, { error });
    assert.equal(reply.headers["Cache-Control"], "no-store");
  }
  assert.equal((await request(handler, path, valid)).status, 200);
  const replay = await request(handler, path, valid);
  assert.equal(replay.status, 401);
  assert.deepEqual(replay.body, { error: "invalid_challenge" });
});

test("account pseudonyms are stable per deployment, scoped to the issuer, chain and table, and independent of the wallet", async () => {
  const { service } = fixture();
  const first = (await service.bind("account", await signedChallenge(service, "account"))).admission;
  const otherWallet = await signedChallenge(service, "account", bob, { ...body, wallet: bob.address });
  const second = (await service.bind("account", otherWallet)).admission;
  assert.equal(first.accountTag, second.accountTag);
  const otherAccount = (await service.bind("other", await signedChallenge(service, "other"))).admission;
  assert.notEqual(first.accountTag, otherAccount.accountTag);
  for (const change of [
    { table: "0x" + "22".repeat(20) }, { issuer: issuer + "-other" }, { chainId: 421614 }
  ]) {
    const other = createAdmissionService({ ...options, ...change });
    const requested = { ...body, chainId: String(change.chainId ?? options.chainId) };
    const admission = (await other.bind("account", await signedChallenge(other, "account", alice, requested))).admission;
    assert.notEqual(first.accountTag, admission.accountTag);
  }
});

test("a durable challenge survives restart and exactly one independent issuer consumes it", async (t) => {
  const store = persistentStore(t);
  const clock = { now: () => startTime };
  assert.throws(() => store.open(clock));
  const original = store.open({ ...clock, initializeStore: true });
  const subject = "synthetic-account-A";
  const challenge = await signedChallenge(original, subject);
  store.close(original);

  const left = store.open(clock);
  const right = store.open(clock);
  await assert.rejects(right.bind("wrong-account", challenge), { code: "invalid_challenge" });
  const concurrent = await Promise.allSettled([left.bind(subject, challenge), right.bind(subject, challenge)]);
  const accepted = concurrent.filter((attempt) => attempt.status === "fulfilled");
  const rejected = concurrent.filter((attempt) => attempt.status === "rejected");
  assert.equal(accepted.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "invalid_challenge");

  const { admission } = accepted[0].value;
  const expected = createHmac("sha256", options.accountKey)
    .update(JSON.stringify([issuer, options.chainId, options.table, subject])).digest("hex");
  assert.equal(admission.accountTag, "0x" + expected);
  store.close(left);
  store.close(right);
  await assert.rejects(store.open(clock).bind(subject, challenge), { code: "invalid_challenge" });
});

test("a pinned deployment rejects tag-key, realm, signer, and table changes across restarts", async (t) => {
  const store = persistentStore(t);
  const clock = { now: () => startTime };
  const first = store.open({ ...clock, initializeStore: true });
  const subject = "account";
  const admission = (await first.bind(subject, await signedChallenge(first, subject))).admission;
  store.close(first);
  for (const change of [
    { accountKey: Buffer.alloc(32, 8) }, { issuer: issuer + "-other" },
    { issuerPrivateKey: "0x" + "42".repeat(32) }, { table: "0x" + "22".repeat(20) }, { chainId: 421614 }
  ]) {
    assert.throws(() => store.open({ ...clock, ...change }), /Admission store deployment mismatch/);
    assert.throws(() => store.open({ ...clock, ...change, initializeStore: true }), /Admission store deployment mismatch/);
  }
  const reopened = store.open(clock);
  const otherWallet = await signedChallenge(reopened, subject, bob, { ...body, wallet: bob.address });
  const next = (await reopened.bind(subject, otherWallet)).admission;
  assert.notEqual(next.wallet, admission.wallet);
  assert.equal(next.accountTag, admission.accountTag);
});

test("issuer connections share the account and global challenge limits and reclaim expired slots", async (t) => {
  const store = persistentStore(t);
  let time = startTime;
  const now = () => time;
  const left = store.open({ now, initializeStore: true });
  const right = store.open({ now });
  const instances = [left, right];
  const first = await signedChallenge(left, "account");
  for (let i = 0; i < 7; ++i) instances[i % 2].challenge("account", body);
  assert.throws(() => right.challenge("account", body), { status: 429, code: "too_many_challenges" });
  await right.bind("account", first);
  right.challenge("account", body);

  for (let i = 8; i < 1024; ++i) instances[i % 2].challenge("other-" + i, body);
  assert.throws(() => left.challenge("unrelated", body), { status: 429, code: "too_many_challenges" });
  assert.throws(() => right.challenge("unrelated", body), { status: 429, code: "too_many_challenges" });
  time += 119_000;
  assert.throws(() => left.challenge("unrelated", body), { status: 429, code: "too_many_challenges" });
  time += 1000;
  assert.equal(right.challenge("account", body).expiresAt, String(Math.floor(time / 1000) + 120));
});

test("database contention returns a sanitized 503 without consuming the wallet challenge", async (t) => {
  const store = persistentStore(t);
  const service = store.open({ initializeStore: true, now: () => startTime });
  const { verifyBearer } = fixture();
  const handler = createHandler({ service, verifyBearer, origins: [origin] });
  const challengePath = "/v1/wallet/challenge";
  const bindPath = "/v1/wallet/bind";
  const pending = await signedChallenge(service, "synthetic-account-A");
  const writer = new DatabaseSync(store.path);
  try {
    writer.exec("BEGIN IMMEDIATE");
    for (const [path, payload] of [[challengePath, body], [bindPath, pending]]) {
      const unavailable = await request(handler, path, payload);
      assert.equal(unavailable.status, 503);
      assert.deepEqual(unavailable.body, { error: "temporarily_unavailable" });
      assert.equal(unavailable.headers["Cache-Control"], "no-store");
    }
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
  }
  assert.equal((await request(handler, challengePath, body)).status, 200);
  const accepted = await request(handler, bindPath, pending);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.admission.wallet, alice.address);
  const replay = await request(handler, bindPath, pending);
  assert.equal(replay.status, 401);
  assert.deepEqual(replay.body, { error: "invalid_challenge" });
});

test("rejects wrong audience, token class, client, issuer, time, algorithm and signature", async () => {
  const { verifyBearer, count } = fixture();
  const time = Math.floor(startTime / 1000);
  for (const claims of [
    { iss: issuer + "/wrong" }, { azp: "wrong" }, { typ: "ID" }, { aud: [] }, { sub: "" }, { sub: undefined },
    { exp: time }, { nbf: time + 1 }, { iat: time + 1 }
  ]) await assert.rejects(verifyBearer(jwt(claims)), { name: "Error" });
  await assert.rejects(verifyBearer(jwt({}, { alg: "none" })));
  await assert.rejects(verifyBearer(jwt({}, { crit: ["unknown"] })));
  assert.equal(count(), 0);
  const [h, p, signature] = jwt().split(".");
  const signatureBytes = Buffer.from(signature, "base64url");
  signatureBytes[0] ^= 1;
  await assert.rejects(verifyBearer(h + "." + p + "." + signatureBytes.toString("base64url")));
  assert.equal(await verifyBearer(jwt()), "synthetic-account-A");
  assert.equal(count(), 1);
});

test("the demo browser client requests the Keycloak subject scope without profile or email scopes", async () => {
  const realm = JSON.parse(await readFile(new URL("../keycloak/mental-poker-demo-realm.json", import.meta.url), "utf8"));
  assert.equal(issuer, "http://localhost:8080/realms/" + realm.realm);
  const client = realm.clients.find((entry) => entry.clientId === clientId);
  assert.equal(client.publicClient, true);
  assert.equal(client.standardFlowEnabled, true);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.attributes["pkce.code.challenge.method"], "S256");
  assert.deepEqual(client.defaultClientScopes, ["basic"]);
  assert.deepEqual(client.optionalClientScopes, []);
  assert.deepEqual(client.redirectUris, [origin + "/"]);
  assert.deepEqual(client.webOrigins, [origin]);
  assert.deepEqual(
    client.protocolMappers.filter((mapper) => mapper.protocolMapper === "oidc-audience-mapper").map((mapper) => mapper.config),
    [{ "included.custom.audience": audience, "access.token.claim": "true", "id.token.claim": "false" }]
  );
});

test("the submission realm has no demo identities and requires HTTPS, PKCE, and exact origins", async () => {
  const realm = JSON.parse(await readFile(
    new URL("../keycloak/mental-poker-submission-realm.template.json", import.meta.url), "utf8"
  ));
  assert.equal(realm.realm, "mental-poker-submission");
  assert.equal(realm.sslRequired, "all");
  assert.equal(realm.bruteForceProtected, true);
  assert.equal(realm.failureFactor, 5);
  assert.equal(realm.registrationAllowed, false);
  assert.equal(realm.users, undefined);
  const client = realm.clients.find((entry) => entry.clientId === clientId);
  assert.equal(client.publicClient, true);
  assert.equal(client.secret, undefined);
  assert.equal(client.directAccessGrantsEnabled, false);
  assert.equal(client.implicitFlowEnabled, false);
  assert.equal(client.standardFlowEnabled, true);
  assert.equal(client.attributes["pkce.code.challenge.method"], "S256");
  assert.deepEqual(client.redirectUris, ["https://match.example.invalid/"]);
  assert.deepEqual(client.webOrigins, ["https://match.example.invalid"]);
  assert.deepEqual(client.defaultClientScopes, ["basic"]);
  assert.deepEqual(client.optionalClientScopes, []);
  assert.deepEqual(client.protocolMappers.map(({ config }) => config),
    [{ "included.custom.audience": audience, "access.token.claim": "true", "id.token.claim": "false" }]);
});

test("submission issuer profile rejects demo, insecure, wildcard and placeholder configuration", () => {
  const config = {
    MP_CHAIN_ID: "421614", MP_OIDC_ISSUER: "https://auth.example.test/realms/mental-poker-submission",
    MP_ORIGINS: "https://match.example.test", MP_ADMISSION_DB: "/private/issuer/admission.sqlite"
  };
  assert.deepEqual(admissionProfile(config), {
    chainId: 421614, issuer: config.MP_OIDC_ISSUER, origins: [config.MP_ORIGINS], storePath: config.MP_ADMISSION_DB
  });
  for (const change of [
    { MP_OIDC_ISSUER: issuer }, { MP_OIDC_ISSUER: config.MP_OIDC_ISSUER.replace("submission", "demo") },
    { MP_OIDC_ISSUER: config.MP_OIDC_ISSUER.replace("https:", "http:") },
    { MP_ORIGINS: undefined }, { MP_ORIGINS: "*" }, { MP_ORIGINS: config.MP_ORIGINS + "/ipfs/cid" },
    { MP_ORIGINS: "https://match.example.invalid" }, { MP_ORIGINS: "https://localhost:5173" },
    { MP_ADMISSION_DB: undefined }, { MP_ADMISSION_DB: ":memory:" }
  ]) assert.throws(() => admissionProfile({ ...config, ...change }));
});

test("submission issuer and CORS origins require concrete DNS hostnames", () => {
  const config = {
    MP_CHAIN_ID: "421614", MP_OIDC_ISSUER: "https://auth-1.example.test/realms/mental-poker-submission",
    MP_ORIGINS: "https://match-1.example.test:8443,https://xn--bcher-kva.example.test",
    MP_ADMISSION_DB: "/private/issuer/admission.sqlite"
  };
  assert.deepEqual(admissionProfile(config).origins, config.MP_ORIGINS.split(","));
  for (const host of ["*.example.test", "a..example.test", "-a.example.test", "a_.example.test", "a".repeat(64) + ".example.test"]) {
    assert.throws(() => admissionProfile({
      ...config, MP_OIDC_ISSUER: `https://${host}/realms/mental-poker-submission`
    }), /Submission admission requires an HTTPS host/);
    assert.throws(() => admissionProfile({ ...config, MP_ORIGINS: `https://${host}` }),
      /Submission admission requires an HTTPS host/);
  }
});

test("demo admission requires the demo realm and loopback browser and issuer URLs", () => {
  const config = { MP_CHAIN_ID: "31337", MP_OIDC_ISSUER: issuer };
  assert.deepEqual(admissionProfile(config), {
    chainId: 31337, issuer, origins: [origin], storePath: undefined
  });
  const localOrigins = "http://localhost:5173, https://127.0.0.1:5173, http://[::1]:5173";
  assert.deepEqual(admissionProfile({ ...config, MP_ORIGINS: localOrigins }).origins, localOrigins.split(", "));
  for (const change of [
    { MP_OIDC_ISSUER: issuer.replace("localhost:8080", "auth.example.test").replace("http:", "https:") },
    { MP_OIDC_ISSUER: issuer.replace("mental-poker-demo", "mental-poker-submission") },
    { MP_ORIGINS: "https://match.example.test" }, { MP_ORIGINS: origin + "/ipfs/cid" },
    { MP_CHAIN_ID: "1" }
  ]) assert.throws(() => admissionProfile({ ...config, ...change }));
});

test("JWKS rotation attempts are bounded and a failed refresh cannot extend expired keys", async () => {
  const { verifyBearer, count, advance, setUnavailable } = fixture();
  await Promise.all(Array.from({ length: 8 }, () => verifyBearer(jwt())));
  assert.equal(count(), 1);
  for (let i = 0; i < 4; i++) await assert.rejects(verifyBearer(jwt({}, { kid: "wrong-" + i })));
  assert.equal(count(), 1);
  setUnavailable();
  advance(301);
  await assert.rejects(verifyBearer(jwt()));
  await assert.rejects(verifyBearer(jwt()));
  assert.equal(count(), 2);
});

test("a failed concurrent JWKS refresh still verifies tokens with a fresh cached key", async () => {
  const { verifyBearer, count, advance, setUnavailable } = fixture();
  assert.equal(await verifyBearer(jwt()), "synthetic-account-A");
  advance(5);
  setUnavailable();
  const refresh = assert.rejects(verifyBearer(jwt({}, { kid: "unknown-synthetic-key" })));
  assert.equal(await verifyBearer(jwt()), "synthetic-account-A");
  await refresh;
  assert.equal(count(), 2);

  advance(295);
  await assert.rejects(verifyBearer(jwt()));
  assert.equal(count(), 3);
});

test("a stalled refresh for an unknown key does not delay a valid admission challenge", async (t) => {
  let time = startTime;
  let loads = 0;
  const refreshResponse = Promise.withResolvers();
  const verifyBearer = createTokenVerifier({
    issuer, audience, clientId, now: () => time,
    async fetchJwks() {
      return ++loads === 1 ? Response.json({ keys: [jwk] }) : refreshResponse.promise;
    }
  });
  const service = createAdmissionService({ ...options, now: () => time });
  t.after(() => service.close());
  const handler = createHandler({ service, verifyBearer, origins: [origin] });
  const path = "/v1/wallet/challenge";
  assert.equal((await request(handler, path, body)).status, 200);

  time += 5_000;
  const unknownKey = assert.rejects(verifyBearer(jwt({}, { kid: "unknown-synthetic-key" })));
  try {
    assert.equal(loads, 2);
    const reply = request(handler, path, body);
    assert.equal(await Promise.race([reply.then(({ status }) => status), setImmediate("pending")]), 200);
    assert.equal(loads, 2);
  } finally {
    refreshResponse.resolve(new Response(null, { status: 503 }));
    await unknownKey;
  }
});

test("an oversized streamed JWKS is canceled and cannot replace the admission verifier cache", async (t) => {
  let time = startTime;
  let loads = 0;
  let canceled = false;
  const nextKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nextJwk = { ...jwk, ...nextKeys.publicKey.export({ format: "jwk" }), kid: "synthetic-next-key" };
  const verifyBearer = createTokenVerifier({
    issuer, audience, clientId, now: () => time,
    async fetchJwks() {
      ++loads;
      if (loads === 1) return Response.json({ keys: [jwk] });
      if (loads === 2) {
        return new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.alloc(70 * 1024, " "));
            controller.enqueue(Buffer.alloc(70 * 1024, " "));
            controller.enqueue(Buffer.from(JSON.stringify({ keys: [nextJwk] })));
            controller.close();
          },
          cancel() { canceled = true; }
        }));
      }
      return Response.json({ keys: [nextJwk] });
    }
  });
  const service = createAdmissionService({ ...options, now: () => time });
  t.after(() => service.close());
  const handler = createHandler({ service, verifyBearer, origins: [origin] });
  const path = "/v1/wallet/challenge";
  const rotated = { headers: { authorization: jwt({}, { kid: nextJwk.kid }, nextKeys.privateKey) } };
  assert.equal((await request(handler, path, body)).status, 200);

  time += 5_000;
  const rejected = await request(handler, path, body, rotated);
  assert.equal(rejected.status, 401);
  assert.deepEqual(rejected.body, { error: "unauthorized" });
  assert.equal(rejected.headers["Cache-Control"], "no-store");
  assert.equal(canceled, true);
  assert.equal((await request(handler, path, body)).status, 200);
  assert.equal(loads, 2);

  time += 5_000;
  assert.equal((await request(handler, path, body, rotated)).status, 200);
  assert.equal((await request(handler, path, body)).status, 401);
  assert.equal(loads, 3);
});

test("a successful Keycloak JWKS rotation preserves the account subject and rejects the retired key", async () => {
  let time = startTime;
  let keys = [jwk];
  const nextKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const nextJwk = { ...jwk, ...nextKeys.publicKey.export({ format: "jwk" }), kid: "synthetic-next-key" };
  const verifyBearer = createTokenVerifier({
    issuer, audience, clientId, now: () => time,
    fetchJwks: async () => Response.json({ keys })
  });
  const service = createAdmissionService({ ...options, now: () => time });
  const firstSubject = await verifyBearer(jwt());
  const outstanding = await signedChallenge(service, firstSubject);

  keys = [nextJwk];
  time += 5_000;
  const nextSubject = await verifyBearer(jwt({}, { kid: nextJwk.kid }, nextKeys.privateKey));
  assert.equal(nextSubject, firstSubject);
  await assert.rejects(verifyBearer(jwt()));
  assert.equal((await service.bind(nextSubject, outstanding)).admission.wallet, alice.address);
});

test("CORS, body limits, invalid fields and chain guards do not expose internal values", async () => {
  const { handler, count } = fixture();
  const path = "/v1/wallet/challenge";
  const preflight = await request(handler, path, undefined, {
    method: "OPTIONS", headers: { "access-control-request-method": "POST" }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["Access-Control-Allow-Headers"], "Authorization, Content-Type");
  const denied = await request(handler, path, body, { headers: { origin: origin + ".invalid" } });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal((await request(handler, path, "x".repeat(2049))).status, 413);
  assert.equal((await request(handler, path, { ...body, witness: "private" })).status, 400);
  assert.equal(count(), 0);
  const unauthorized = await request(handler, path, body, { headers: { authorization: "Bearer bad" } });
  assert.deepEqual(unauthorized.body, { error: "unauthorized" });
  const unsupported = await request(handler, path, { ...body, chainId: "1" });
  assert.deepEqual(unsupported.body, { error: "unsupported_chain" });
  for (const amount of [17, "00", "-1", "0", String(1n << 128n)]) {
    assert.equal((await request(handler, path, { ...body, maxWei: amount })).status, 400);
  }
});

test("issuer applies the bounded contract policy at the minimum and each band edge", async () => {
  const minimum = "1000000000000000";
  const encodePolicy = (bounds) => utils.defaultAbiCoder.encode(
    ["uint16", "uint8", "uint16", "uint256[]"], [1, 3, 16, bounds]
  );
  const policy = decodeMatchPolicy(2, encodePolicy(localBandUpperBoundsWei), minimum);
  const { handler, service } = fixture(policy);
  for (const maxWei of [minimum, ...localBandUpperBoundsWei, "3000000000000001"]) {
    const reply = await request(handler, "/v1/wallet/challenge", { ...body, maxWei });
    assert.equal(reply.status, 200);
    const signature = await alice._signTypedData(reply.body.typedData.domain, bindingTypes, reply.body.typedData.message);
    const result = await service.bind("synthetic-account-A", { challengeId: reply.body.challengeId, signature });
    assert.equal(result.admission.maxWei, maxWei);
  }
  for (const maxWei of ["1", "999999999999999", "27000000000000001"]) {
    const reply = await request(handler, "/v1/wallet/challenge", { ...body, maxWei });
    assert.equal(reply.status, 400);
    assert.deepEqual(reply.body, { error: "invalid_request" });
  }
  assert.throws(() => decodeMatchPolicy(2, encodePolicy([]), minimum));
  assert.throws(() => decodeMatchPolicy(2, encodePolicy([minimum, minimum]), minimum));
  assert.throws(() => decodeMatchPolicy(2, encodePolicy(["999999999999999"]), minimum));
});

test("the issuer and lobby require one wei as the unbanded table minimum", () => {
  const encoded = utils.defaultAbiCoder.encode(["uint16", "uint8", "uint16", "uint256[]"], [1, 3, 16, []]);
  assert.deepEqual(decodeMatchPolicy(1, encoded, "1"), { minimumWei: 1n, maximumWei: (1n << 128n) - 1n });
  assert.throws(() => decodeMatchPolicy(1, encoded, "2"));
});

test("checkpoint CORS preflight requires a configured endpoint and the dedicated origin", async () => {
  const { service, verifyBearer, handler } = fixture();
  const path = "/v1/local/showdown-checkpoint";
  const preflight = {
    method: "OPTIONS",
    headers: { "access-control-request-method": "POST", "access-control-request-headers": "content-type" }
  };
  const unconfigured = await request(handler, path, undefined, preflight);
  assert.equal(unconfigured.status, 404);
  assert.deepEqual(unconfigured.body, { error: "not_found" });

  let signCalls = 0;
  const configured = createHandler({
    service, verifyBearer, origins: [origin], showdownCheckpoint: () => { signCalls++; }
  });
  const allowed = await request(configured, path, undefined, preflight);
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers["Access-Control-Allow-Origin"], origin);
  assert.equal(allowed.headers["Access-Control-Allow-Methods"], "POST");
  assert.equal(allowed.headers["Access-Control-Allow-Headers"], "Authorization, Content-Type");
  assert.equal(allowed.body, undefined);

  const denied = await request(configured, path, undefined, {
    ...preflight, headers: { ...preflight.headers, origin: "http://localhost:4173" }
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers["Access-Control-Allow-Origin"], undefined);
  assert.equal(signCalls, 0);
});
