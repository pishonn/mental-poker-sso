// Offline unsigned CREATE plan, and read-only verification helpers. No signer
// or private key is accepted; the owner sends transactions in their own wallet.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { PUBLIC_CHAIN, PUBLIC_SETUP, SOLO_SETUP } from "../../circuits/lib/public-release.mjs";
import { poseidonEvmRelease, poseidonRuntime } from "../../circuits/scripts/poseidon-evm.mjs";
import { assertReleaseAt, proofRoles, localLibraries, releaseRoles, showdownLibrary } from "./local-release.mjs";
import { decodeMatchPolicy, maxStakeWei, isSupportedSeatCount } from "./match-policy.mjs";
const { utils, BigNumber, ContractFactory, Contract, providers } = createRequire(import.meta.url)("ethers");
const limit = 24_576;
const uint64 = (1n << 64n) - 1n;
const maxNonce = Number.MAX_SAFE_INTEGER - 20;
const hash = /^0x[0-9a-f]{64}$/;
const shuffleLibrary = "library:src/PokerShuffleChain.sol:PokerShuffleChain";
const normalize = (value) => { const a = utils.getAddress(value); assert.notEqual(a, "0x" + "0".repeat(40)); return a; };
const word = (value) => utils.hexZeroPad(utils.hexlify(value), 32).slice(2).toLowerCase();
function positive(value, max) {
  assert.ok(typeof value === "string" && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) <= max, "Expected a bounded positive decimal string");
  return value;
}
export function readPlanConfig(value) {
  assert.ok(value && typeof value === "object" && !Array.isArray(value));
  assert.deepEqual(Object.keys(value).sort(), ["chainId", "deployer", "nonce", "issuer", "seatCount", "maxEntries", "epochBlocks", "bandUpperBoundsWei", "fundingSeconds", "actionSeconds"].sort());
  assert.equal(value.chainId, PUBLIC_CHAIN, "Arbitrum Sepolia only");
  assert.ok(Number.isSafeInteger(value.nonce) && value.nonce >= 0 && value.nonce <= maxNonce);
  assert.ok(isSupportedSeatCount(value.seatCount));
  assert.ok(Number.isInteger(value.maxEntries) && value.maxEntries >= value.seatCount && value.maxEntries <= 64);
  assert.ok(BigInt(positive(value.epochBlocks, uint64)) >= 3n);
  // Explicit bounded stake policy; no implicit unbounded or mainnet configuration.
  assert.ok(Array.isArray(value.bandUpperBoundsWei) && value.bandUpperBoundsWei.length > 0 && value.bandUpperBoundsWei.length <= 64);
  let prev = 999999999999999n;
  for (const b of value.bandUpperBoundsWei) { assert.ok(BigInt(positive(b, maxStakeWei)) > prev); prev = BigInt(b); }
  positive(value.fundingSeconds, uint64); positive(value.actionSeconds, uint64);
  return { chainId: PUBLIC_CHAIN, deployer: normalize(value.deployer), nonce: value.nonce,
    issuer: normalize(value.issuer), seatCount: value.seatCount, maxEntries: value.maxEntries,
    epochBlocks: value.epochBlocks, bandUpperBoundsWei: [...value.bandUpperBoundsWei],
    fundingSeconds: value.fundingSeconds, actionSeconds: value.actionSeconds };
}
async function artifact(root, referenceRoot, file, name, verifierSource) {
  const a = JSON.parse(await readFile(join(root, "out", file.split("/").at(-1), name + ".json"), "utf8"));
  assert.equal(a.metadata.compiler.version, "0.8.24+commit.e11b9ed9");
  const settings = a.metadata.settings;
  assert.equal(settings.evmVersion, "cancun");
  assert.equal(settings.viaIR, true);
  assert.deepEqual(settings.optimizer, { enabled: true, runs: 50 });
  assert.deepEqual(settings.compilationTarget, { [file]: name });
  assert.ok(Object.hasOwn(a.metadata.sources, file));
  for (const [source, entry] of Object.entries(a.metadata.sources)) {
    assert.match(source, /^src\/(?:generated\/)?[A-Za-z\d]+\.sol$/);
    const bytes = await readFile(join(root, source));
    assert.equal(utils.keccak256(bytes), entry.keccak256, "Stale Solidity source: " + source);
    if (source === file && verifierSource !== undefined) assert.deepEqual(bytes, verifierSource, "Verifier source differs from ceremony");
    if (!source.startsWith("src/generated/")) assert.deepEqual(bytes, await readFile(join(referenceRoot, source)), "Staged Solidity differs from reviewed source: " + source);
  }
  assert.ok((a.deployedBytecode.object.length - 2) / 2 <= limit, name + " runtime size exceeds limit");
  return a;
}
function patch(code, { start, length }, value) {
  assert.equal(value.length, length * 2);
  assert.ok(Number.isSafeInteger(start) && start >= 0 && start + length <= (code.length - 2) / 2);
  return code.slice(0, 2 + start * 2) + value + code.slice(2 + (start + length) * 2);
}
function link(bytecode, addresses) {
  let code = bytecode.object;
  for (const [file, links] of Object.entries(bytecode.linkReferences)) for (const [name, slots] of Object.entries(links)) {
    const role = "library:" + file + ":" + name;
    assert.ok((localLibraries.includes(role) || role === showdownLibrary) && addresses[role], "Missing or unexpected library: " + role);
    for (const slot of slots) { assert.equal(slot.length, 20); code = patch(code, slot, addresses[role].slice(2).toLowerCase()); }
  }
  assert.match(code, /^0x[0-9a-f]+$/i, "Unresolved bytecode");
  return code.toLowerCase();
}
function tableArguments(cfg, addresses) {
  const queue = { issuer: cfg.issuer, seatCount: cfg.seatCount, maxEntries: cfg.maxEntries, epochBlocks: cfg.epochBlocks, bandUpperBoundsWei: cfg.bandUpperBoundsWei };
  const proof = Object.fromEntries(Object.keys(proofRoles).map((role) => [role, addresses[role]]));
  return [queue, proof, cfg.fundingSeconds, cfg.actionSeconds];
}
export async function createSepoliaPlan({ contractsRoot, referenceContractsRoot, circuitsRoot, manifest, manifestSha256, config, setup = PUBLIC_SETUP }) {
  const cfg = readPlanConfig(config);
  assert.ok(setup === PUBLIC_SETUP || setup === SOLO_SETUP, "Unknown Sepolia setup profile");
  assert.equal(manifest.setup, setup, "Manifest must match the selected Sepolia profile");
  assert.match(manifestSha256, /^[0-9a-f]{64}$/);
  assert.equal((await readFile(join(contractsRoot, "ceremony-manifest-sha256.txt"), "utf8")).trim(), manifestSha256);
  const addresses = {}, stages = [], artifacts = new Map(), visiting = new Set();
  function add(role, data, a, runtime) {
    assert.ok(!addresses[role]);
    const nonce = cfg.nonce + stages.length;
    const expectedAddress = utils.getContractAddress({ from: cfg.deployer, nonce });
    addresses[role] = expectedAddress;
    stages.push({ role, expectedAddress, transaction: { chainId: PUBLIC_CHAIN, from: cfg.deployer, nonce, value: "0", data } });
    artifacts.set(role, { a, runtime });
  }
  const { hash2Init, hash5InitPrefix } = poseidonEvmRelease();
  add("hash2", hash2Init, undefined, poseidonRuntime(hash2Init));
  const hash5Init = hash5InitPrefix + word(addresses.hash2);
  add("hash5", hash5Init, undefined, poseidonRuntime(hash5Init));
  async function compileRole(role, file, name, args = [], source) {
    assert.ok(!visiting.has(role), "Circular library link dependency");
    visiting.add(role);
    const a = await artifact(contractsRoot, referenceContractsRoot, file, name, source);
    for (const [dependencyFile, names] of Object.entries(a.bytecode.linkReferences)) for (const dependencyName of Object.keys(names)) {
      const dependencyRole = "library:" + dependencyFile + ":" + dependencyName;
      assert.ok(localLibraries.includes(dependencyRole));
      if (!addresses[dependencyRole]) await compileRole(dependencyRole, dependencyFile, dependencyName);
    }
    const factory = new ContractFactory(a.abi, link(a.bytecode, addresses));
    add(role, factory.getDeployTransaction(...args).data, a);
    visiting.delete(role);
  }
  for (const [role, circuit] of Object.entries(proofRoles)) if (circuit) {
    const filename = `${circuit}Verifier.sol`;
    const source = await readFile(join(circuitsRoot, filename));
    const { sha256 } = await import("../../circuits/lib/dev-evm-release.mjs");
    assert.equal(sha256(source), manifest.circuits[circuit].artifacts.solidity.sha256);
    await compileRole(role, "src/generated/" + filename, circuit[0].toUpperCase() + circuit.slice(1) + "Verifier", [], source);
  }
  await compileRole("table", "src/PokerTable.sol", "PokerTable", tableArguments(cfg, addresses));
  assert.deepEqual(Object.keys(addresses).sort(), ["table", ...Object.keys(proofRoles), ...localLibraries].sort());
  return { plan: { schemaVersion: 1, chainId: PUBLIC_CHAIN, setup: manifest.setup, manifestSha256, config: cfg, stages }, artifacts, addresses };
}
export async function createSepoliaMatchedReplacement({ original, record, recordSha256, config, contractsRoot }) {
  const a = await artifact(contractsRoot, contractsRoot, "src/PokerTableMatched.sol", "PokerTableMatched");
  assert.deepEqual(readPlanConfig(config), { ...original.plan.config, nonce: config.nonce });
  return createSepoliaReplacement({ original, record, recordSha256, config, a, matchmaking: "backend" });
}

export async function createSepoliaSessionReplacement({ original, record, recordSha256, config, contractsRoot }) {
  const cfg = readPlanConfig(config);
  assert.deepEqual(cfg, { ...original.plan.config, nonce: cfg.nonce });
  assert.equal(cfg.seatCount, 3);
  assert.equal(original.plan.setup, SOLO_SETUP);
  const shareRole = "library:src/PokerShareRound.sol:PokerShareRound";
  const [share, lock, relay, table] = await Promise.all([
    artifact(contractsRoot, contractsRoot, "src/PokerShareRound.sol", "PokerShareRound"),
    artifact(contractsRoot, contractsRoot, "src/PokerShowdownLock.sol", "PokerShowdownLock"),
    artifact(contractsRoot, contractsRoot, "src/PokerSessionRelay.sol", "PokerSessionRelay"),
    artifact(contractsRoot, contractsRoot, "src/PokerTableSession.sol", "PokerTableSession")
  ]);
  return createSepoliaReplacement({ original, record, recordSha256, config, a: table, matchmaking: "session",
    beforeTable: [[shareRole, share], [showdownLibrary, lock], ["sessionRelay", relay]] });
}

export async function createSepoliaBudgetReplacement({ priorPlan, record, recordSha256, config, contractsRoot,
  referenceContractsRoot = contractsRoot, series = false, singleHand = false, prefunded = false, certified = false,
  batchKeys = false, foldHandoff = false }) {
  const original = sessionReplacementOrigin(priorPlan, record, config);
  const relayType = batchKeys ? "PokerFastCertifiedRelay" : certified ? "PokerCertifiedRelay"
    : prefunded ? "PokerPrefundedRelay" : series ? "PokerSeriesRelay" : "PokerSessionRelay";
  assert.ok(!(series && singleHand), "Choose one session format");
  if (batchKeys) assert.ok(certified && priorPlan.certifiedFunding, "Batch keys require the existing certified release");
  if (foldHandoff) assert.ok(batchKeys && priorPlan.batchKeys, "Fold handoff requires the existing batch-key release");
  if (prefunded || certified) assert.ok(singleHand && priorPlan.keyedShuffle, "Prefunding requires the existing keyed single-hand release");
  const tableType = certified ? "PokerTableCertified" : prefunded ? "PokerTablePrefunded" : singleHand ? "PokerTableSingle" : series ? "PokerTableSeries" : "PokerTableSession";
  const [lock, relay, table] = await Promise.all([
    artifact(contractsRoot, referenceContractsRoot, "src/PokerShowdownLock.sol", "PokerShowdownLock"),
    artifact(contractsRoot, referenceContractsRoot, `src/${relayType}.sol`, relayType),
    artifact(contractsRoot, referenceContractsRoot, `src/${tableType}.sol`, tableType)
  ]);
  const planned = createSepoliaReplacement({ original, record, recordSha256, config, a: table, matchmaking: "session",
    beforeTable: [...(certified ? [] : [[showdownLibrary, lock]]), ["sessionRelay", relay]], priorSessionRelay: true });
  if (series) planned.plan.seriesHands = 2;
  if (singleHand) planned.plan.singleHand = true;
  if (prefunded) planned.plan.prefundedMatch = true;
  if (certified) {
    delete planned.plan.prefundedMatch;
    planned.plan.certifiedFunding = true;
  }
  if (batchKeys) planned.plan.batchKeys = true;
  if (foldHandoff) {
    assert.ok(relay.abi.some(({ type, name }) => type === "function" && name === "foldHandoffVersion"),
      "The relay does not support fold handoff");
    planned.plan.foldHandoff = true;
  }
  return planned;
}

function sessionReplacementOrigin(priorPlan, record, config) {
  const cfg = readPlanConfig(config);
  assert.deepEqual(cfg, { ...readPlanConfig(priorPlan.config), nonce: cfg.nonce });
  assert.equal(priorPlan.setup, SOLO_SETUP);
  assert.equal(priorPlan.matchmaking, "session");
  assert.equal(priorPlan.stages.at(-1).expectedAddress, record.tableAddress);
  assert.equal(priorPlan.stages.find((stage) => stage.role === "sessionRelay")?.expectedAddress,
    record.release.dependencies.sessionRelay.address);
  return { plan: priorPlan, addresses: {
    ...Object.fromEntries(Object.entries(record.release.dependencies).map(([role, dependency]) => [role, dependency.address])),
    table: record.tableAddress
  } };
}

export async function createSepoliaKeyedShuffleReplacement({ priorPlan, record, recordSha256, config,
  contractsRoot, referenceContractsRoot, circuitsRoot, manifest, manifestSha256, previousManifest }) {
  assert.equal(manifest.setup, SOLO_SETUP);
  assert.equal(manifest.protocolVersion, 2);
  assert.equal(previousManifest.protocolVersion, 1);
  assert.match(manifestSha256, /^[0-9a-f]{64}$/);
  assert.equal((await readFile(join(contractsRoot, "ceremony-manifest-sha256.txt"), "utf8")).trim(), manifestSha256);
  // Reused verifier addresses already identify these exact prior public keys.
  for (const circuit of ["keyOwnership", "decryptShare"]) {
    assert.deepEqual(manifest.circuits[circuit], previousManifest.circuits[circuit]);
  }
  const original = sessionReplacementOrigin(priorPlan, record, config);
  const source = await readFile(join(circuitsRoot, "shuffleVerifier.sol"));
  const [verifier, shuffle, lock, relay, table] = await Promise.all([
    artifact(contractsRoot, referenceContractsRoot, "src/generated/shuffleVerifier.sol", "ShuffleVerifier", source),
    artifact(contractsRoot, referenceContractsRoot, "src/PokerShuffleChain.sol", "PokerShuffleChain"),
    artifact(contractsRoot, referenceContractsRoot, "src/PokerShowdownLock.sol", "PokerShowdownLock"),
    artifact(contractsRoot, referenceContractsRoot, "src/PokerSessionRelay.sol", "PokerSessionRelay"),
    artifact(contractsRoot, referenceContractsRoot, "src/PokerTableSingle.sol", "PokerTableSingle")
  ]);
  const planned = createSepoliaReplacement({ original, record, recordSha256, config, a: table, matchmaking: "session",
    beforeTable: [["shuffleVerifier", verifier], [shuffleLibrary, shuffle], [showdownLibrary, lock], ["sessionRelay", relay]],
    priorSessionRelay: true });
  delete planned.plan.seriesHands;
  delete planned.plan.seriesLobby;
  Object.assign(planned.plan, { manifestSha256, singleHand: true, keyedShuffle: true });
  return planned;
}

export function createSepoliaEpochReplacement({ original, record, recordSha256, config }) {
  const cfg = readPlanConfig(config);
  const { plan } = original;
  assert.deepEqual(cfg, { ...plan.config, nonce: cfg.nonce, epochBlocks: cfg.epochBlocks });
  assert.ok(BigInt(cfg.epochBlocks) > BigInt(plan.config.epochBlocks), "Replacement epoch must be longer");
  return createSepoliaReplacement({ original, record, recordSha256, config, a: original.artifacts.get("table").a });
}

function createSepoliaReplacement({ original, record, recordSha256, config, a, matchmaking, beforeTable = [], priorSessionRelay = false }) {
  const cfg = readPlanConfig(config);
  const { plan } = original;
  assert.ok(cfg.nonce > plan.stages.at(-1).transaction.nonce, "Replacement must follow the verified deployment");
  assert.match(recordSha256, /^[0-9a-f]{64}$/);
  assert.equal(record.chainId, PUBLIC_CHAIN);
  assert.equal(record.setup, plan.setup);
  assert.equal(record.tableAddress, original.addresses.table);
  assert.equal(record.issuerAddress, cfg.issuer);
  assert.equal(record.release.manifestSha256, plan.manifestSha256);
  assert.ok(Number.isSafeInteger(record.deploymentBlock) && record.deploymentBlock > 0);
  assert.match(record.release.deploymentBlockHash, hash);
  assert.match(record.release.tableRuntimeKeccak256, hash);
  const dependencyRoles = priorSessionRelay ? releaseRoles(record.release.dependencies) : [...Object.keys(proofRoles), ...localLibraries];
  assert.deepEqual(Object.keys(record.release.dependencies).sort(), dependencyRoles.sort());
  for (const role of dependencyRoles) {
    const dependency = record.release.dependencies[role];
    assert.equal(dependency.address, original.addresses[role]);
    assert.match(dependency.runtimeKeccak256, hash);
  }
  const addresses = { ...original.addresses }, stages = [], artifacts = new Map();
  for (const [role, compiled] of [...beforeTable, ["table", a]]) {
    const nonce = cfg.nonce + stages.length;
    const expectedAddress = utils.getContractAddress({ from: cfg.deployer, nonce });
    assert.ok(!Object.values(addresses).includes(expectedAddress));
    addresses[role] = expectedAddress;
    const factory = new ContractFactory(compiled.abi, link(compiled.bytecode, addresses));
    const args = role === "table" ? [...tableArguments(cfg, addresses), ...(matchmaking === "session" ? [addresses.sessionRelay] : [])] : [];
    const data = factory.getDeployTransaction(...args).data;
    stages.push({ role, expectedAddress, transaction: { chainId: PUBLIC_CHAIN, from: cfg.deployer, nonce, value: "0", data } });
    artifacts.set(role, { a: compiled });
  }
  return { plan: { ...plan, config: cfg, stages, replaces: record.tableAddress, previousReleaseSha256: recordSha256,
    ...(matchmaking && { matchmaking }) },
    addresses, artifacts, reusedRelease: { ...record.release, table: record.tableAddress, deploymentBlock: record.deploymentBlock } };
}
export function sepoliaProvider(rpcUrl) {
  const url = new URL(rpcUrl);
  assert.ok(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname), "Sepolia requires an HTTPS RPC URL without embedded credentials");
  return new providers.JsonRpcProvider({ url: url.href, timeout: 10_000, allowGzip: false });
}
function expectedRuntime(a, addresses, actual, role, expectedValues) {
  let expected = link(a.deployedBytecode, addresses);
  assert.equal(expected.length, actual.length, "Runtime length mismatch");
  const values = [];
  for (const [name, slots] of Object.entries(a.deployedBytecode.immutableReferences ?? {})) {
    const words = new Set();
    for (const slot of slots) {
      assert.equal(slot.length, 32);
      const value = actual.slice(2 + slot.start * 2, 2 + (slot.start + slot.length) * 2).toLowerCase();
      words.add(value); expected = patch(expected, slot, value);
    }
    assert.equal(words.size, 1);
    const [value] = words;
    if (name === "library_deploy_address") assert.equal(value, word(addresses[role]));
    else values.push(value);
  }
  assert.deepEqual(values.sort(), expectedValues.map(word).sort(), "Unexpected runtime immutables");
  assert.equal(utils.keccak256(actual), utils.keccak256(expected), "Runtime bytecode mismatch");
}
export async function verifySepoliaTransactions({ planned, provider, transactionHashes }) {
  const { plan, artifacts, addresses, reusedRelease } = planned;
  assert.equal(await provider.send("eth_chainId", []), "0x66eee", "Wrong RPC chain");
  assert.deepEqual(Object.keys(transactionHashes).sort(), plan.stages.map((s) => s.role).sort());
  assert.equal(new Set(Object.values(transactionHashes)).size, plan.stages.length);
  const dependencies = { ...reusedRelease?.dependencies };
  let deploymentBlock, deploymentBlockHash, tableRuntimeKeccak256;
  for (const { role, expectedAddress, transaction } of plan.stages) {
    const hashValue = transactionHashes[role]; assert.ok(typeof hashValue === "string" && hash.test(hashValue));
    const [tx, receipt] = await Promise.all([provider.getTransaction(hashValue), provider.getTransactionReceipt(hashValue)]);
    assert.ok(tx && receipt && receipt.status === 1 && tx.to === null && receipt.to === null);
    assert.equal(tx.chainId, PUBLIC_CHAIN); assert.equal(utils.getAddress(tx.from), plan.config.deployer);
    assert.equal(tx.nonce, transaction.nonce); assert.ok(tx.value.isZero()); assert.equal(tx.data.toLowerCase(), transaction.data.toLowerCase());
    assert.equal(utils.getAddress(receipt.contractAddress), expectedAddress); assert.equal(receipt.transactionHash, hashValue);
    const block = await provider.getBlock(receipt.blockNumber); assert.equal(block?.hash, receipt.blockHash, "Deployment block mismatch");
    if (reusedRelease) await assertReleaseAt(provider, reusedRelease, block.number);
    const actual = await provider.getCode(expectedAddress, block.number); assert.notEqual(actual, "0x");
    const { a, runtime } = artifacts.get(role);
    if (runtime) assert.equal(actual.toLowerCase(), runtime.toLowerCase(), "Poseidon runtime mismatch");
    else if (role === "table") {
      const table = new Contract(expectedAddress, a.abi, provider);
      if (plan.matchmaking) assert.equal(await table.backendMatchmaking({ blockTag: block.number }), true);
      if (plan.singleHand) assert.equal(await table.matchHandLimit({ blockTag: block.number }), 1);
      const getters = { ...Object.fromEntries(Object.keys(proofRoles).map((key) => [key, addresses[key]])),
        issuer: plan.config.issuer, seatCount: plan.config.seatCount, maxEntries: plan.config.maxEntries,
        epochBlocks: BigNumber.from(plan.config.epochBlocks), policyId: 2, firstHeight: block.number,
        fundingSeconds: BigNumber.from(plan.config.fundingSeconds), actionSeconds: BigNumber.from(plan.config.actionSeconds),
        ...(plan.matchmaking === "session" && { sessionRelay: addresses.sessionRelay }) };
      // On Arbitrum the constructor obtains its firstHeight from ArbSys, not Ethereum's L1 block.number.
      const arbSys = new Contract("0x0000000000000000000000000000000000000064", ["function arbBlockNumber() view returns (uint256)"], provider);
      getters.firstHeight = await arbSys.arbBlockNumber({ blockTag: block.number });
      for (const [key, value] of Object.entries(getters)) assert.equal(word(await table[key]({ blockTag: block.number })), word(value), "Unexpected getter: " + key);
      const [policyId, encoded] = await table.matchPolicy(0, { blockTag: block.number });
      const minimum = await table.minimumMaxWei({ blockTag: block.number });
      const [rules, seats, capacity, bands] = utils.defaultAbiCoder.decode(["uint16", "uint8", "uint16", "uint256[]"], encoded);
      assert.deepEqual([rules, seats, capacity, bands.map(String)], [1, plan.config.seatCount, plan.config.maxEntries, plan.config.bandUpperBoundsWei]);
      decodeMatchPolicy(policyId, encoded, minimum.toString());
      expectedRuntime(a, addresses, actual, role, Object.values(getters));
      deploymentBlock = receipt.blockNumber; deploymentBlockHash = receipt.blockHash; tableRuntimeKeccak256 = utils.keccak256(actual);
    } else {
      expectedRuntime(a, addresses, actual, role, []);
      if (role === "sessionRelay" && plan.foldHandoff) {
        const relay = new Contract(expectedAddress, a.abi, provider);
        assert.equal(await relay.foldHandoffVersion({ blockTag: block.number }), 1);
      }
    }
    if (role !== "table") dependencies[role] = { address: expectedAddress, runtimeKeccak256: utils.keccak256(actual) };
  }
  // Read every identity again at one pinned head, rejecting a changing block.
  const head = await provider.getBlock("latest"); assert.ok(head?.hash && head.number >= deploymentBlock);
  for (const entry of [{ address: addresses.table, runtimeKeccak256: tableRuntimeKeccak256 }, ...Object.values(dependencies)]) {
    const code = await provider.getCode(entry.address, head.number); assert.equal(utils.keccak256(code), entry.runtimeKeccak256);
  }
  assert.equal((await provider.getBlock(head.number))?.hash, head.hash, "Verification head changed");
  assert.equal((await provider.getBlock(deploymentBlock))?.hash, deploymentBlockHash, "Deployment reorganized");
  return { chainId: PUBLIC_CHAIN, tableAddress: addresses.table, issuerAddress: plan.config.issuer, deploymentBlock,
    proof: Object.fromEntries(Object.keys(proofRoles).map((role) => [role, addresses[role]])), setup: plan.setup,
    release: { schemaVersion: 1, manifestSha256: plan.manifestSha256, deploymentBlockHash, tableRuntimeKeccak256, dependencies } };
}
