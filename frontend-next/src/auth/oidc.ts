// Keycloak login: OIDC Authorization Code + PKCE (S256) for a public browser
// client. Keycloak's role is authentication for admission only (MANDATORY.md:6,
// ENGINEERING_GATES.md §0): the access token is presented to the admission
// issuer, never to the table, and is kept in memory only. No refresh token is
// kept, nothing is written to web storage, and the login state (verifier,
// state, nonce) lives in the opener's memory while a popup completes the
// redirect (see popup.ts).
//
// ID-token signature: the token comes directly from the token endpoint over
// the same TLS (or loopback) connection as the code exchange, which OIDC Core
// 3.1.3.7 (6) accepts in place of a signature check. iss, aud, azp, nonce and
// time claims are still checked. The admission issuer verifies the ACCESS
// token's RS256 signature against Keycloak's JWKS (backend/src/oidc.mjs).

export interface OidcConfig {
  issuer: string;
  clientId: string;
  /** Exact registered redirect URI (no wildcard). */
  redirectUri: string;
}

export interface LoginRequest {
  url: string;
  state: string;
  nonce: string;
  verifier: string;
}

export type CallbackParams =
  | { kind: "code"; code: string; state: string; iss?: string }
  | { kind: "error"; error: string; state: string };

export interface OidcSession {
  accessToken: string;
  /** Local epoch milliseconds after which the token is treated as expired. */
  expiresAt: number;
}

export type OidcErrorReason =
  | "popup-blocked"
  | "cancelled"
  | "timeout"
  | "state-mismatch"
  | "issuer-mismatch"
  | "denied"
  | "token-endpoint"
  | "malformed-token"
  | "id-token";

export class OidcError extends Error {
  constructor(readonly reason: OidcErrorReason) {
    super(reason);
    this.name = "OidcError";
  }
}

export const OIDC_MESSAGES: Record<OidcErrorReason, string> = {
  "popup-blocked": "로그인 창을 열 수 없습니다. 브라우저의 팝업 차단을 이 페이지에 대해 해제하세요.",
  cancelled: "로그인을 취소했습니다.",
  timeout: "로그인 응답이 시간 안에 오지 않았습니다. 다시 시도하세요.",
  "state-mismatch": "로그인 응답이 이 요청과 맞지 않아 무시했습니다.",
  "issuer-mismatch": "다른 발급자의 로그인 응답이라 거부했습니다.",
  denied: "Keycloak이 로그인을 거부했습니다.",
  "token-endpoint": "Keycloak 토큰 교환에 실패했습니다.",
  "malformed-token": "Keycloak 응답 형식이 올바르지 않습니다.",
  "id-token": "ID 토큰의 발급자·대상·nonce·시간 검사가 실패했습니다."
};

export type RandomFill = (bytes: Uint8Array) => void;
const cryptoFill: RandomFill = (bytes) => void globalThis.crypto.getRandomValues(bytes);

export function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new OidcError("malformed-token");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** 32 CSPRNG bytes -> 43 base64url characters (RFC 7636 §4.1 verifier range 43..128). */
export function randomToken(fill: RandomFill = cryptoFill): string {
  const bytes = new Uint8Array(32);
  fill(bytes);
  if (bytes.every((b) => b === 0)) throw new Error("CSPRNG returned zeros");
  return base64url(bytes);
}

export async function pkceChallenge(verifier: string, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<string> {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new RangeError("Invalid PKCE verifier");
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

const authEndpoint = (issuer: string) => issuer + "/protocol/openid-connect/auth";
const tokenEndpoint = (issuer: string) => issuer + "/protocol/openid-connect/token";

export async function createLoginRequest(
  config: OidcConfig,
  deps: { fill?: RandomFill; subtle?: SubtleCrypto } = {}
): Promise<LoginRequest> {
  const verifier = randomToken(deps.fill);
  const state = randomToken(deps.fill);
  const nonce = randomToken(deps.fill);
  const url = new URL(authEndpoint(config.issuer));
  url.search = new URLSearchParams({
    response_type: "code",
    response_mode: "query",
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    // Only `openid`: no profile or e-mail claims are requested (privacy).
    scope: "openid",
    state,
    nonce,
    code_challenge: await pkceChallenge(verifier, deps.subtle),
    code_challenge_method: "S256"
  }).toString();
  return { url: url.href, state, nonce, verifier };
}

const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]{1,4096}$/;

/** Reads `?code&state` (or `?error&state`) from a redirect; undefined if not a callback. */
export function readCallback(search: string): CallbackParams | undefined {
  const params = new URLSearchParams(search);
  const state = params.get("state");
  if (state === null) return undefined;
  if (!TOKEN_CHARS.test(state)) return undefined;
  const error = params.get("error");
  if (error !== null) return { kind: "error", error: /^[A-Za-z0-9_.-]{1,64}$/.test(error) ? error : "invalid", state };
  const code = params.get("code");
  if (code === null || !TOKEN_CHARS.test(code)) return undefined;
  const iss = params.get("iss");
  return iss === null ? { kind: "code", code, state } : { kind: "code", code, state, iss };
}

/** Checks a callback against the pending request (state, RFC 9207 iss, error). */
export function acceptCallback(request: LoginRequest, config: OidcConfig, params: CallbackParams): string {
  if (params.state !== request.state) throw new OidcError("state-mismatch");
  if (params.kind === "error") throw new OidcError(params.error === "access_denied" ? "cancelled" : "denied");
  if (params.iss !== undefined && params.iss !== config.issuer) throw new OidcError("issuer-mismatch");
  return params.code;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

function jwtClaims(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new OidcError("malformed-token");
  let claims: unknown;
  try {
    claims = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
  } catch {
    throw new OidcError("malformed-token");
  }
  if (typeof claims !== "object" || claims === null || Array.isArray(claims)) throw new OidcError("malformed-token");
  return claims as Record<string, unknown>;
}

const SKEW_SECONDS = 60;

/** iss, aud, azp, nonce, exp, iat of the ID token (see header note on signatures). */
export function checkIdToken(idToken: string, config: OidcConfig, nonce: string, nowMs: number): void {
  const c = jwtClaims(idToken);
  const now = Math.floor(nowMs / 1000);
  const aud = c.aud;
  const audiences = Array.isArray(aud) ? aud : [aud];
  if (
    c.iss !== config.issuer ||
    !audiences.includes(config.clientId) ||
    (audiences.length > 1 && c.azp !== config.clientId) ||
    (c.azp !== undefined && c.azp !== config.clientId) ||
    c.nonce !== nonce ||
    typeof c.exp !== "number" ||
    typeof c.iat !== "number" ||
    now >= c.exp ||
    c.iat > now + SKEW_SECONDS
  ) {
    throw new OidcError("id-token");
  }
}

export async function exchangeCode(
  config: OidcConfig,
  request: LoginRequest,
  code: string,
  deps: { fetch?: FetchLike; now?: () => number } = {}
): Promise<OidcSession> {
  const fetchFn: FetchLike = deps.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = deps.now ?? Date.now;
  let response: Response;
  try {
    response = await fetchFn(tokenEndpoint(config.issuer), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        code_verifier: request.verifier
      }).toString(),
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      referrerPolicy: "no-referrer"
    });
  } catch {
    throw new OidcError("token-endpoint");
  }
  if (!response.ok) throw new OidcError("token-endpoint");
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new OidcError("malformed-token");
  }
  if (typeof body !== "object" || body === null) throw new OidcError("malformed-token");
  const b = body as Record<string, unknown>;
  if (
    typeof b.access_token !== "string" ||
    !TOKEN_CHARS.test(b.access_token) ||
    typeof b.token_type !== "string" ||
    b.token_type.toLowerCase() !== "bearer" ||
    typeof b.expires_in !== "number" ||
    !Number.isFinite(b.expires_in) ||
    b.expires_in <= 0 ||
    typeof b.id_token !== "string"
  ) {
    throw new OidcError("malformed-token");
  }
  const issuedAt = now();
  checkIdToken(b.id_token, config, request.nonce, issuedAt);
  // The refresh token (if any) and the ID token are dropped here on purpose.
  return { accessToken: b.access_token, expiresAt: issuedAt + Math.min(b.expires_in, 3600) * 1000 - 5_000 };
}

export function sessionValid(session: OidcSession | undefined, nowMs: number = Date.now()): session is OidcSession {
  return session !== undefined && nowMs < session.expiresAt;
}
