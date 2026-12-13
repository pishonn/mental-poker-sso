// Login popup coordination without web storage. The opener keeps the PKCE
// verifier, state and nonce in memory and opens Keycloak in a popup. Keycloak
// redirects the popup back to this app (the exact registered redirect URI);
// the popup's copy of the app relays `{code,state}` over a same-origin
// BroadcastChannel and closes. A BroadcastChannel is used rather than
// window.opener because an intermediate page may sever the opener (COOP).
// The code is useless without the verifier, which never leaves the opener.
import {
  OidcError,
  acceptCallback,
  createLoginRequest,
  exchangeCode,
  readCallback,
  type CallbackParams,
  type FetchLike,
  type OidcConfig,
  type OidcSession
} from "./oidc";

export const CALLBACK_CHANNEL = "mental-poker/oidc-callback/v1";
const LOGIN_TIMEOUT_MS = 5 * 60_000;

export interface ChannelLike {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface PopupDeps {
  openWindow: (url: string) => { closed: boolean; close(): void } | null;
  channel: () => ChannelLike;
  fetch?: FetchLike;
  now?: () => number;
  timeoutMs?: number;
}

function isCallback(value: unknown): value is CallbackParams {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.state !== "string") return false;
  if (v.kind === "code") return typeof v.code === "string" && (v.iss === undefined || typeof v.iss === "string");
  return v.kind === "error" && typeof v.error === "string";
}

/**
 * Runs in the popup at start-up. Returns true if this page load is an OIDC
 * callback; the query is then removed from the address bar and history.
 */
export function relayCallback(
  location: { search: string; pathname: string; hash: string },
  history: { replaceState(data: unknown, unused: string, url: string): void },
  channel: () => ChannelLike
): boolean {
  const params = readCallback(location.search);
  if (!params) return false;
  history.replaceState(null, "", location.pathname + location.hash);
  const ch = channel();
  ch.postMessage(params);
  ch.close();
  return true;
}

/** Opener side: popup login, state check, code exchange. Resolves with an in-memory session. */
export async function popupLogin(config: OidcConfig, deps: PopupDeps, signal?: AbortSignal): Promise<OidcSession> {
  const request = await createLoginRequest(config);
  const ch = deps.channel();
  let popup: { closed: boolean; close(): void } | null = null;
  try {
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new OidcError("timeout")), deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
      const poll = setInterval(() => {
        if (popup?.closed) {
          // Give an in-flight relay message a moment to arrive.
          setTimeout(() => reject(new OidcError("cancelled")), 500);
          clearInterval(poll);
        }
      }, 500);
      const done = () => {
        clearTimeout(timer);
        clearInterval(poll);
      };
      signal?.addEventListener("abort", () => (done(), reject(new OidcError("cancelled"))), { once: true });
      ch.onmessage = (event) => {
        if (!isCallback(event.data) || event.data.state !== request.state) return; // other tabs' logins
        done();
        try {
          resolve(acceptCallback(request, config, event.data));
        } catch (error) {
          reject(error);
        }
      };
      popup = deps.openWindow(request.url);
      if (!popup) {
        done();
        reject(new OidcError("popup-blocked"));
      }
    });
    return await exchangeCode(config, request, code, { fetch: deps.fetch, now: deps.now });
  } finally {
    ch.onmessage = null;
    ch.close();
    const p = popup as { closed: boolean; close(): void } | null;
    if (p && !p.closed) p.close();
  }
}
