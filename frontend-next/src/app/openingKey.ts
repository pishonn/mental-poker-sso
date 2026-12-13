import { encodeAbiParameters, encodeFunctionData, keccak256, type Address, type Hex } from "viem";
import { PHASE } from "../chain/matchView";
import { gateAllows, RpcWithdrawn, type SendGate } from "../chain/rpc";
import { TABLE_ABI } from "../chain/tableAbi";
import { signGameSessionAction } from "../channel/gameSession";
import { contextField } from "../crypto/context";
import { expectedKeySignals, signalsEqual } from "../crypto/statements";
import { prepareMatchKey } from "../secrets/matchKey";
import { VAULT_DEADLINE_MS, withDeadline } from "../util/deadline";
import type { AppServices } from "./services";

export type OpeningRegistration = { registration: Hex; registrationSignature: Hex };

export function proposedMatchId(table: Address, proposalId: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [table, proposalId]));
}

export async function prepareOpeningRegistration(services: AppServices, player: Address, matchId: Hex, gate: SendGate): Promise<Hex> {
  const { reader, deployment, prover } = services;
  const [math, vault] = await Promise.all([services.math(), services.vault()]);
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  const scope = { chainId: deployment.chainId, contract: reader.table, matchId, wallet: player };
  const key = await withDeadline(prepareMatchKey({ vault, scope, publicKey: (secret) => math.publicKey(secret) }),
    services.vaultDeadlineMs ?? VAULT_DEADLINE_MS, gate.signal);
  if (key.status !== "ready" || !gateAllows(gate)) throw new Error("이 매치의 게임 키를 준비할 수 없습니다.");
  const ctx = contextField({ chainId: deployment.chainId, table: reader.table, matchId, handId: 0, phase: PHASE.KeyReg, seq: 1, actor: player });
  const proof = await prover.prove({ circuit: "keyOwnership", ctx, secret: key.secret }, { signal: gate.signal });
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  if (!signalsEqual(proof.publicSignals, expectedKeySignals(math, { ctx, pk: key.publicKey }))) {
    throw new Error("게임 키 증명이 이 매치와 일치하지 않습니다.");
  }
  return encodeFunctionData({ abi: TABLE_ABI, functionName: "registerKey",
    args: [matchId, 1, [BigInt(key.publicKey[0]), BigInt(key.publicKey[1])], proof.calldata] });
}

export async function signOpeningRegistration(services: AppServices, relay: Address, player: Address, matchId: Hex,
  registration: Hex, gate: SendGate): Promise<OpeningRegistration> {
  const registrationSignature = await signGameSessionAction({
    chainId: services.deployment.chainId, table: services.reader.table, relay, matchId, player, data: registration, gate
  });
  return { registration, registrationSignature };
}
