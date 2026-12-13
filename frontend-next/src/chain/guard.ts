// Wallet chain guard. Only the local Anvil chain and Arbitrum Sepolia are in
// scope; every write path must call checkChain first.
export const SUPPORTED_CHAINS = Object.freeze({
  31337: "Anvil (로컬)",
  421614: "Arbitrum Sepolia (테스트넷)"
} as const);

export type SupportedChainId = keyof typeof SUPPORTED_CHAINS;

export type ChainCheck =
  | { ok: true; chainId: SupportedChainId; name: string }
  | { ok: false; reason: "unsupported" | "mismatch" | "malformed"; chainId?: number; expected?: SupportedChainId };

export function parseChainId(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  if (/^0x[0-9a-fA-F]{1,13}$/.test(value)) return Number.parseInt(value.slice(2), 16) || undefined;
  if (/^[1-9][0-9]{0,15}$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) ? n : undefined;
  }
  return undefined;
}

export function isSupportedChain(chainId: number): chainId is SupportedChainId {
  return Object.prototype.hasOwnProperty.call(SUPPORTED_CHAINS, chainId);
}

/** walletChainId is the raw eth_chainId value; expected comes from the route. */
export function checkChain(walletChainId: unknown, expected: SupportedChainId): ChainCheck {
  const chainId = parseChainId(walletChainId);
  if (chainId === undefined) return { ok: false, reason: "malformed" };
  if (!isSupportedChain(chainId)) return { ok: false, reason: "unsupported", chainId, expected };
  if (chainId !== expected) return { ok: false, reason: "mismatch", chainId, expected };
  return { ok: true, chainId, name: SUPPORTED_CHAINS[chainId] };
}
