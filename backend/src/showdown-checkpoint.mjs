import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { RequestError } from "./admission.mjs";
import { isSupportedSeatCount } from "./match-policy.mjs";
import { MANAGED_CHECKPOINT_MODE } from "./sepolia-release.mjs";
import {
  assertLocalAnvil, assertReleaseAt, localReleaseRecordPath, loopbackAnvilProvider, readLocalRelease
} from "./local-release.mjs";

const { Wallet, utils } = createRequire(import.meta.url)("ethers");
const bytes32 = /^0x[0-9a-f]{64}$/i;
const address = /^0x[0-9a-f]{40}$/i;
const lifetimeSeconds = 15;

export const SHOWDOWN_TYPES = {
  Showdown: [
    { name: "matchId", type: "bytes32" },
    { name: "actor", type: "address" },
    { name: "nonce", type: "bytes32" },
    { name: "handId", type: "uint32" },
    { name: "seq", type: "uint32" },
    { name: "blockNumber", type: "uint64" },
    { name: "blockHash", type: "bytes32" },
    { name: "blockTimestamp", type: "uint64" },
    { name: "deadline", type: "uint64" },
    { name: "deckRoot", type: "uint256" },
    { name: "pendingMask", type: "uint16" },
    { name: "foldedMask", type: "uint16" },
    { name: "seat", type: "uint8" },
    { name: "expiresAt", type: "uint64" }
  ]
};

export function showdownDomain(release) {
  const name = release.chainId === 421614
    ? (release.checkpointMode === MANAGED_CHECKPOINT_MODE ? "MentalPokerSepoliaManagedShowdown" : "MentalPokerSepoliaShowdown")
    : "MentalPokerLocalShowdown";
  return {
    name,
    version: "1",
    chainId: release.chainId,
    verifyingContract: release.table
  };
}

export function createShowdownCheckpoint({ release, signer, readCanonical, now = () => Date.now() }) {
  assert.equal(release.chainId, 31337);
  assert.equal(signer.address, release.checkpointSigner);
  return async ({ matchId, actor, nonce }) => {
    if (typeof matchId !== "string" || !bytes32.test(matchId) ||
        typeof nonce !== "string" || !bytes32.test(nonce) ||
        typeof actor !== "string" || !address.test(actor)) {
      throw new RequestError(400, "invalid_request");
    }
    const normalizedActor = utils.getAddress(actor.toLowerCase());
    const { block, view, forfeitedMask = 0 } = await readCanonical(matchId);
    const seat = view.seats.indexOf(normalizedActor);
    const board = view.openedCards.slice(view.seatCount * 2, view.seatCount * 2 + 5);
    const deadline = view.deadline.toNumber();
    if (!isSupportedSeatCount(view.seatCount) || view.status !== 2 || view.phase !== 5 || view.street !== 3 || view.actorSeat !== 255 ||
        seat < 0 || seat >= view.seatCount || (view.pendingMask & (1 << seat)) === 0 ||
        ((view.foldedMask | forfeitedMask) & (1 << seat)) !== 0 || block.timestamp >= deadline ||
        board.length !== 5 || new Set(board).size !== 5 || board.some((card) => card < 0 || card >= 52)) {
      throw new RequestError(409, "showdown_unavailable");
    }
    const checkpoint = {
      matchId: matchId.toLowerCase(), actor: normalizedActor, nonce: nonce.toLowerCase(),
      handId: view.handId, seq: view.seq, blockNumber: block.number, blockHash: block.hash,
      blockTimestamp: block.timestamp, deadline, deckRoot: view.deckRoot.toString(),
      pendingMask: view.pendingMask, foldedMask: view.foldedMask, seat,
      expiresAt: Math.floor(now() / 1_000) + lifetimeSeconds
    };
    const signature = await signer._signTypedData(showdownDomain(release), SHOWDOWN_TYPES, checkpoint);
    return { checkpoint, signature };
  };
}

export async function configuredShowdownCheckpoint(env, { chainId, table }, directory) {
  const configPath = env.MP_LOCAL_RELEASE_FILE;
  const checkpointKey = env.MP_CHECKPOINT_PRIVATE_KEY;
  if (chainId !== 31337) {
    if (configPath !== undefined || checkpointKey !== undefined) throw new Error("Local checkpoint requires chain 31337");
    return undefined;
  }
  if ((configPath !== undefined && (!configPath || !checkpointKey)) || checkpointKey === "") {
    throw new Error("Incomplete local checkpoint configuration");
  }

  const path = configPath ?? localReleaseRecordPath(table, directory);
  let contents;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT" && configPath === undefined && checkpointKey === undefined) return undefined;
    throw error;
  }
  return localShowdownCheckpoint({
    config: JSON.parse(contents), chainId, table, privateKey: checkpointKey ?? env.MP_ISSUER_PRIVATE_KEY,
    rpcUrl: env.MP_ANVIL_RPC ?? "http://127.0.0.1:8545"
  });
}

async function localShowdownCheckpoint({ config, chainId, table, privateKey, rpcUrl }) {
  const release = readLocalRelease(config);
  assert.equal(release.chainId, chainId);
  assert.equal(release.table, utils.getAddress(table), "Checkpoint table does not match the release");
  const signer = new Wallet(privateKey);
  assert.equal(signer.address, release.checkpointSigner, "Checkpoint signer does not match the release");
  const provider = loopbackAnvilProvider(rpcUrl);
  await assertLocalAnvil(provider);
  // Refuse a stale release or a different local chain before the admission service starts.
  await assertReleaseAt(provider, release, await provider.getBlockNumber());
  const artifact = new URL("../../contracts/out/PokerTable.sol/PokerTable.json", import.meta.url);
  const { abi } = JSON.parse(await readFile(artifact, "utf8"));
  const iface = new utils.Interface(abi);

  return createShowdownCheckpoint({
    release,
    signer,
    async readCanonical(matchId) {
      // This backend is the configured trust root for an isolated Anvil.
      // Pin the call to a canonical hash and reject an intervening head change.
      const block = await provider.getBlock("latest");
      assert.ok(block?.hash && block.number >= release.deploymentBlock);
      await assertReleaseAt(provider, release, block.number);
      const readMatch = async (name) => {
        const data = iface.encodeFunctionData(name, [matchId]);
        const result = await provider.send("eth_call", [
          { to: release.table, data }, { blockHash: block.hash, requireCanonical: true }
        ]);
        return iface.decodeFunctionResult(name, result)[0];
      };
      const [view, forfeitedMask] = await Promise.all([readMatch("getMatch"), readMatch("showdownForfeitures")]);
      const latest = await provider.getBlock("latest");
      assert.equal(latest?.hash, block.hash, "Anvil head changed while checking showdown");
      return { block, view, forfeitedMask };
    }
  });
}
