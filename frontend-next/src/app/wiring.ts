// Per-page services for a configured deployment. Copied unchanged from the
// audited frontend/src/app/integration.ts (createServices, browserChannel,
// redirectUriOf); only the screen mounting moved to appShell.ts.
import { getAddress } from "viem";
import { BROWSER_RPC_MODE, isSepoliaCheckpointMode, type Deployment } from "../config/deployment";
import { CALLBACK_CHANNEL, type ChannelLike } from "../auth/popup";
import { OidcError } from "../auth/oidc";
import { createShowdownAuthority } from "../chain/checkpoint";
import { isEip1193, httpProvider, type Eip1193 } from "../chain/rpc";
import { TableReader } from "../chain/tableClient";
import { SharedOriginError, type OriginIsolation } from "./originIsolation";
import { createProtocolMath } from "../crypto/protocol";
import { openIndexedDbBackend } from "../secrets/indexedDb";
import { SecretVault } from "../secrets/vault";
import { once, type AppServices, type ProverPort } from "./services";
import { VAULT_DEADLINE_MS } from "../util/deadline";
import { createPlayerNodeShowdown } from "./playerNodeShowdown";

export interface BrowserEnv {
  /** Exact redirect URI registered in Keycloak: this page without query or fragment. */
  redirectUri: string;
  injected?: unknown;
  openWindow: (url: string) => { closed: boolean; close(): void } | null;
  channel: () => ChannelLike;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** FS-12: whether the document is at the root of the pinned match origin (originIsolation(location, __MP_MATCH_ORIGIN__)). */
  isolation: OriginIsolation;
}

/** The redirect URI is the page itself (origin + path), never a wildcard. */
export function redirectUriOf(location: { origin: string; pathname: string }): string {
  return location.origin + location.pathname;
}

export function createServices(deployment: Deployment, prover: ProverPort, env: BrowserEnv): AppServices {
  const rpc: Eip1193 = httpProvider(deployment.rpcUrl, env.fetch);
  const isolated = env.isolation.isolated;
  const fetchImpl = env.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
  const signer = deployment.chainId === 31337 || isSepoliaCheckpointMode(deployment.release?.checkpointMode)
    ? deployment.release?.checkpointSigner : undefined;
  const showdownRpc = deployment.release?.checkpointMode === BROWSER_RPC_MODE
    ? deployment.rpcUrl : deployment.showdownRpcUrl;
  const directRpc = isolated && showdownRpc ? httpProvider(showdownRpc, env.fetch) : undefined;
  return {
    deployment,
    rpc,
    reader: new TableReader(deployment, rpc),
    // No injected wallet on a shared origin: nothing can be signed or sent from here.
    injected: isolated && isEip1193(env.injected) ? env.injected : undefined,
    prover,
    math: once(createProtocolMath),
    // FS-12: the vault (IndexedDB + wrapping key) is never opened on a shared origin.
    // FS-09 (round-2 review): an open that hangs past the deadline is not kept
    // cached; the next caller opens afresh, so recovered storage is used again.
    vault: once(async () => {
      if (!isolated) throw new SharedOriginError();
      return SecretVault.open(await openIndexedDbBackend());
    }, VAULT_DEADLINE_MS),
    // Keycloak removed (2026-12-01): identity is the wallet; the admission
    // request carries the wallet address (lobbyController.join). The previous
    // popup login was:
    //   login: (signal) => isolated
    //     ? popupLogin({ issuer: deployment.oidc.issuer, clientId: deployment.oidc.clientId, redirectUri: env.redirectUri },
    //                  { openWindow: env.openWindow, channel: env.channel, fetch: env.fetch }, signal)
    //     : Promise.reject(new SharedOriginError()),
    login: () => Promise.reject(new OidcError("cancelled")),
    showdown:
      directRpc
        ? (matchId, actor) => createPlayerNodeShowdown(deployment, directRpc, matchId, actor)
        : isolated && signer
        ? (matchId, actor) =>
            createShowdownAuthority({ deployment, rpc, matchId, actor, signer: getAddress(signer), fetch: fetchImpl })
        : undefined,
    isolation: env.isolation
  };
}

export function browserChannel(): ChannelLike {
  const channel = new BroadcastChannel(CALLBACK_CHANNEL);
  const like: ChannelLike = {
    postMessage: (message) => channel.postMessage(message),
    close: () => channel.close(),
    onmessage: null
  };
  channel.onmessage = (event: MessageEvent) => like.onmessage?.({ data: event.data });
  return like;
}
