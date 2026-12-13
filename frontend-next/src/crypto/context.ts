// ctx = uint256(keccak256(abi.encode(uint16 version, uint256 chainId,
//   address table, bytes32 matchId, uint32 handId, uint8 phase, uint32 seq,
//   address actor))) % Fr
import { encodeAbiParameters, keccak256, parseAbiParameters, type Hex } from "viem";
import { FR, canonicalUInt, toDecimal, type Decimal } from "./field";
import { PROTOCOL_VERSION } from "./spec";

export interface ContextParams {
  chainId: bigint | number | string;
  table: string;
  matchId: string;
  handId: bigint | number | string;
  phase: bigint | number | string;
  seq: bigint | number | string;
  actor: string;
}

const CONTEXT_TYPES = parseAbiParameters("uint16, uint256, address, bytes32, uint32, uint8, uint32, address");
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

export function normalizeAddress(value: string): `0x${string}` {
  if (!ADDRESS.test(value)) throw new TypeError("Expected a 20-byte hex address");
  return value.toLowerCase() as `0x${string}`;
}

export function normalizeBytes32(value: string): Hex {
  if (!BYTES32.test(value)) throw new TypeError("Expected a 32-byte hex value");
  return value.toLowerCase() as Hex;
}

function small(value: bigint | number | string, bits: number): number {
  return Number(canonicalUInt(typeof value === "bigint" ? value : String(value), 1n << BigInt(bits)));
}

export function contextDigest(c: ContextParams): Hex {
  const chainId = canonicalUInt(typeof c.chainId === "bigint" ? c.chainId : String(c.chainId), 1n << 256n);
  return keccak256(
    encodeAbiParameters(CONTEXT_TYPES, [
      PROTOCOL_VERSION,
      chainId,
      normalizeAddress(c.table),
      normalizeBytes32(c.matchId),
      small(c.handId, 32),
      small(c.phase, 8),
      small(c.seq, 32),
      normalizeAddress(c.actor)
    ])
  );
}

export function contextField(c: ContextParams): Decimal {
  return toDecimal(BigInt(contextDigest(c)) % FR);
}
