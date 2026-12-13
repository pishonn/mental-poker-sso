import { RequestError } from "./admission.mjs";
import { AdmissionStoreUnavailable } from "./admission-store.mjs";
import { Unauthorized } from "./oidc.mjs";

const endpoints = new Map([
  ["/v1/wallet/challenge", ["wallet", "chainId", "epoch", "maxWei"]],
  ["/v1/wallet/bind", ["challengeId", "signature"]]
]);
const checkpointPath = "/v1/local/showdown-checkpoint";
const publicCheckpointPath = "/v1/sepolia/showdown-checkpoint";
const publicStatusPath = "/v1/sepolia/status";
const matchmakingEndpoints = new Map([
  ["/v1/matchmaking/enroll", ["wallet", "nonce", "maxWei", "expiresAt", "signature"]],
  ["/v1/matchmaking/status", ["wallet", "nonce"]],
  ["/v1/matchmaking/cancel", ["wallet", "nonce"]],
  ["/v1/matchmaking/approve", ["wallet", "nonce", "proposalId", "signature"]],
  ["/v1/matchmaking/approve-session", ["wallet", "nonce", "proposalId", "sessionKey", "signature"]],
  ["/v1/matchmaking/open-session", ["wallet", "nonce", "proposalId"]],
  ["/v1/matchmaking/complete", ["wallet", "nonce", "proposalId"]]
]);

// Bound per-process RPC work regardless of claimed wallet/IP. Deploy the
// public service behind a separate HTTPS proxy with per-client limits too.
export function createPublicRequestGate({ perSecond = 24, concurrent = 6, now = Date.now } = {}) {
  let active = 0, count = 0, window = Math.floor(now() / 1000);
  return () => {
    const next = Math.floor(now() / 1000);
    if (next !== window) { window = next; count = 0; }
    if (active >= concurrent || count >= perSecond) throw new RequestError(429, "too_many_requests");
    active++; count++;
    let released = false;
    return () => { if (!released) { released = true; active--; } };
  };
}

function corsOrigins(origins) {
  return new Set(origins.map((origin) => {
    const url = new URL(origin);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (
      url.origin !== origin || !(url.protocol === "https:" || (loopback && url.protocol === "http:"))
    ) throw new Error("Invalid CORS origin");
    return origin;
  }));
}

/**
 * `checkSubject(subject, body, "challenge" | "bind")` (optional): an extra
 * check of the verified subject against the request body. The wallet-only
 * identity uses it (wallet-identity.mjs); the Keycloak setup passes none.
 */
export function createHandler({ service, verifyBearer, origins, showdownCheckpoint, checkSubject, publicAuthority, requestGate, matchmaking, sessionRelay }) {
  const allowed = corsOrigins(origins);
  return async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    const { origin, authorization } = req.headers;
    const send = (status, body) => {
      if (res.destroyed) return;
      res.statusCode = status;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(body));
    };

    let releaseRequest;
    try {
      if (origin !== undefined) {
        if (!allowed.has(origin)) throw new RequestError(403, "origin_not_allowed");
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
      const checkpoint = req.url === checkpointPath ? showdownCheckpoint : req.url === publicCheckpointPath ? publicAuthority?.checkpoint : undefined;
      const status = Boolean(publicAuthority && req.url === publicStatusPath);
      const baseMatchFields = matchmaking && matchmakingEndpoints.get(req.url);
      const matchFields = matchmaking?.certifiedFunding && req.url === "/v1/matchmaking/enroll"
        ? [...baseMatchFields, "ticketNumber"] : matchmaking?.batchKeys && req.url === "/v1/matchmaking/approve-session"
          ? [...baseMatchFields, "registration", "registrationSignature"] : baseMatchFields;
      const relayPlay = req.url === "/v1/game/play" ? sessionRelay?.play : undefined;
      const relayFinalize = req.url === "/v1/game/finalize" ? sessionRelay?.finalize : undefined;
      const relayClose = req.url === "/v1/game/finalize-close" ? sessionRelay?.finalizeClose : undefined;
      const recovery = req.url === "/v1/game/recovery" ? sessionRelay?.recovery : undefined;
      const showdownVote = req.url === "/v1/game/showdown-vote" ? sessionRelay?.voteShowdown : undefined;
      const showdownCertify = req.url === "/v1/game/showdown-certify" ? sessionRelay?.certifyShowdown : undefined;
      const nextVote = req.url === "/v1/game/next-vote" ? sessionRelay?.voteNext : undefined;
      const nextOpen = req.url === "/v1/game/next-open" ? sessionRelay?.openNext : undefined;
      const nextRestore = req.url === "/v1/game/next-restore" ? sessionRelay?.restoreNext : undefined;
      const fields = relayPlay ? ["player", "action", "signature"] : relayFinalize ? ["matchId", "seq", "timeout"]
        : relayClose || recovery ? ["matchId"]
        : showdownVote ? ["matchId", "player", "checkpoint", "signature"] : showdownCertify ? ["matchId", "checkpoint", "signatures"]
        : nextVote ? ["root", "player", "balances", "signature"] : nextOpen ? ["root", "balances", "signatures"]
        : nextRestore ? ["root", "balances", "continuation", "checkpoint", "signatures"]
        : checkpoint ? ["matchId", "actor", "nonce"] : status ? [] : matchFields ?? endpoints.get(req.url);
      if (!fields) throw new RequestError(404, "not_found");
      if (req.method === "OPTIONS" && origin && req.headers["access-control-request-method"] === "POST") {
        res.setHeader("Access-Control-Allow-Methods", "POST");
        res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
        res.statusCode = 204;
        res.end();
        return;
      }
      if (req.method !== "POST") throw new RequestError(405, "method_not_allowed");
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
        throw new RequestError(415, "unsupported_media_type");
      }
      releaseRequest = requestGate?.();

      const body = await readJson(req, relayPlay ? 30_000 : showdownVote || showdownCertify || nextRestore ? 4096 : 2048);
      if (
        !body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== fields.length
        || !fields.every((field) => Object.hasOwn(body, field))
      ) throw new RequestError(400, "invalid_request");

      if (relayPlay) return send(200, await relayPlay(body));
      if (relayFinalize) return send(200, await relayFinalize(body));
      if (relayClose) return send(200, await relayClose(body));
      if (recovery) return send(200, await recovery(body));
      if (showdownVote) return send(200, await showdownVote(body));
      if (showdownCertify) return send(200, await showdownCertify(body));
      if (nextVote) return send(200, await nextVote(body));
      if (nextOpen) return send(200, await nextOpen(body));
      if (nextRestore) return send(200, await nextRestore(body));
      if (checkpoint) return send(200, await checkpoint(body));
      if (status) return send(200, await publicAuthority.status());
      if (matchFields) return send(200, await matchmaking.request(req.url.split("/").at(-1), body));
      const subject = await verifyBearer(authorization);
      checkSubject?.(subject, body, req.url.endsWith("/challenge") ? "challenge" : "bind");
      await publicAuthority?.beforeAdmission();
      const result = req.url.endsWith("/challenge") ? service.challenge(subject, body) : await service.bind(subject, body);
      send(200, result);
    } catch (error) {
      if (error instanceof RequestError) send(error.status, {
        error: error.code, ...(error.retryAfter !== undefined && { retryAfter: error.retryAfter })
      });
      else if (error instanceof Unauthorized) send(401, { error: "unauthorized" });
      else if (error instanceof AdmissionStoreUnavailable) send(503, { error: "temporarily_unavailable" });
      else send(500, { error: "internal_error" });
    } finally { releaseRequest?.(); }
  };
}

async function readJson(req, limit) {
  // Keep the socket writable when rejecting a request that exceeds the limit.
  const pieces = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length;
    if (bytes > limit) {
      req.resume();
      throw new RequestError(413, "request_too_large");
    }
    pieces.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(pieces).toString("utf8"));
  } catch {
    throw new RequestError(400, "invalid_request");
  }
}
