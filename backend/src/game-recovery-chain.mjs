import { createRequire } from "node:module";

const { Contract, utils } = createRequire(import.meta.url)("ethers");
const matchView = "tuple(uint8 status,uint16 rulesId,uint8 policyId,uint8 seatCount,uint64 epoch,uint256 stakeWei,address[] seats,uint16 fundedMask,uint32 handId,uint8 phase,uint32 seq,uint64 deadline,uint16 pendingMask,uint16 foldedMask,uint8 actorSeat,uint256 deckRoot,uint256[2] jointPk,uint256[2][] playerPks,uint256 pot,uint256[] stacks,uint256[] committed,uint8[] openedCards,uint8 street,uint256 buyInWei,uint16 buyInMask)";
const formedTopic = utils.id("MatchFormed(bytes32,uint64,address[],uint256,uint16,uint8,bytes32,uint64,bytes32,bytes32)");
const clockWords = new Map([
  [utils.id("PhaseAdvanced(bytes32,uint32,uint8,uint32,uint64,uint16,uint8,uint8)"), 2],
  [utils.id("ShowdownLocked(bytes32,bytes32,bool,uint64)"), 2],
  [utils.id("CloseProposed(bytes32,uint64)"), 0]
]);
const eventTopics = [
  "MatchFunded(bytes32,address,uint256)",
  "MatchCancelled(bytes32,uint8)",
  "KeyRegistered(bytes32,address,uint32,uint256,uint256)",
  "DeckAccepted(bytes32,uint32,uint32,uint8,uint256,uint256)",
  "ProofAccepted(bytes32,uint32,uint32,address,uint8,uint256[],bytes)",
  "SharesPosted(bytes32,uint32,address,uint32,uint8[],uint256[2][])",
  "ActionTaken(bytes32,uint32,address,uint32,uint8,uint256,uint256)",
  "CardOpened(bytes32,uint32,uint32,uint8,uint8)",
  "ProtocolAborted(bytes32,uint32,uint8,address[])",
  "ShowdownForfeited(bytes32,uint32,address,uint32,uint8)",
  "SettlementCredited(bytes32,address,uint256,uint8)",
  "NextSeriesHand(bytes32,bytes32,uint256,bytes32)"
].map(utils.id).concat(formedTopic, [...clockWords.keys()]);
const semanticTopics = new Set(eventTopics);
function normalizedLog({ topics, data }) {
  if (topics[0] === formedTopic) return [topics.slice(0, 2), utils.keccak256(data)];
  const clock = clockWords.get(topics[0]);
  const offset = clock === undefined ? undefined : 2 + 64 * clock;
  const semantic = offset === undefined ? data : data.slice(0, offset) + "0".repeat(64) + data.slice(offset + 64);
  return [topics, utils.keccak256(semantic)];
}
const digest = (value) => utils.id(JSON.stringify(value));

export function recoveryChain({ rpc, table, relay, seriesEnabled, lockEnabled, prefunded, local }) {
  const contract = new Contract(table, [
    `function getMatch(bytes32) view returns (${matchView})`,
    "function bettingState(bytes32) view returns (uint256 target,uint256 minimumRaise,uint256[] paid,bool raiseAllowed)",
    "function showdownForfeitures(bytes32) view returns (uint16)",
    "function showdownState(bytes32) view returns (bytes32 checkpoint,uint64 availableAt)",
    "function seriesState(bytes32) view returns (bytes32 current,bool closed,uint256[3] balances)",
    "function preparedFunding(bytes32) view returns (bytes32 roster,uint64 expiresAt)"
  ], rpc);
  const send = (method, ...params) => rpc.send(method, params);
  const block = (tag) => send("eth_getBlockByNumber", typeof tag === "number" ? utils.hexValue(tag) : tag, false);
  const blockHash = async (tag) => (await block(tag))?.hash;
  const scanned = new Map();
  async function scan(id, target, from, to) {
    if (from > to) return [];
    try {
      return await send("eth_getLogs", {
        address: table, fromBlock: utils.hexValue(from), toBlock: utils.hexValue(to), topics: [eventTopics, [id, target]]
      });
    } catch (error) {
      const cause = error.error ?? error;
      if (from === to || cause.code !== -32005 &&
          !/range|too many results|response size|(?:logs|results) (?:limit|exceed)/i.test(cause.message ?? "")) throw error;
      const middle = Math.floor((from + to) / 2);
      const earlier = await scan(id, target, from, middle);
      return earlier.concat(await scan(id, target, middle + 1, to));
    }
  }
  async function history(id, target, start, head) {
    const end = Number(head.number);
    if (start == null || start > end) return [];
    const key = `${id}:${target}`;
    const previous = scanned.get(key);
    const usePrevious = previous && previous.start === start && previous.end <= end &&
      (previous.end === end ? head.hash : await blockHash(previous.end)) === previous.hash;
    const first = usePrevious ? previous.end + 1 : start;
    const events = await scan(id, target, first, end);
    const ordered = (usePrevious ? previous.events.concat(events) : events)
      .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
    if (await blockHash(end) !== head.hash) throw new Error("Recovery history changed");
    scanned.delete(key);
    if (scanned.size >= 256) scanned.delete(scanned.keys().next().value);
    scanned.set(key, { start, end, hash: head.hash, events: ordered });
    return ordered;
  }
  async function receipt(tx) {
    const item = await send("eth_getTransactionReceipt", tx);
    if (!item) return;
    const { blockNumber, blockHash: hash, status, logs } = item;
    if (!hash || !blockNumber || !Array.isArray(logs)) throw new Error("Incomplete gameplay receipt");
    return {
      block: Number(blockNumber), hash, ok: Number(status) === 1,
      outcome: digest(logs.filter((log) => log.address.toLowerCase() === table.toLowerCase()
        && semanticTopics.has(log.topics[0])).map(normalizedLog))
    };
  }
  return {
    blockHash,
    async head() {
      if (local) return {};
      const finalized = await block("finalized");
      return { finalized: finalized?.number ? Number(finalized.number) : undefined };
    },
    receipt,
    async find({ method, args, outcome, parent, since, current }) {
      // Without an old receipt, only accept the exact calldata on the branch
      // that was simulated. Otherwise a call can have a different effective bet.
      if (outcome === null && (!parent || await blockHash(since) !== parent)) return;
      const to = (method === "finalizeClose" ? table : relay).toLowerCase();
      for (const tx of current.transactions) {
        const call = await send("eth_getTransactionByHash", tx);
        if (call?.to?.toLowerCase() !== to || call?.input?.toLowerCase() !== args.toLowerCase()) continue;
        const found = await receipt(tx);
        if (found?.ok && (outcome === null || outcome === found.outcome) && await blockHash(found.block) === found.hash) {
          return { tx, ...found };
        }
      }
    },
    async pending(tx) {
      const transaction = await send("eth_getTransactionByHash", tx);
      return !!transaction && !transaction.blockHash;
    },
    async inspect({ id, target = id, terminal, start, dependencies = [] }) {
      const head = await block(terminal ?? "latest");
      if (!head?.number || !head.hash) throw new Error("Missing recovery head");
      const at = { blockTag: head.number };
      const ids = [...new Set([id, target, ...dependencies])];
      const [views, showdown, series, funding] = await Promise.all([
        Promise.all(ids.map((match) => contract.getMatch(match, at))),
        lockEnabled ? contract.showdownState(target, at) : undefined,
        seriesEnabled ? contract.seriesState(id, at) : undefined,
        prefunded ? contract.preparedFunding(id, at) : undefined
      ]);
      const number = Number(head.number);
      const view = views[ids.indexOf(target)];
      if (terminal) {
        if (await blockHash(number) !== head.hash) throw new Error("Recovery head changed");
        return { terminal: series ? series.closed : views[0].status >= 3 && !showdown?.availableAt?.toBigInt() };
      }
      // The receipt hashes bind the canonical prefix. Check the exact state and
      // event order before sending anything that is absent from the new branch.
      // Exclude regenerated clocks and the epoch of a recreated match.
      const [betting, faults, logs] = await Promise.all([
        view.status === 2 && view.phase === 3 ? contract.bettingState(target, at) : undefined,
        lockEnabled && view.status !== 0 ? contract.showdownForfeitures(target, at) : undefined,
        history(id, target, start, head)
      ]);
      if (await blockHash(number) !== head.hash) throw new Error("Recovery head changed");
      return {
        block: number, hash: head.hash, blockTag: head.number, time: Number(head.timestamp),
        deadline: view.deadline.toNumber(), closeAt: showdown?.availableAt.toNumber() ?? 0,
        transactions: [...new Set(logs.map(({ transactionHash }) => transactionHash))],
        fingerprint: digest([
          views.map((state) => state.filter((_, index) => index !== 4 && index !== 11)),
          betting, faults, showdown?.checkpoint, !!showdown?.availableAt?.toBigInt(),
          series, funding?.roster, logs.map(normalizedLog)
        ])
      };
    }
  };
}
