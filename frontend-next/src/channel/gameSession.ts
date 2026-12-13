import { decodeFunctionResult, encodeFunctionData, getAddress, keccak256, parseAbi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { gateAllows, RpcError, RpcWithdrawn, type Eip1193, type SendGate } from "../chain/rpc";
import { openIndexedDbBackend } from "../secrets/indexedDb";

let database: ReturnType<typeof openIndexedDbBackend> | undefined;
function storage() {
  return database ??= openIndexedDbBackend("mental-poker-session-keys").catch((error) => {
    database = undefined;
    throw error;
  });
}

const validKey = (value: unknown): value is Hex => typeof value === "string" && /^0x[0-9a-f]{64}$/i.test(value);
const gasBudgetAbi = parseAbi(["function gasBudgetPerPlayer() view returns (uint128)"]);
const prefundingAbi = parseAbi(["function prefundedMatchVersion() view returns (uint8)"]);

export async function readPrefundedMatch(rpc: Eip1193, relay: Address, gate: SendGate): Promise<boolean> {
  const functionName = "prefundedMatchVersion";
  const data = encodeFunctionData({ abi: prefundingAbi, functionName });
  try {
    const result = await rpc.request({ method: "eth_call", params: [{ to: relay, data }, "latest"] }, gate);
    return validKey(result) && decodeFunctionResult({ abi: prefundingAbi, functionName, data: result }) === 1;
  } catch (error) {
    if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return false;
    throw error;
  }
}

export async function readSessionGasBudget(rpc: Eip1193, relay: Address, gate: SendGate): Promise<bigint> {
  const data = encodeFunctionData({ abi: gasBudgetAbi, functionName: "gasBudgetPerPlayer" });
  let result;
  try { result = await rpc.request({ method: "eth_call", params: [{ to: relay, data }, "latest"] }, gate); }
  catch (error) {
    // The previously deployed relay has no gas budget getter.
    if (error instanceof RpcError && (error.code === 3 || /execution reverted/i.test(error.message))) return 0n;
    throw error;
  }
  if (result === "0x") return 0n;
  if (!validKey(result)) throw new Error("가스비 예산을 확인하지 못했습니다.");
  return decodeFunctionResult({ abi: gasBudgetAbi, functionName: "gasBudgetPerPlayer", data: result });
}
function storageKey(chainId: number, table: Address, matchId: Hex, player: Address) {
  return `${chainId}:${table.toLowerCase()}:${matchId.toLowerCase()}:${player.toLowerCase()}`;
}

export async function createGameSession(chainId: number, table: Address, matchId: Hex, player: Address): Promise<Address> {
  const db = await storage();
  const id = storageKey(chainId, table, matchId, player);
  const key = await db.update([id], ([present]) => {
    if (validKey(present)) return { result: present, writes: [] };
    const next = generatePrivateKey();
    return { result: next, writes: [[id, next]] };
  });
  return privateKeyToAccount(key).address;
}

export async function eraseGameSession(chainId: number, table: Address, matchId: Hex, player: Address): Promise<void> {
  await (await storage()).delete(storageKey(chainId, table, matchId, player));
}

export async function gameSessionSigner(chainId: number, table: Address, matchId: Hex, player: Address) {
  const key = await (await storage()).get(storageKey(chainId, table, matchId, player));
  if (!validKey(key)) throw new Error("이 매치를 승인한 브라우저에서 계속해 주세요.");
  return privateKeyToAccount(key);
}

export async function signGameSessionAction(options: {
  chainId: number; relay: Address; table: Address; matchId: Hex; signingMatch?: Hex;
  player: Address; data: Hex; gate: SendGate;
}): Promise<Hex> {
  const { chainId, relay, table, matchId, player, data, gate } = options;
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  const signer = await gameSessionSigner(chainId, table, options.signingMatch ?? matchId, player);
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  const signature = await signer.signTypedData({
    domain: { name: "MentalPokerSession", version: "1", chainId, verifyingContract: getAddress(relay) },
    primaryType: "PokerAction",
    types: { PokerAction: [
      { name: "table", type: "address" }, { name: "matchId", type: "bytes32" },
      { name: "player", type: "address" }, { name: "callHash", type: "bytes32" }
    ] },
    message: { table, matchId, player, callHash: keccak256(data) }
  });
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  return signature;
}

export async function submitGameSession(options: Parameters<typeof signGameSessionAction>[0] & { api: string }): Promise<Hex> {
  const signature = await signGameSessionAction(options);
  return submitRelay(options.api, "play", { player: options.player, action: options.data, signature }, options.gate);
}

export type GameRecoveryState = "idle" | "recovering" | "blocked" | "checking";
const recoveryStages = ["opening", "keys", "shuffle", "cards", "betting", "showdown", "timeout", "settlement", "transaction"] as const;
export type RecoveryStage = typeof recoveryStages[number];
type RecoveryAnchor = { block: number; hash: Hex };
export interface RecoveryProgress {
  revision: string;
  total: number;
  stage: RecoveryStage;
  base: RecoveryAnchor | null;
  frames: (RecoveryAnchor & { stage: RecoveryStage })[];
}
export interface GameRecoveryStatus {
  state: Exclude<GameRecoveryState, "checking">;
  tracked: boolean;
  reason?: "history_changed" | "action_unavailable";
  anchor?: RecoveryAnchor;
  progress?: RecoveryProgress;
}
function isRecoveryAnchor(value: unknown): value is RecoveryAnchor {
  if (!value || typeof value !== "object") return false;
  return "block" in value && typeof value.block === "number" && Number.isSafeInteger(value.block) &&
    value.block >= 0 && "hash" in value && validKey(value.hash);
}
const isRecoveryStage = (value: unknown): value is RecoveryStage =>
  recoveryStages.some((stage) => stage === value);

async function gameRequest(api: string, endpoint: string, body: object, gate: SendGate): Promise<Response> {
  if (!gateAllows(gate)) throw new RpcWithdrawn();
  const timeout = AbortSignal.timeout(endpoint === "recovery" ? 5_000 : 25_000);
  return fetch(`${api}/v1/game/${endpoint}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, credentials: "omit", redirect: "error",
    body: JSON.stringify(body), signal: gate.signal ? AbortSignal.any([gate.signal, timeout]) : timeout
  });
}

export async function readGameRecovery(api: string, matchId: Hex, gate: SendGate): Promise<GameRecoveryStatus | undefined> {
  const response = await gameRequest(api, "recovery", { matchId }, gate);
  if (!response.ok) return;
  const status = await response.json();
  if (!["idle", "recovering", "blocked"].includes(status?.state) || typeof status.tracked !== "boolean") return;
  const anchor = status.anchor;
  if (anchor && !isRecoveryAnchor(anchor)) return;
  const progress = status.progress;
  const visual = progress && typeof progress.revision === "string" && Number.isSafeInteger(progress.total) && progress.total > 0 &&
    isRecoveryStage(progress.stage) && (progress.base === null || isRecoveryAnchor(progress.base)) &&
    Array.isArray(progress.frames) && progress.frames.length <= progress.total &&
    progress.frames.every((frame: unknown) => isRecoveryAnchor(frame) && "stage" in frame && isRecoveryStage(frame.stage));
  return { state: status.state, tracked: status.tracked,
    ...(status.reason === "history_changed" || status.reason === "action_unavailable" ? { reason: status.reason } : {}),
    ...(anchor ? { anchor } : {}),
    ...(visual ? { progress } : {}) };
}

export async function submitRelay(api: string, endpoint: "play" | "finalize" | "finalize-close", body: object, gate: SendGate): Promise<Hex> {
  const response = await gameRequest(api, endpoint, body, gate);
  const data = await response.json();
  if (data.error === "game_recovering") throw new Error("게임을 복구하고 있어요. 잠시 기다려 주세요.");
  if (!response.ok || !validKey(data.transactionHash)) throw new Error("중계 서비스에서 거래를 확인하지 못했습니다.");
  return data.transactionHash;
}
