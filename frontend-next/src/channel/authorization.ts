import {
  decodeFunctionResult, encodeAbiParameters, encodeFunctionData, getAddress, keccak256, parseAbi, stringToHex,
  type Address, type Hex
} from "viem";
import type { Eip1193 } from "../chain/rpc";

type Seats<T> = readonly [T, T, T];

export interface ChannelTerms {
  salt: Hex;
  players: Seats<Address>;
  stake: bigint;
  openUntil: bigint;
  playUntil: bigint;
}

export interface ChannelCheckpoint {
  sequence: bigint;
  gameStateHash: Hex;
  balances: Seats<bigint>;
  terminal: boolean;
}

const termsParameter = {
  type: "tuple",
  components: [
    { name: "salt", type: "bytes32" },
    { name: "players", type: "address[3]" },
    { name: "stake", type: "uint128" },
    { name: "openUntil", type: "uint64" },
    { name: "playUntil", type: "uint64" }
  ]
} as const;

const escrowAbi = parseAbi([
  "struct Channel { uint8 status; uint8 fundedMask; uint64 playUntil; uint64 challengeUntil; uint64 sequence; uint128 stake; address[3] players; address[3] sessionKeys; uint256[3] balances; }",
  "function getChannel(bytes32 id) view returns (Channel)",
  "function availableCollateral(address player) view returns (uint256)"
]);

const consentFields = [
  { name: "channelId", type: "bytes32" },
  { name: "players", type: "address[3]" },
  { name: "stake", type: "uint128" },
  { name: "openUntil", type: "uint64" },
  { name: "playUntil", type: "uint64" },
  { name: "sessionKeys", type: "address[3]" }
] as const;
const prefundedConsentType = keccak256(stringToHex(
  `PrefundedChannelConsent(${consentFields.map(({ name, type }) => `${type} ${name}`).join(",")})`
));

const hexQuantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;
const blockHash = /^0x[0-9a-f]{64}$/i;

function header(value: unknown) {
  if (!value || typeof value !== "object" || !("number" in value) || !("timestamp" in value) || !("hash" in value)
    || typeof value.number !== "string" || !hexQuantity.test(value.number)
    || typeof value.timestamp !== "string" || !hexQuantity.test(value.timestamp)
    || typeof value.hash !== "string" || !blockHash.test(value.hash)) throw new Error("Invalid channel block header");
  return { number: value.number, timestamp: BigInt(value.timestamp), hash: value.hash.toLowerCase() as Hex };
}

function domain(chainId: number, verifyingContract: Address) {
  return { name: "MentalPokerChannel", version: "1", chainId, verifyingContract };
}

function directChannelId(chainId: number, escrow: Address, terms: ChannelTerms) {
  return keccak256(encodeAbiParameters(
    [{ type: "uint256" }, { type: "address" }, termsParameter],
    [BigInt(chainId), escrow, terms]
  ));
}

export function channelConsent(chainId: number, escrow: Address, terms: ChannelTerms, sessionKeys: Seats<Address>) {
  return {
    domain: domain(chainId, escrow),
    primaryType: "ChannelConsent",
    types: { ChannelConsent: consentFields },
    message: { channelId: directChannelId(chainId, escrow, terms), ...consentMessage(terms, sessionKeys) }
  } as const;
}

function consentMessage({ players, stake, openUntil, playUntil }: ChannelTerms, sessionKeys: Seats<Address>) {
  return { players, stake, openUntil, playUntil, sessionKeys };
}

export function prefundedChannelConsent(chainId: number, escrow: Address, terms: ChannelTerms, sessionKeys: Seats<Address>) {
  const channelId = keccak256(encodeAbiParameters(
    [{ type: "bytes32" }, { type: "bytes32" }], [prefundedConsentType, directChannelId(chainId, escrow, terms)]
  ));
  return {
    domain: domain(chainId, escrow),
    primaryType: "PrefundedChannelConsent",
    types: { PrefundedChannelConsent: consentFields },
    message: { channelId, ...consentMessage(terms, sessionKeys) }
  } as const;
}

export function channelCheckpoint(chainId: number, escrow: Address, channelId: Hex, checkpoint: ChannelCheckpoint) {
  return {
    domain: domain(chainId, escrow),
    primaryType: "ChannelCheckpoint",
    types: {
      ChannelCheckpoint: [
        { name: "channelId", type: "bytes32" },
        { name: "sequence", type: "uint64" },
        { name: "gameStateHash", type: "bytes32" },
        { name: "balances", type: "uint256[3]" },
        { name: "terminal", type: "bool" }
      ]
    },
    message: { channelId, ...checkpoint }
  } as const;
}

/** Prepare consent only after all three deposits belong to the same funded channel at safe and latest. */
interface ChannelConsentOptions {
  rpc: Eip1193;
  chainId: number;
  escrow: Address;
  runtimeHash: Hex;
  terms: ChannelTerms;
  sessionKeys: Seats<Address>;
  signal?: AbortSignal;
}

export async function prepareChannelConsent(options: ChannelConsentOptions) {
  const consent = channelConsent(options.chainId, options.escrow, options.terms, options.sessionKeys);
  await verifyCollateral(options, consent.message.channelId, false);
  return consent;
}

export async function preparePrefundedChannelConsent(options: ChannelConsentOptions) {
  const consent = prefundedChannelConsent(options.chainId, options.escrow, options.terms, options.sessionKeys);
  await verifyCollateral(options, consent.message.channelId, true);
  return consent;
}

async function verifyCollateral(options: ChannelConsentOptions, channelId: Hex, prefunded: boolean) {
  const { rpc, chainId, escrow, runtimeHash, terms, sessionKeys, signal } = options;
  const keys = sessionKeys.map((key) => getAddress(key));
  if (new Set(keys).size !== 3 || keys.some((key) => key === "0x0000000000000000000000000000000000000000")) {
    throw new Error("Invalid channel session keys");
  }
  const request = (method: string, params: readonly unknown[]) => rpc.request({ method, params }, { signal });
  const readHeader = async (tag: string) => header(await request("eth_getBlockByNumber", [tag, false]));
  const [network, safe, latest] = await Promise.all([
    request("eth_chainId", []), readHeader("safe"), readHeader("latest")
  ]);
  if (typeof network !== "string" || !hexQuantity.test(network) || BigInt(network) !== BigInt(chainId)
    || BigInt(safe.number) > BigInt(latest.number) || safe.timestamp > latest.timestamp
    || (safe.number === latest.number) !== (safe.hash === latest.hash)
    || (safe.hash === latest.hash && safe.timestamp !== latest.timestamp)
    || latest.timestamp >= terms.openUntil) throw new Error("Channel chain or deadline mismatch");

  const call = { to: escrow, data: encodeFunctionData({ abi: escrowAbi, functionName: "getChannel", args: [channelId] }) };
  async function readFunding(at: ReturnType<typeof header>) {
    const pin = { blockHash: at.hash, requireCanonical: true };
    const [code, response] = await Promise.all([
      request("eth_getCode", [escrow, pin]), request("eth_call", [call, pin])
    ]);
    if (code === "0x") throw new Error("Channel collateral is not ready");
    if (typeof code !== "string" || !/^0x(?:[0-9a-f]{2})+$/i.test(code)
      || keccak256(code as Hex) !== runtimeHash.toLowerCase()) throw new Error("Channel escrow identity mismatch");
    const channel = decodeFunctionResult({ abi: escrowAbi, functionName: "getChannel", data: response as Hex });
    if (prefunded) {
      if (channel.status !== 0) throw new Error("Channel already exists");
      const balances = await Promise.all(terms.players.map(async (player) => {
        const data = encodeFunctionData({ abi: escrowAbi, functionName: "availableCollateral", args: [player] });
        const balance = await request("eth_call", [{ to: escrow, data }, pin]);
        return decodeFunctionResult({ abi: escrowAbi, functionName: "availableCollateral", data: balance as Hex });
      }));
      if (balances.some((balance) => balance < terms.stake)) throw new Error("A player has insufficient collateral");
    } else if (channel.status !== 1 || channel.fundedMask !== 7 || channel.stake !== terms.stake
      || channel.playUntil !== terms.playUntil
      || channel.players.some((player, i) => getAddress(player) !== getAddress(terms.players[i]))
      || channel.balances.some((balance) => balance !== terms.stake)) throw new Error("Channel collateral is not ready");
    const canonical = await readHeader(at.number);
    if (canonical.hash !== at.hash || canonical.number !== at.number || canonical.timestamp !== at.timestamp) {
      throw new Error("Channel funding block changed");
    }
  }
  await Promise.all([readFunding(safe), ...(safe.hash === latest.hash ? [] : [readFunding(latest)])]);
  if (signal?.aborted) throw signal.reason;
}
