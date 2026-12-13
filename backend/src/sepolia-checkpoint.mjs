// Explicitly trusted Sepolia demonstration policy. The signer attests to two
// snapshots supplied by the configured Nitro node or solo managed provider.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { RequestError } from "./admission.mjs";
import { SHOWDOWN_TYPES, showdownDomain } from "./showdown-checkpoint.mjs";
import { CHECKPOINT_MODE, MANAGED_CHECKPOINT_MODE, CLOCK_SKEW, MAX_HEAD_AGE, MAX_SAFE_AGE, SHOWDOWN_MARGIN, admissionValidationMode, assertPinned, isDirectShowdownMode, validationProviderForRelease, verifyPublicNode } from "./sepolia-release.mjs";
import { isSupportedSeatCount } from "./match-policy.mjs";
const { Wallet, Contract, utils } = createRequire(import.meta.url)("ethers");
const bytes32 = /^0x[0-9a-f]{64}$/i;
const address = /^0x[0-9a-f]{40}$/i;
const lifetime = 15;
const unavailable = () => new RequestError(409, "showdown_unavailable");
const has = (mask, seat) => (mask & (1 << seat)) !== 0;
function eligible({ block, view, forfeitedMask }, actor) {
  const n = view.seatCount;
  const seats = view.seats.map((seat) => utils.getAddress(seat));
  const seat = seats.indexOf(actor), board = view.openedCards.slice(2 * n, 2 * n + 5);
  const deadline = view.deadline.toNumber();
  if (!isSupportedSeatCount(n) || seats.length !== n || new Set(seats).size !== n || view.status !== 2 || view.phase !== 5 ||
      view.street !== 3 || view.actorSeat !== 255 || seat < 0 || !has(view.pendingMask, seat) || has(view.foldedMask | forfeitedMask, seat) ||
      block.timestamp >= deadline || board.length !== 5 || new Set(board).size !== 5 || board.some((c) => c < 0 || c >= 52)) throw unavailable();
  return { seat, board, seats, deadline, deckRoot: view.deckRoot.toString(), handId: view.handId, seq: view.seq, foldedMask: view.foldedMask };
}
export function createSepoliaShowdownCheckpoint({ release, signer, readCanonical, now = () => Date.now() }) {
  assert.equal(release.chainId, 421614);
  assert.ok(release.checkpointMode === CHECKPOINT_MODE || release.checkpointMode === MANAGED_CHECKPOINT_MODE);
  assert.equal(signer.address, release.checkpointSigner);
  return async ({ matchId, actor, nonce }) => {
    if (typeof matchId !== "string" || !bytes32.test(matchId) || typeof nonce !== "string" || !bytes32.test(nonce) ||
        typeof actor !== "string" || !address.test(actor)) throw new RequestError(400, "invalid_request");
    const normalizedActor = utils.getAddress(actor.toLowerCase());
    const { safe, latest } = await readCanonical(matchId);
    const time = Math.floor(now() / 1000);
    // No optimistic/log-only authorisation. A safe snapshot must have reached
    // this same showdown. Other players may already have revealed in latest,
    // so latest.pendingMask can be a subset of safe.pendingMask.
    if (safe.block.number > latest.block.number || safe.block.timestamp > latest.block.timestamp ||
        safe.block.timestamp < time - MAX_SAFE_AGE || latest.block.timestamp < time - MAX_HEAD_AGE || latest.block.timestamp > time + CLOCK_SKEW) throw unavailable();
    const eligibleSafe = eligible(safe, normalizedActor), eligibleLatest = eligible(latest, normalizedActor);
    if (JSON.stringify(eligibleSafe) !== JSON.stringify(eligibleLatest) || (latest.view.pendingMask & ~safe.view.pendingMask) !== 0 ||
        eligibleLatest.deadline - Math.max(time, latest.block.timestamp) < SHOWDOWN_MARGIN) throw unavailable();
    const checkpoint = { matchId: matchId.toLowerCase(), actor: normalizedActor, nonce: nonce.toLowerCase(),
      handId: eligibleLatest.handId, seq: eligibleLatest.seq, blockNumber: latest.block.number, blockHash: latest.block.hash,
      blockTimestamp: latest.block.timestamp, deadline: eligibleLatest.deadline, deckRoot: eligibleLatest.deckRoot,
      pendingMask: latest.view.pendingMask, foldedMask: eligibleLatest.foldedMask, seat: eligibleLatest.seat, expiresAt: time + lifetime };
    const signature = await signer._signTypedData(showdownDomain(release), SHOWDOWN_TYPES, checkpoint);
    // If signing took too long, never return the stale signature.
    if (Math.floor(now() / 1000) >= checkpoint.expiresAt - 2) throw unavailable();
    return { checkpoint, signature };
  };
}
export async function configuredSepoliaAuthority(env, release, browserRpcUrl) {
  const issuer = new Wallet(env.MP_ISSUER_PRIVATE_KEY);
  assert.equal(issuer.address, release.issuer);
  const signer = isDirectShowdownMode(release.checkpointMode) ? undefined : new Wallet(env.MP_CHECKPOINT_PRIVATE_KEY);
  if (signer) {
    assert.equal(signer.address, release.checkpointSigner);
    assert.notEqual(signer.address, issuer.address);
  }
  const provider = validationProviderForRelease(env, release, browserRpcUrl);
  const mode = admissionValidationMode(env, release);
  async function readHealth() {
    try { return await verifyPublicNode({ provider, release, mode }); }
    catch { throw new RequestError(503, "validation_node_unavailable"); }
  }
  const initial = await readHealth();
  const { abi } = JSON.parse(await readFile(new URL("../../contracts/out/PokerTable.sol/PokerTable.json", import.meta.url), "utf8"));
  const table = new Contract(release.table, abi, provider);
  // Share concurrent provider checks while keeping each new check fresh.
  let pendingHealth;
  function health() {
    if (mode === CHECKPOINT_MODE) return readHealth();
    return pendingHealth ??= readHealth().finally(() => { pendingHealth = undefined; });
  }
  const checkpoint = signer && createSepoliaShowdownCheckpoint({ release, signer, async readCanonical(matchId) {
    const { safe, latest } = await health();
    const snapshot = async (block) => {
      const [view, forfeitedMask] = await Promise.all([table.getMatch(matchId, { blockTag: block.number }), table.showdownForfeitures(matchId, { blockTag: block.number })]);
      return { block, view, forfeitedMask };
    };
    const [safeState, latestState] = await Promise.all([snapshot(safe), snapshot(latest)]);
    // Pin both block identities again after eth_call; a concurrent reorg
    // results in no signature. New unrelated blocks do not invalidate a
    // still-canonical snapshot (short lifetime bounds the remaining race).
    try { await assertPinned(provider, safe, latest); } catch { throw unavailable(); }
    return { safe: safeState, latest: latestState };
  } });
  return { checkpoint, stakePolicy: initial.stakePolicy, beforeAdmission: async () => { await health(); },
    status: async () => {
      const { safe, latest } = await health();
      return { chainId: 421614, table: release.table.toLowerCase(), ...(signer && { checkpointSigner: signer.address.toLowerCase() }),
        checkpointMode: release.checkpointMode, manifestSha256: release.manifestSha256,
        safeTimestamp: safe.timestamp, latestTimestamp: latest.timestamp };
    } };
}
