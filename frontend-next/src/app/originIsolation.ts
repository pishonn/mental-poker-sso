// FS-12: match features need an origin of their own.
//
// IndexedDB (the per-match key vault), BroadcastChannel (the OIDC callback
// relay) and the non-extractable wrapping key are all scoped to the ORIGIN.
// On a path-style IPFS gateway (https://gw.example/ipfs/<CID>/) every CID —
// including any attacker's — shares one origin and could open the vault,
// use the wrapping key or listen to the login relay. Keycloak redirect-URI
// and CORS origin checks cannot tell such documents apart either.
//
// Rule (round-1 peer finding: a root-path check alone also accepted the root
// of a shared gateway host or any unrelated origin): match features run only
// when BOTH
//   * the document's origin is exactly the dedicated match origin pinned into
//     the bundle at build time (MP_MATCH_ORIGIN, config/deployment.ts
//     resolveMatchOrigin), and
//   * the document is at the ROOT of that origin ("/" or "/index.html").
// Anything else — another origin, an unpinned build, a sub-path — is treated
// as shared: login, the vault, the login relay (success AND error callbacks),
// the injected wallet and every table write are disabled; the crypto self-test
// and the read-only public verification view stay available (they hold no
// secret). Hash routing keeps deep links at "/".
//
// Residual trust (documented in docs/frontend/ARCHITECTURE.md): the deployer
// must serve nothing but this app on the pinned origin. A browser cannot tell
// whether the same host also serves other CIDs under sub-paths; those
// documents are refused here, but their scripts would still run on the origin.
import { relayCallback, type ChannelLike } from "../auth/popup";

export type IsolationReason = "ok" | "unpinned" | "origin" | "path" | "framed";

export interface OriginIsolation {
  isolated: boolean;
  /** The document path that decided it (for the notice). */
  path: string;
  /** Why the document is (not) isolated. */
  reason: IsolationReason;
}

/**
 * FS-20: a document inside a frame (any parent, same origin or not) is never
 * treated as isolated: a framing page could overlay or drive the login,
 * vault, deposit and table buttons (clickjacking), and the browser's storage
 * partitioning differs in third-party frames. Response headers
 * (`frame-ancestors 'none'`, `X-Frame-Options: DENY`) stop framing where the
 * host sets them (vite dev/preview here); this check covers hosts that cannot
 * (IPFS gateways), and the meta CSP cannot carry `frame-ancestors`.
 */
export function isFramed(win: { self: unknown; top: unknown }): boolean {
  try {
    return win.top !== win.self;
  } catch {
    // A cross-origin parent may make `top` inaccessible: framed.
    return true;
  }
}

export function originIsolation(
  location: { origin: string; pathname: string },
  matchOrigin: string | null | undefined,
  framed = false
): OriginIsolation {
  const path = location.pathname;
  const reason: IsolationReason = framed
    ? "framed"
    : !matchOrigin
      ? "unpinned"
      : location.origin !== matchOrigin
        ? "origin"
        : path === "/" || path === "/index.html"
          ? "ok"
          : "path";
  return { isolated: reason === "ok", path, reason };
}

export const FRAMED_TEXT =
  "이 페이지가 다른 페이지의 프레임 안에서 열렸습니다. 바깥 페이지가 버튼을 가리거나 대신 누르게 할 수 있으므로 로그인, 키 저장소, 지갑, 예치와 모든 경기 제출을 막았습니다. 공개 검증 보기와 암호 자체 점검만 사용할 수 있습니다. 주소창에서 전용 경기 origin을 직접 여세요.";

/** Query keys of an OIDC authorization response (RFC 6749 §4.1.2, RFC 9207). */
const CALLBACK_KEYS = ["code", "state", "error", "error_description", "error_uri", "iss", "session_state"];

/**
 * Start-up handling of an OIDC callback in the login popup.
 *   relayed – isolated document with a well-formed callback: relayed to the
 *             opener over the same-origin BroadcastChannel (query stripped);
 *   blocked – a callback-looking query on a shared/unpinned origin: the query
 *             is stripped and NOTHING is posted (neither code nor error), so no
 *             other document of the origin can observe or replay it;
 *   none    – an ordinary page load.
 */
export function startupCallback(
  location: { search: string; pathname: string; hash: string },
  history: { replaceState(data: unknown, unused: string, url: string): void },
  channel: () => ChannelLike,
  isolation: OriginIsolation
): "relayed" | "blocked" | "none" {
  if (!isolation.isolated) {
    const params = new URLSearchParams(location.search);
    // Any authorization-response key counts (a superset of what readCallback accepts).
    if (!CALLBACK_KEYS.some((k) => params.has(k))) return "none";
    history.replaceState(null, "", location.pathname + location.hash);
    return "blocked";
  }
  return relayCallback(location, history, channel) ? "relayed" : "none";
}

export const SHARED_ORIGIN_TEXT =
  "이 페이지는 빌드에 고정한 전용 경기 origin의 루트 주소가 아닙니다(예: 경로형 IPFS 게이트웨이 /ipfs/<CID>/ 또는 다른 주소). 다른 문서와 origin을 공유할 수 있는 곳에서는 같은 origin의 다른 문서가 경기 키 저장소와 로그인 응답에 접근할 수 있으므로 로그인, 키 저장소, 예치와 모든 경기 제출을 막았습니다. 공개 검증 보기와 암호 자체 점검만 사용할 수 있습니다. 경기는 전용 경기 origin의 루트 주소에서 여세요.";

export class SharedOriginError extends Error {
  constructor() {
    super("Match features are disabled on a shared origin");
    this.name = "SharedOriginError";
  }
}
