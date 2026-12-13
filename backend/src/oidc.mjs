import { createPublicKey, verify } from "node:crypto";

export class Unauthorized extends Error {}

const invalid = () => new Unauthorized();
const base64url = /^[A-Za-z0-9_-]+$/;
const JWKS_MAX_BYTES = 128 * 1024;
const JWKS_TTL_MS = 300_000;
const JWKS_REFRESH_INTERVAL_MS = 5_000;

function decode(segment) {
  if (!base64url.test(segment)) throw invalid();
  const bytes = Buffer.from(segment, "base64url");
  if (bytes.toString("base64url") !== segment) throw invalid();
  return bytes;
}

function parse(segment) {
  try {
    return JSON.parse(decode(segment).toString("utf8"));
  } catch {
    throw invalid();
  }
}

async function readJwks(response) {
  if (!response.ok || !response.body) throw invalid();
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > JWKS_MAX_BYTES) throw invalid();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
}

export function createTokenVerifier({ issuer, audience, clientId, fetchJwks = fetch, now = Date.now }) {
  const url = new URL(issuer);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.href !== issuer || url.search || url.hash || url.username || url.password || issuer.endsWith("/")
    || !(url.protocol === "https:" || (loopback && url.protocol === "http:"))
    || typeof audience !== "string" || !audience || typeof clientId !== "string" || !clientId
  ) throw new Error("Invalid OIDC configuration");

  const jwksUrl = issuer + "/protocol/openid-connect/certs";
  let keys = new Map();
  let loadedAt = -Infinity;
  let attemptedAt = -Infinity;
  let request;
  async function refresh() {
    if (request) return request;
    attemptedAt = now();
    request = (async () => {
      const response = await fetchJwks(jwksUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: { accept: "application/json" }
      });
      const data = await readJwks(response);
      if (!Array.isArray(data?.keys) || data.keys.length > 32) throw invalid();
      const next = new Map();
      for (const jwk of data.keys) {
        if (
          jwk?.kty !== "RSA" || jwk.alg !== "RS256" || jwk.use !== "sig"
          || typeof jwk.kid !== "string" || !jwk.kid || jwk.kid.length > 128 || typeof jwk.n !== "string"
          || jwk.n.length > 1400
        ) continue;
        const key = createPublicKey({ key: jwk, format: "jwk" });
        if (key.asymmetricKeyDetails.modulusLength < 2048 || next.has(jwk.kid)) throw invalid();
        next.set(jwk.kid, key);
      }
      if (next.size === 0) throw invalid();
      keys = next;
      loadedAt = now();
    })().finally(() => { request = undefined; });
    return request;
  }

  return async function verifyBearer(header) {
    if (typeof header !== "string" || header.length > 10_000 || !header.startsWith("Bearer ")) throw invalid();
    const segments = header.slice(7).split(".");
    if (segments.length !== 3) throw invalid();
    const [encodedHeader, encodedClaims, encodedSignature] = segments;
    const jwt = parse(encodedHeader);
    const claims = parse(encodedClaims);
    if (
      jwt?.alg !== "RS256" || jwt?.crit !== undefined || typeof jwt.kid !== "string" || !jwt.kid
      || jwt.kid.length > 128 || claims?.iss !== issuer || claims.azp !== clientId || claims.typ !== "Bearer"
      || typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255
    ) throw invalid();
    if (claims.aud !== audience && !(Array.isArray(claims.aud) && claims.aud.includes(audience))) throw invalid();

    const seconds = Math.floor(now() / 1000);
    if (
      !Number.isSafeInteger(claims.exp) || seconds >= claims.exp
      || !Number.isSafeInteger(claims.iat) || claims.iat > seconds || claims.iat >= claims.exp
      || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds))
    ) throw invalid();

    try {
      // A refresh for an unknown kid need not delay a token verifiable by the current cache.
      const needsKey = now() - loadedAt >= JWKS_TTL_MS || !keys.has(jwt.kid);
      if (needsKey && (request || now() - attemptedAt >= JWKS_REFRESH_INTERVAL_MS)) {
        try {
          await refresh();
        } catch {
          // A failed refresh does not invalidate keys within their original TTL.
        }
      }
      const key = keys.get(jwt.kid);
      if (now() - loadedAt >= JWKS_TTL_MS || !key) throw invalid();
      const signature = decode(encodedSignature);
      if (!verify("RSA-SHA256", Buffer.from(encodedHeader + "." + encodedClaims), key, signature)) throw invalid();
      if (Math.floor(now() / 1000) >= claims.exp) throw invalid();
    } catch {
      throw invalid();
    }
    return claims.sub;
  };
}
