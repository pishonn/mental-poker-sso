// Hash routes keep deep links working on IPFS gateways, which serve only
// static files and cannot rewrite /match/... paths to index.html.
import { isSupportedChain, type SupportedChainId } from "../chain/guard";

export type Route =
  | { kind: "home" }
  | { kind: "history" }
  | { kind: "match"; chainId: SupportedChainId; matchId: `0x${string}` }
  | { kind: "verify"; chainId: SupportedChainId; matchId: `0x${string}`; table?: `0x${string}` }
  | { kind: "not-found" };

const SCOPED_VERIFY_ROUTE = /^#\/verify\/([1-9][0-9]{0,15})\/(0x[0-9a-fA-F]{40})\/(0x[0-9a-fA-F]{64})$/;
const MATCH_ROUTE = /^#\/(match|verify)\/([1-9][0-9]{0,15})\/(0x[0-9a-fA-F]{64})$/;

export function parseRoute(hash: string): Route {
  if (hash === "" || hash === "#" || hash === "#/") return { kind: "home" };
  if (hash === "#/history") return { kind: "history" };
  const scoped = SCOPED_VERIFY_ROUTE.exec(hash);
  if (scoped) {
    const chainId = Number(scoped[1]);
    if (!isSupportedChain(chainId)) return { kind: "not-found" };
    return { kind: "verify", chainId, table: scoped[2].toLowerCase() as `0x${string}`, matchId: scoped[3].toLowerCase() as `0x${string}` };
  }
  const m = MATCH_ROUTE.exec(hash);
  if (!m) return { kind: "not-found" };
  const chainId = Number(m[2]);
  if (!isSupportedChain(chainId)) return { kind: "not-found" };
  return { kind: m[1] as "match" | "verify", chainId, matchId: m[3].toLowerCase() as `0x${string}` };
}

export function formatRoute(route: Route): string {
  switch (route.kind) {
    case "home":
    case "not-found":
      return "#/";
    case "history":
      return "#/history";
    case "match":
      return `#/match/${route.chainId}/${route.matchId.toLowerCase()}`;
    case "verify":
      return `#/verify/${route.chainId}/${route.table ? route.table.toLowerCase() + "/" : ""}${route.matchId.toLowerCase()}`;
  }
}
