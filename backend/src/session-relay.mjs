import { createRequire } from "node:module";
import { RequestError } from "./admission.mjs";
import { gameRecovery } from "./game-recovery.mjs";
import { recoveryChain } from "./game-recovery-chain.mjs";
import { managedSessionRelay } from "./managed-session-relay.mjs";

const { Contract, Wallet, constants, providers, utils } = createRequire(import.meta.url)("ethers");
const relayAbi = [
  "function openMatch(address table,bytes32 proposalId,address[] players,uint256[] maxWeis,uint64 expiresAt,address[] keys,bytes[] consents,bytes issuerSignature) returns (bytes32)",
  "function openBudgetMatch(address table,bytes32 proposalId,address[] players,uint256[] maxWeis,uint64 expiresAt,uint128 gasCap,address[] keys,bytes[] consents,bytes issuerSignature) returns (bytes32)",
  "function gasBudgetPerPlayer() view returns (uint128)",
  "function showdownLockVersion() view returns (uint8)",
  "function seriesVersion() view returns (uint8)",
  "function prefundedMatchVersion() view returns (uint8)",
  "function certifiedFundingVersion() view returns (uint8)",
  "function batchKeyRegistrationVersion() view returns (uint8)",
  "function foldHandoffVersion() view returns (uint8)",
  "function foldBlock(address table,bytes32 matchId,address player) view returns (uint256)",
  "event FoldAuthorized(address indexed table,bytes32 indexed matchId,address indexed player,bytes action,bytes signature)",
  "function fundingTicket(address table,address owner,uint64 number) view returns (uint64 serial,uint128 amount,uint64 exitAt)",
  "function openCertifiedMatch(address table,bytes32 salt,uint64[3] numbers,address[] players,uint256[] maxWeis,uint64 expiresAt,address[] keys,bytes[] consents,bytes issuerSignature) returns (bytes32)",
  "function openCertifiedMatchWithKeys(address table,bytes32 salt,uint64[3] numbers,address[] players,uint256[] maxWeis,uint64 expiresAt,address[] keys,bytes[] consents,bytes issuerSignature,bytes[3] registrations,bytes[3] signatures) returns (bytes32)",
  "function openCertifiedMatchWithHandoffs(address table,bytes32 salt,uint64[3] numbers,address[] players,uint256[] maxWeis,uint64 expiresAt,address[] keys,bytes[] consents,bytes issuerSignature,bytes[3] registrations,bytes[3] signatures,tuple(bytes32 previous,bytes fold,bytes signature)[3] handoffs) returns (bytes32)",
  "function checkOpeningKey(address table,bytes32 id,address player,bytes registration) view returns (bool)",
  "function reserveMatch(address table,bytes32 proposalId,address[] players,uint256[] maxWeis,uint64 expiresAt,tuple(bytes32 nonce,uint64 expiresAt,bytes signature)[3] permits,bytes issuerSignature)",
  "function releaseMatch(address table,bytes32 proposalId)",
  "function sessionKey(address table,bytes32 matchId,address player) view returns (address)",
  "function certifyShowdown(address table,bytes32 matchId,bytes checkpoint,bytes[3] signatures)",
  "function openNextHand(address table,bytes32 root,uint256[3] balances,bytes[3] signatures) returns (bytes32)",
  "function restoreNextShowdown(address table,bytes32 root,uint256[3] balances,bytes[3] continuation,bytes checkpoint,bytes[3] signatures)",
  "function relay(address table,address player,bytes action,bytes signature) returns (bytes)",
  "function finalize(address table,bytes32 id,uint32 seq,bool timeout)"
];
const betSelector = utils.id("act(bytes32,uint32,uint8,uint256)").slice(0, 10);
const recoveryActions = new Map([
  [betSelector, "betting"],
  [utils.id("registerKey(bytes32,uint32,uint256[2],bytes)").slice(0, 10), "keys"],
  [utils.id("submitShuffle(bytes32,uint32,uint256[208],bytes)").slice(0, 10), "shuffle"],
  [utils.id("postShares(bytes32,uint32,(uint8,uint256[4],uint256[2],bytes)[])").slice(0, 10), "cards"],
  [utils.id("reveal(bytes32,uint32,(uint8,uint256[4],uint256[2],bytes)[])").slice(0, 10), "showdown"]
]);
const abiTrue = "0x" + "0".repeat(63) + "1";

export async function configuredSessionRelay({ provider, chainId, table, expected, env, storePath }) {
  const contract = new Contract(table, [
    "function sessionRelay() view returns (address)", "function issuer() view returns (address)",
    "function seriesState(bytes32 root) view returns (bytes32 current,bool closed,uint256[3] balances)",
    "function seriesRoot(bytes32 id) view returns (bytes32)",
    "function showdownState(bytes32 id) view returns (bytes32 checkpoint,uint64 availableAt)",
    "function bettingMatch(address player) view returns (bytes32)",
    "function getMatch(bytes32) view returns (tuple(uint8 status,uint16 rulesId,uint8 policyId,uint8 seatCount,uint64 epoch,uint256 stakeWei,address[] seats,uint16 fundedMask,uint32 handId,uint8 phase,uint32 seq,uint64 deadline,uint16 pendingMask,uint16 foldedMask))",
    "function preparedFunding(bytes32) view returns (bytes32 roster,uint64 expiresAt)"
  ], provider);
  let address;
  if (chainId === 421614 && !expected) return undefined;
  try { address = await contract.sessionRelay(); }
  catch (error) { if (error.code === "CALL_EXCEPTION") return undefined; throw error; }
  if (address === constants.AddressZero || ![31337, 421614].includes(chainId)) throw new Error("Invalid session relay");
  if (expected && (address.toLowerCase() !== expected.address.toLowerCase()
    || utils.keccak256(await provider.getCode(address)) !== expected.runtimeKeccak256)) throw new Error("Session relay identity mismatch");
  const gasCap = await new Contract(address, relayAbi, provider).gasBudgetPerPlayer().then((value) => value.toBigInt(), (error) => {
    if (error.code === "CALL_EXCEPTION") return 0n;
    throw error;
  });
  let managed;
  let writer = provider;
  if (chainId === 421614 && env.MP_MANAGED_RELAY_URL) {
    try { managed = await managedSessionRelay({ env, chainId }); }
    catch { throw new RequestError(503, "managed_relayer_unavailable"); }
  }
  let signer;
  if (chainId === 31337) signer = provider.getSigner(8);
  else if (!managed) {
    if (!/^0x[0-9a-f]{64}$/i.test(env.MP_SESSION_RELAY_PRIVATE_KEY ?? "")) throw new RequestError(503, "local_relayer_invalid");
    if (env.MP_SESSION_RELAY_RPC) {
      if (!/^https:\/\//.test(env.MP_SESSION_RELAY_RPC)) throw new RequestError(503, "local_relayer_invalid");
      writer = new providers.StaticJsonRpcProvider(env.MP_SESSION_RELAY_RPC, chainId);
    }
    try { signer = new Wallet(env.MP_SESSION_RELAY_PRIVATE_KEY, writer); }
    catch { throw new RequestError(503, "local_relayer_invalid"); }
  }
  const payer = managed?.address ?? await signer.getAddress();
  if (payer.toLowerCase() === (await contract.issuer()).toLowerCase()) {
    throw new RequestError(503, managed ? "managed_relayer_unavailable" : "local_relayer_invalid");
  }
  if (Number(await writer.send("eth_chainId", [])) !== chainId) throw new Error("Session relay chain mismatch");
  if (chainId === 421614 && (await writer.getBalance(payer)).isZero()) {
    throw new RequestError(503, managed ? "managed_relayer_unfunded" : "local_relayer_unfunded");
  }
  const relay = new Contract(address, relayAbi, signer ?? writer);
  const closeTable = new Contract(table, ["function finalizeClose(bytes32 id)"], signer ?? writer);
  const from = managed ? { from: payer } : {};
  const lockEnabled = await relay.showdownLockVersion().then((version) => version === 1, (e) => {
    if (e.code === "CALL_EXCEPTION") return false;
    throw e;
  });
  const seriesEnabled = lockEnabled && await relay.seriesVersion().then((version) => version === 1, (error) => {
    if (error.code === "CALL_EXCEPTION") return false;
    throw error;
  });
  const prefunded = await relay.prefundedMatchVersion().then((version) => version === 1, (error) => {
    if (error.code === "CALL_EXCEPTION") return false;
    throw error;
  });
  const certified = await relay.certifiedFundingVersion().then((version) => version === 1, (error) => {
    if (error.code === "CALL_EXCEPTION") return false;
    throw error;
  });
  const batchKeys = certified && await relay.batchKeyRegistrationVersion().then((version) => version === 1, (error) => {
    if (error.code === "CALL_EXCEPTION") return false;
    throw error;
  });
  const foldHandoff = batchKeys && await relay.foldHandoffVersion().then((version) => version === 1, (error) => {
    if (error.code === "CALL_EXCEPTION") return false;
    throw error;
  });
  const matchId = (proposalId) => utils.keccak256(utils.defaultAbiCoder.encode(["address", "bytes32"], [table, proposalId]));
  const lockDomain = { name: "MentalPokerSession", version: "1", chainId, verifyingContract: address };
  const actionTypes = { PokerAction: [
    { name: "table", type: "address" }, { name: "matchId", type: "bytes32" },
    { name: "player", type: "address" }, { name: "callHash", type: "bytes32" }
  ] };
  const lockTypes = { LockShowdown: [
    { name: "table", type: "address" }, { name: "matchId", type: "bytes32" }, { name: "checkpoint", type: "bytes32" }
  ] };
  const lockVotes = new Map();
  const showdownJobs = new Map();
  const continuationVotes = new Map();
  const hash = /^0x[0-9a-f]{64}$/i;
  const sig = /^0x[0-9a-f]{130}$/i;
  // The fixed-size ABI snapshot contains 30 words.
  const encodedCheckpoint = /^0x[0-9a-f]{1920}$/i;
  const continuationTypes = { ContinueSeries: [
    { name: "table", type: "address" }, { name: "root", type: "bytes32" }, { name: "balances", type: "bytes32" }
  ] };
  const triple = (values, valid) => Array.isArray(values) && values.length === 3 && values.every(valid);
  const balance = (value) => typeof value === "string" && /^\d{1,40}$/.test(value) && BigInt(value) < 1n << 130n;
  const signaturesOf = (values) => triple(values, (value) => typeof value === "string" && sig.test(value));
  const continuationHash = (balances) => utils.keccak256(utils.defaultAbiCoder.encode(["uint256[3]"], [balances]));
  let queue = Promise.resolve();
  let pending = 0;
  const submissions = new Map();
  const nextId = (id) => utils.keccak256(utils.defaultAbiCoder.encode(["bytes32", "uint8"], [id, 2]));
  const playResult = (action) => (result) =>
    action.slice(0, 10).toLowerCase() === betSelector ? result === "0x" : result === abiTrue;

  function serialize(run) {
    const result = queue.then(run);
    queue = result.catch(() => {});
    return result;
  }

  async function prepareTransaction(method, args, verify, key, { anchor, prepare } = {}) {
    const target = method === "finalizeClose" ? closeTable : relay;
    const fees = {};
    let simulationPrice;
    if (chainId === 421614) {
      const price = (await writer.getGasPrice()).mul(2);
      if (price.gt(utils.parseUnits("0.5", "gwei"))) throw new RequestError(503, "session_relay_unavailable");
      fees.maxFeePerGas = simulationPrice = price;
      fees.maxPriorityFeePerGas = 0;
    } else if (gasCap) {
      fees.gasPrice = simulationPrice = utils.parseUnits("0.05", "gwei");
    }
    const simulation = { ...from, ...(simulationPrice && { gasPrice: simulationPrice }) };
    const estimate = await target.estimateGas[method](...args, simulation).catch(() => undefined);
    if (!estimate || estimate.gt(19_000_000)) throw new RequestError(409, "session_action_refused");
    const gasLimit = estimate.mul(125).div(100);
    const pinned = anchor ?? await prepare?.();
    const result = await target.callStatic[method](...args, {
      gasLimit, ...simulation, ...(pinned && { blockTag: pinned.blockTag })
    }).catch(() => undefined);
    if (result === undefined || !verify(result)) throw new RequestError(409, "session_action_refused");
    return {
      anchor: pinned,
      async send() {
        if (pinned && await canonicalHash(pinned.block) !== pinned.hash) throw new RequestError(503, "session_relay_unavailable");
        if (managed) return managed.send({
          to: target.address, data: target.interface.encodeFunctionData(method, args), gasLimit: gasLimit.toNumber(),
          fee: fees.maxFeePerGas.toNumber(), key: utils.id(`${chainId}:${target.address}:${method}:${key}`)
        });
        return (await target[method](...args, { gasLimit, ...fees })).hash;
      }
    };
  }

  const recoveryRpc = recoveryChain({ rpc: writer, table, relay: address, seriesEnabled, lockEnabled, prefunded, local: chainId === 31337 });
  const journal = storePath && gameRecovery({
    filename: `${storePath}.${chainId}.${table.toLowerCase()}.game-recovery.sqlite`,
    chain: recoveryRpc, inspect: recoveryRpc.inspect, serialize,
    refused: (error) => error instanceof RequestError && error.code === "session_action_refused",
    describe({ method, args, timeout }) {
      if (method === "relay") {
        const [, , action] = relay.interface.decodeFunctionData("relay", args);
        return recoveryActions.get(action.slice(0, 10)) ?? "transaction";
      }
      if (method === "certifyShowdown" || method === "restoreNextShowdown") return "showdown";
      if (method === "finalize" || method === "finalizeClose") return timeout ? "timeout" : "settlement";
      if (method === "releaseMatch") return "settlement";
      return "opening";
    },
    async broadcast({ method, args, key, id, prepare, anchor, replayKey = 0 }) {
      // Store the ABI calldata, including signatures and proofs, in a portable
      // form. Decoding it also restores every uint without JS number rounding.
      const target = method === "finalizeClose" ? closeTable : relay;
      const values = target.interface.decodeFunctionData(method, args);
      const verify = method === "relay" ? playResult(values[2]) :
        method.startsWith("open") && method !== "openNextHand" ? (result) => result === id : () => true;
      const tx = await prepareTransaction(method, values, verify, `recovery:${key}:${replayKey}`, { prepare, anchor });
      return prepare ? tx : tx.send();
    }
  });

  const roots = new Map();
  async function recoveryRoot(id) {
    if (!seriesEnabled) return id;
    const known = roots.get(id);
    if (known) return known;
    const root = await contract.seriesRoot(id);
    if (root !== constants.HashZero) {
      roots.set(id, root);
      return root;
    }
    return journal?.rootOf(id) ?? id;
  }

  function submitGame(method, args, key, id, verify, extra = {}) {
    if (!journal) return submit(method, args, key, verify);
    if (pending >= 8) throw new RequestError(429, "too_many_requests");
    pending++;
    return serialize(async () => {
      const target = method === "finalizeClose" ? closeTable : relay;
      const root = extra.open ? id : await recoveryRoot(id);
      return journal.submit({
        method, args: target.interface.encodeFunctionData(method, args), key, id: root, target: id,
        timeout: method === "finalize" && args[3] === true, dependencies: extra.dependencies
      }, extra.open, extra.child);
    }).catch((error) => {
      if (error instanceof RequestError) throw error;
      throw new RequestError(503, "session_relay_unavailable");
    }).finally(() => { pending--; });
  }

  // A provider's polling getters may wait for a block it already emitted
  // even after a rollback removed that height. Read the current chain once.
  async function canonicalHash(number) {
    return (await writer.send("eth_getBlockByNumber", [utils.hexValue(number), false]))?.hash;
  }

  async function recoverableFold(wallet) {
    const latest = await provider.send("eth_getBlockByNumber", ["latest", false]);
    if (!hash.test(latest?.hash ?? "")) throw new Error("Missing chain head");
    const blockTag = latest.number;
    const previous = await contract.bettingMatch(wallet, { blockTag });
    if (previous === constants.HashZero) return;
    const match = await contract.getMatch(previous, { blockTag });
    const seat = match.seats.indexOf(wallet);
    if (seat < 0 || !(match.foldedMask & (1 << seat))) return;
    const recorded = await relay.foldBlock(table, previous, wallet, { blockTag });
    let handoff;
    if (!recorded.isZero()) {
      const filter = relay.filters.FoldAuthorized(table, previous, wallet);
      const logs = await relay.queryFilter(filter, recorded.toNumber(), recorded.toNumber());
      if (logs.length !== 1) throw new Error("Fold authorization unavailable");
      const { action, signature } = logs[0].args;
      handoff = { previous, fold: action, signature };
    } else {
      // A direct wallet fold or automatic timeout has no signed move to replay.
      const safe = chainId === 31337 ? latest : await provider.send("eth_getBlockByNumber", ["safe", false]);
      if (!hash.test(safe?.hash ?? "")) throw new Error("Missing safe head");
      const anchor = await contract.getMatch(previous, { blockTag: safe.number });
      if (anchor.seats[seat] !== wallet || !(anchor.foldedMask & (1 << seat))) return;
      if (await canonicalHash(safe.number) !== safe.hash) throw new Error("Safe block changed");
      handoff = { previous, fold: "0x", signature: "0x" };
    }
    if (await canonicalHash(blockTag) !== latest.hash) throw new Error("Fold observation changed");
    return handoff;
  }

  async function submit(method, args, key, verify = () => true, orphanedHash) {
    const now = Date.now();
    for (const [id, item] of submissions) {
      if (item.until < now && !showdownJobs.has(id)) submissions.delete(id);
    }
    const previous = submissions.get(key);
    if (previous) {
      if (previous.mined) {
        if (await canonicalHash(previous.mined.blockNumber) === previous.mined.blockHash) return previous.promise;
      } else {
        if (!previous.sent || now - previous.sent.at < 6000) return previous.promise;
        const receipt = await writer.send("eth_getTransactionReceipt", [previous.sent.hash]);
        if (receipt?.status === "0x1" && await canonicalHash(receipt.blockNumber) === receipt.blockHash) {
          return previous.promise;
        }
        const observed = await writer.send("eth_getTransactionByHash", [previous.sent.hash]);
        if (!receipt && observed && !observed.blockHash) return previous.promise;
      }
      if (submissions.get(key) === previous) submissions.delete(key);
      return submit(method, args, key, verify, previous.sent?.hash);
    }
    if (pending >= 8) throw new RequestError(429, "too_many_requests");
    pending++;
    const promise = serialize(async () => {
      const plan = await prepareTransaction(method, args, verify, orphanedHash ? `${key}:${orphanedHash}` : key);
      const tx = { hash: await plan.send() };
      const sent = submissions.get(key);
      if (sent?.promise === promise) sent.sent = { hash: tx.hash, at: Date.now() };
      // Polling by browsers determines the outcome. Drop reverted entries so a later legal retry can proceed.
      void writer.waitForTransaction(tx.hash, 1, 120_000).then((receipt) => {
        const stored = submissions.get(key);
        if (stored?.promise !== promise || !receipt) return;
        if (receipt.status === 0) submissions.delete(key);
        else stored.mined = { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash };
      }, () => {});
      return tx.hash;
    }).catch((error) => {
      if (submissions.get(key)?.promise === promise) submissions.delete(key);
      if (error instanceof RequestError) throw error;
      throw new RequestError(503, "session_relay_unavailable");
    }).finally(() => { pending--; });
    submissions.set(key, { promise, until: now + 90_000 });
    return promise;
  }

  const showdownKey = (id, checkpoint) => `showdown:${id.toLowerCase()}:${utils.keccak256(checkpoint)}`;

  function submitShowdown(id, checkpoint, signatures) {
    return submitGame("certifyShowdown", [table, id, checkpoint, signatures], showdownKey(id, checkpoint), id);
  }

  function watchShowdown(id, checkpoint, signatures, expires = Date.now() + 3_600_000) {
    const key = showdownKey(id, checkpoint);
    if (showdownJobs.has(key) || showdownJobs.size >= 512) return;
    const job = { timer: undefined };
    showdownJobs.set(key, job);

    async function check() {
      if (Date.now() >= expires) {
        showdownJobs.delete(key);
        return;
      }
      let interval = 4_000;
      try {
        const [registered] = await contract.showdownState(id);
        if (showdownJobs.get(key) !== job) return;
        if (registered === constants.HashZero) {
          // Share the receipt cache with browser requests. A pending transaction
          // keeps its slot, while a dropped, reverted or orphaned one can retry.
          await submitShowdown(id, checkpoint, signatures);
        } else {
          interval = 12_000;
          const tag = chainId === 31337 ? "latest" : "safe";
          const head = await provider.send("eth_getBlockByNumber", [tag, false]);
          if (hash.test(head?.hash ?? "") && /^0x[0-9a-f]+$/i.test(head.number ?? "")) {
            const [safeCheckpoint] = await contract.showdownState(id, { blockTag: head.number });
            const pinned = await provider.send("eth_getBlockByNumber", [head.number, false]);
            if (safeCheckpoint === registered && pinned?.hash === head.hash) showdownJobs.delete(key);
          }
        }
      } catch {
        // A failed RPC read or submission can be retried with the same signatures.
      } finally {
        if (showdownJobs.get(key) === job) job.timer = setTimeout(check, interval).unref();
      }
    }

    void check();
  }

  return {
    gasCap,
    close() {
      journal?.close();
      for (const { timer } of showdownJobs.values()) clearTimeout(timer);
      showdownJobs.clear();
    },
    ...(journal && {
      async recovery({ matchId: id }) {
        if (!hash.test(id ?? "")) throw new RequestError(400, "invalid_request");
        id = id.toLowerCase();
        const root = journal.rootOf(id) ?? id;
        return journal.current(root);
      },
      async finalizeClose({ matchId: id }) {
        if (!lockEnabled || !hash.test(id ?? "")) throw new RequestError(400, "invalid_request");
        id = id.toLowerCase();
        return { transactionHash: await submitGame("finalizeClose", [id], `close:${id}`, id) };
      }
    }),
    ...(batchKeys && {
      async checkRegistration({ wallet, proposalId, key, registration, registrationSignature }) {
        if (!/^0x[0-9a-f]{904}$/i.test(registration ?? "") ||
            !/^0x[0-9a-f]{128}(1b|1c)$/i.test(registrationSignature ?? "") ||
            BigInt("0x" + registrationSignature.slice(66, 130)) > 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n) {
          throw new RequestError(400, "invalid_request");
        }
        const id = matchId(proposalId);
        const statement = { table, matchId: id, player: wallet, callHash: utils.keccak256(registration) };
        try {
          if (utils.verifyTypedData(lockDomain, actionTypes, statement, registrationSignature) !== key) throw new Error();
        } catch { throw new RequestError(403, "invalid_signature"); }
        let verified;
        try { verified = await relay.checkOpeningKey(table, id, wallet, registration); }
        catch (error) {
          if (error.code === "CALL_EXCEPTION") throw new RequestError(409, "opening_key_invalid");
          throw new RequestError(503, "validation_node_unavailable");
        }
        if (!verified) throw new RequestError(409, "opening_key_invalid");
      }
    }),
    ...(certified && { certifiedFunding: {
      ...(foldHandoff && { handoff: recoverableFold }),
      async checkTicket(wallet, number, minimum) {
        let current, anchor;
        try {
          const latest = await provider.send("eth_getBlockByNumber", ["latest", false]);
          const safe = chainId === 31337 ? latest : await provider.send("eth_getBlockByNumber", ["safe", false]);
          if (!hash.test(latest?.hash ?? "") || !hash.test(safe?.hash ?? "") || BigInt(safe.number) > BigInt(latest.number)) {
            throw new Error("Invalid chain heads");
          }
          [current, anchor] = await Promise.all([
            relay.fundingTicket(table, wallet, 0, { blockTag: latest.number }),
            relay.fundingTicket(table, wallet, number, { blockTag: safe.number })
          ]);
          const heads = await Promise.all([latest, safe].map(({ number }) => provider.send("eth_getBlockByNumber", [number, false])));
          if (heads[0]?.hash !== latest.hash || heads[1]?.hash !== safe.hash) throw new Error("Funding snapshot changed");
        } catch {
          throw new RequestError(503, "validation_node_unavailable");
        }
        if (!current.serial.eq(number) || current.amount.toBigInt() < minimum || !current.exitAt.isZero())
          throw new RequestError(409, "insufficient_collateral");
        if (!anchor.serial.eq(number) || !anchor.amount.eq(current.amount) || !anchor.exitAt.isZero())
          throw new RequestError(409, "collateral_unconfirmed");
      },
      async state(proposalId) {
        const root = matchId(proposalId);
        const latest = await provider.send("eth_getBlockByNumber", ["latest", false]);
        const safe = chainId === 31337 ? latest : await provider.send("eth_getBlockByNumber", ["safe", false]);
        if (!latest?.hash || !safe?.hash) throw new RequestError(503, "validation_node_unavailable");
        const [match, stable] = await Promise.all([latest, safe].map(({ number: blockTag }) => contract.getMatch(root, { blockTag })));
        const canonical = await provider.send("eth_getBlockByNumber", [safe.number, false]);
        if (canonical?.hash !== safe.hash) throw new RequestError(503, "validation_node_unavailable");
        return { active: match.status !== 0, safeActive: stable.status !== 0, chainTime: Number(latest.timestamp) };
      }
    } }),
    ...(prefunded && { preparation: {
      async state(proposalId) {
        const root = matchId(proposalId);
        const latest = await provider.send("eth_getBlockByNumber", ["latest", false]);
        const safe = chainId === 31337 ? latest : await provider.send("eth_getBlockByNumber", ["safe", false]);
        if (!latest || !safe) throw new RequestError(503, "validation_node_unavailable");
        const [pending, anchor, match, stableMatch] = await Promise.all([
          contract.preparedFunding(root, { blockTag: latest.number }),
          contract.preparedFunding(root, { blockTag: safe.number }),
          contract.getMatch(root, { blockTag: latest.number }),
          contract.getMatch(root, { blockTag: safe.number })
        ]);
        const [current, stable] = await Promise.all([latest, safe].map(({ number }) =>
          provider.send("eth_getBlockByNumber", [number, false])));
        if (current?.hash !== latest.hash || stable?.hash !== safe.hash) throw new RequestError(503, "validation_node_unavailable");
        return { reserved: pending.roster !== constants.HashZero, safeRoster: anchor.roster, active: match.status !== 0,
          safeActive: stableMatch.status !== 0, chainTime: Number(latest.timestamp) };
      },
      reserve(offer, permits) {
        return submitGame("reserveMatch", [table, offer.proposalId, offer.wallets, offer.maxWeis, offer.expiresAt, permits,
          offer.issuerSignature], `reserve:${offer.proposalId}`, matchId(offer.proposalId), undefined, { open: true });
      },
      release(proposalId) {
        return submitGame("releaseMatch", [table, proposalId], `release:${proposalId}`, matchId(proposalId));
      }
    } }),
    ...(seriesEnabled && {
      hands: 2,
      async voteNext({ root, player, balances, signature }) {
        if (!hash.test(root ?? "") || !triple(balances, balance) || !sig.test(signature ?? "")
            || !utils.isAddress(player ?? "")) throw new RequestError(400, "invalid_request");
        const game = await contract.getMatch(root);
        const seat = game.seats.indexOf(utils.getAddress(player));
        if (game.seats.length !== 3 || seat < 0) throw new RequestError(403, "invalid_signature");
        const digest = continuationHash(balances);
        const key = await relay.sessionKey(table, root, player);
        let recovered;
        try { recovered = utils.verifyTypedData(lockDomain, continuationTypes, { table, root, balances: digest }, signature); }
        catch { throw new RequestError(403, "invalid_signature"); }
        if (key === constants.AddressZero || recovered !== key) throw new RequestError(403, "invalid_signature");
        const now = Date.now();
        for (const [id, item] of continuationVotes) if (item.until < now) continuationVotes.delete(id);
        const id = root.toLowerCase();
        let record = continuationVotes.get(id);
        if (!record) {
          if (continuationVotes.size >= 512) throw new RequestError(429, "too_many_requests");
          record = { votes: [null, null, null], until: now + 3_600_000 };
          continuationVotes.set(id, record);
        }
        if (record.votes[seat] && record.votes[seat].digest !== digest) throw new RequestError(409, "session_action_refused");
        record.votes[seat] = { digest, signature };
        return { signatures: record.votes.every((vote) => vote?.digest === digest)
          ? record.votes.map((vote) => vote.signature) : null };
      },
      async openNext({ root, balances, signatures }) {
        if (!hash.test(root ?? "") || !triple(balances, balance) || !signaturesOf(signatures)) {
          throw new RequestError(400, "invalid_request");
        }
        root = root.toLowerCase();
        return { transactionHash: await submitGame("openNextHand", [table, root, balances, signatures],
          `next:${root}:${continuationHash(balances)}`, root, undefined, { child: nextId(root) }) };
      },
      async restoreNext({ root, balances, continuation, checkpoint, signatures }) {
        if (!hash.test(root ?? "") || !triple(balances, balance) || !signaturesOf(continuation)
            || !encodedCheckpoint.test(checkpoint ?? "") || !signaturesOf(signatures)) {
          throw new RequestError(400, "invalid_request");
        }
        root = root.toLowerCase();
        return { transactionHash: await submitGame("restoreNextShowdown", [table, root, balances, continuation, checkpoint, signatures],
          `restore:${root}:${utils.keccak256(checkpoint)}`, root, undefined, { child: nextId(root) }) };
      }
    }),
    ...(lockEnabled && {
      async voteShowdown({ matchId, player, checkpoint, signature }) {
        if (!hash.test(matchId ?? "") || !encodedCheckpoint.test(checkpoint ?? "") || !sig.test(signature ?? "")
          || !utils.isAddress(player ?? "")) throw new RequestError(400, "invalid_request");
        const roster = (await contract.getMatch(matchId)).seats;
        const seat = roster.indexOf(utils.getAddress(player));
        if (roster.length !== 3 || seat < 0) throw new RequestError(403, "invalid_signature");
        const digest = utils.keccak256(checkpoint);
        const key = await relay.sessionKey(table, matchId, player);
        let recovered;
        try { recovered = utils.verifyTypedData(lockDomain, lockTypes, { table, matchId, checkpoint: digest }, signature); }
        catch { throw new RequestError(403, "invalid_signature"); }
        if (recovered !== key || key === constants.AddressZero) throw new RequestError(403, "invalid_signature");
        const now = Date.now();
        for (const [id, record] of lockVotes) if (record.expires < now) lockVotes.delete(id);
        const id = matchId.toLowerCase();
        let record = lockVotes.get(id);
        if (!record) {
          if (lockVotes.size >= 512) throw new RequestError(429, "too_many_requests");
          record = { votes: [null, null, null], expires: now + 3_600_000 };
          lockVotes.set(id, record);
        }
        if (record.votes[seat] && record.votes[seat].digest !== digest) throw new RequestError(409, "session_action_refused");
        record.votes[seat] = { digest, signature };
        const signatures = record.votes.every((vote) => vote?.digest === digest)
          ? record.votes.map((vote) => vote.signature) : null;
        if (signatures) watchShowdown(matchId, checkpoint, signatures, record.expires);
        return { signatures };
      },
      async certifyShowdown({ matchId, checkpoint, signatures }) {
        if (!hash.test(matchId ?? "") || !encodedCheckpoint.test(checkpoint ?? "") || !Array.isArray(signatures)
          || signatures.length !== 3 || !signatures.every((value) => typeof value === "string" && sig.test(value))) {
          throw new RequestError(400, "invalid_request");
        }
        const transactionHash = await submitShowdown(matchId, checkpoint, signatures);
        watchShowdown(matchId, checkpoint, signatures);
        return { transactionHash };
      }
    }),
    openMatch(offer) {
      const { proposalId, wallets, maxWeis, expiresAt, sessionKeys, approvals, issuerSignature } = offer;
      if ((offer.gasCap ?? "0") !== gasCap.toString()) throw new RequestError(409, "session_action_refused");
      const id = matchId(proposalId);
      const submitOpening = (method, args, dependencies) => submitGame(method, args, proposalId, id,
        (result) => !batchKeys || result === id, { open: true, dependencies });
      if (batchKeys) {
        const args = [table, offer.salt, offer.ticketNumbers, wallets, maxWeis, expiresAt, sessionKeys, approvals, issuerSignature,
          offer.registrations, offer.registrationSignatures];
        if (foldHandoff && offer.handoffs) return submitOpening("openCertifiedMatchWithHandoffs",
          [...args, offer.handoffs.map((entry) => entry ?? [constants.HashZero, "0x", "0x"])],
          offer.handoffs.flatMap((entry) => entry?.previous ? [entry.previous.toLowerCase()] : []));
        return submitOpening("openCertifiedMatchWithKeys", args);
      }
      if (certified) return submitOpening("openCertifiedMatch",
        [table, offer.salt, offer.ticketNumbers, wallets, maxWeis, expiresAt, sessionKeys, approvals, issuerSignature]);
      return submitOpening(gasCap ? "openBudgetMatch" : "openMatch",
        [table, proposalId, wallets, maxWeis, expiresAt, ...(gasCap ? [gasCap] : []), sessionKeys, approvals, issuerSignature]);
    },
    async play({ player, action, signature }) {
      if (!/^0x[0-9a-f]{40}$/i.test(player ?? "") || !/^0x(?:[0-9a-f]{2}){68,14000}$/i.test(action ?? "")
        || !/^0x[0-9a-f]{130}$/i.test(signature ?? "")) throw new RequestError(400, "invalid_request");
      const key = utils.keccak256(utils.solidityPack(["address", "bytes", "bytes"], [player, action, signature]));
      const id = action.slice(10, 74).toLowerCase();
      return { transactionHash: await submitGame("relay", [table, player, action, signature], key, `0x${id}`, playResult(action)) };
    },
    async finalize({ matchId, seq, timeout }) {
      if (!/^0x[0-9a-f]{64}$/i.test(matchId ?? "") || !Number.isInteger(seq) || seq < 0 || seq > 0xffffffff
        || typeof timeout !== "boolean") throw new RequestError(400, "invalid_request");
      const key = `${matchId.toLowerCase()}:${seq}:${timeout}`;
      return { transactionHash: await submitGame("finalize", [table, matchId, seq, timeout], key, matchId.toLowerCase()) };
    }
  };
}
