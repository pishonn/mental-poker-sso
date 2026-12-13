import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { isSupportedSeatCount, localBandUpperBoundsWei } from "./match-policy.mjs";
import { checkedDevelopmentVerifier, readDevelopmentManifest, sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { poseidonEvmRelease, poseidonRuntime } from "../../circuits/scripts/poseidon-evm.mjs";
import {
  assertLocalAnvil, assertReleaseAt, localLibraries, loopbackAnvilProvider, proofRoles, showdownLibrary,
  readLocalRelease, writeLocalReleaseRecord
} from "./local-release.mjs";

const { ContractFactory, constants, utils } = createRequire(import.meta.url)("ethers");
const build = new URL("../../circuits/build/", import.meta.url);
const contracts = new URL("../../contracts/", import.meta.url);
const maxRuntimeBytes = 24_576;
let stage = "SYNTHETIC_SIGNERS";

async function readArtifact(source, name, expectedSource) {
  const location = new URL("out/" + basename(source) + "/" + name + ".json", contracts);
  const artifact = JSON.parse(await readFile(location, "utf8"));
  assert.ok(Object.hasOwn(artifact.metadata.sources, source));
  await Promise.all(Object.entries(artifact.metadata.sources).map(async ([file, entry]) => {
    assert.match(file, /^src\/(?:generated\/)?[A-Za-z\d]+\.sol$/);
    const bytes = await readFile(new URL(file, contracts));
    if (file === source && expectedSource !== undefined) {
      assert.ok(bytes.equals(expectedSource), "Foundry verifier source differs from the circuit manifest");
    }
    assert.equal(entry.keccak256, utils.keccak256(bytes), "Stale Foundry artifact: " + file);
  }));
  return artifact;
}

function patchSlot(code, slot, value) {
  const { start, length } = slot;
  assert.equal(value.length, length * 2);
  const offset = 2 + start * 2;
  return code.slice(0, offset) + value + code.slice(offset + length * 2);
}

function link(bytecode, libraries) {
  let code = bytecode.object;
  for (const [source, links] of Object.entries(bytecode.linkReferences)) {
    for (const [name, slots] of Object.entries(links)) {
      const target = libraries.get(source + ":" + name);
      for (const slot of slots) {
        assert.equal(slot.length, 20);
        code = patchSlot(code, slot, target.address.slice(2).toLowerCase());
      }
    }
  }
  assert.match(code, /^0x[0-9a-f]+$/i, "Unresolved Foundry bytecode");
  return code.toLowerCase();
}

const word = (value) => utils.hexZeroPad(utils.hexlify(value), 32).slice(2).toLowerCase();

function checkRuntime(artifact, libraries, actual, libraryAddress, immutableValues) {
  let expected = link(artifact.deployedBytecode, libraries);
  assert.equal(actual.length, expected.length, "Deployment runtime size differs from Foundry");
  const immutables = [];
  for (const [name, slots] of Object.entries(artifact.deployedBytecode.immutableReferences ?? {})) {
    assert.ok(slots.length > 0);
    const values = new Set();
    for (const slot of slots) {
      assert.equal(slot.length, 32);
      const bytes = actual.slice(2 + slot.start * 2, 2 + (slot.start + slot.length) * 2);
      values.add(bytes);
      expected = patchSlot(expected, slot, bytes);
    }
    assert.equal(values.size, 1, "An immutable has inconsistent runtime values");
    const [value] = values;
    if (name === "library_deploy_address") assert.equal(value, word(libraryAddress));
    else immutables.push(value);
  }
  assert.deepEqual(immutables.sort(), immutableValues.map(word).sort(), "Unexpected constructor immutables");
  assert.equal(utils.keccak256(actual), utils.keccak256(expected), "Deployment runtime differs from Foundry");
}

export async function deployLocal({ rpcUrl, issuer, checkpointSigner, seatCount = 3, backendMatchmaking = false, sessionGame = false,
  seriesGame = false, singleHandGame = false, prefundedGame = false, certifiedGame = false, fastDeal = false }) {
  stage = "TABLE_SEAT_COUNT";
  assert.ok(isSupportedSeatCount(seatCount), "Table seat count must be 3 or 4");
  stage = "SYNTHETIC_SIGNERS";
  const signerAddress = utils.getAddress(issuer);
  const checkpointAddress = utils.getAddress(checkpointSigner ?? issuer);
  assert.notEqual(signerAddress, constants.AddressZero);
  assert.notEqual(checkpointAddress, constants.AddressZero);
  stage = "CIRCUIT_MANIFEST";
  const manifestBytes = await readFile(new URL("manifest.json", build));
  const manifest = readDevelopmentManifest(manifestBytes);
  assert.equal(manifest.protocolVersion, 2, "The current table requires the version 2 shuffle verifier");
  const manifestSha256 = sha256(manifestBytes);
  stage = "ANVIL_IDENTITY";
  const provider = loopbackAnvilProvider(rpcUrl);
  await assertLocalAnvil(provider);
  const signer = provider.getSigner(0);
  const libraries = new Map();
  const dependencies = {};

  async function deployArtifact(source, name, { args = [], expectedSource, expectedImmutables, library = false } = {}) {
    const label = name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase();
    stage = label + "_ARTIFACT";
    const artifact = await readArtifact(source, name, expectedSource);
    stage = label + "_SIZE";
    assert.ok((artifact.deployedBytecode.object.length - 2) / 2 <= maxRuntimeBytes, "EIP-170 runtime limit");
    for (const [file, links] of Object.entries(artifact.bytecode.linkReferences)) {
      for (const linkedName of Object.keys(links)) {
        const id = file + ":" + linkedName;
        const role = "library:" + id;
        assert.ok(localLibraries.includes(role) || role === showdownLibrary, "Unknown linked library");
        if (!libraries.has(id)) {
          const deployed = await deployArtifact(file, linkedName, { library: true });
          libraries.set(id, deployed.identity);
          dependencies[role] = deployed.identity;
        }
      }
    }
    stage = label + "_CREATE";
    const instance = await new ContractFactory(artifact.abi, link(artifact.bytecode, libraries), signer).deploy(...args);
    const receipt = await instance.deployTransaction.wait();
    assert.equal(receipt.status, 1);
    stage = label + "_RUNTIME";
    const code = await provider.getCode(instance.address, receipt.blockNumber);
    const immutableValues = await expectedImmutables?.(instance, receipt.blockNumber) ?? [];
    checkRuntime(artifact, libraries, code, library ? instance.address : undefined, immutableValues);
    return {
      receipt,
      instance,
      identity: { address: instance.address, runtimeKeccak256: utils.keccak256(code) }
    };
  }

  async function poseidon(arity, init) {
    stage = "POSEIDON_" + arity;
    const runtime = poseidonRuntime(init);
    const receipt = await (await signer.sendTransaction({ data: init })).wait();
    assert.equal(receipt.status, 1);
    assert.equal(await provider.getCode(receipt.contractAddress, receipt.blockNumber), runtime, "Poseidon runtime mismatch");
    return { address: receipt.contractAddress, runtimeKeccak256: utils.keccak256(runtime) };
  }

  const { hash2Init, hash5InitPrefix } = poseidonEvmRelease();
  dependencies.hash2 = await poseidon(2, hash2Init);
  dependencies.hash5 = await poseidon(5, hash5InitPrefix + word(dependencies.hash2.address));
  for (const [role, circuit] of Object.entries(proofRoles)) {
    if (!circuit) continue;
    stage = "CIRCUIT_VERIFIER_SOURCE";
    const file = circuit + "Verifier.sol";
    const name = file[0].toUpperCase() + file.slice(1, -4);
    const original = await readFile(new URL(file, build));
    const expectedSource = checkedDevelopmentVerifier(manifest, circuit, original);
    dependencies[role] = (await deployArtifact("src/generated/" + file, name, { expectedSource })).identity;
  }
  const proof = Object.fromEntries(Object.keys(proofRoles).map((role) => [role, dependencies[role].address]));
  const queue = {
    issuer: signerAddress, seatCount, maxEntries: 16, epochBlocks: 24, bandUpperBoundsWei: localBandUpperBoundsWei
  };
  const fundingSeconds = 180;
  const actionSeconds = 900;
  assert.ok(!sessionGame || (backendMatchmaking && seatCount === 3), "Session games require three seats and backend matchmaking");
  assert.ok(!(seriesGame || singleHandGame) || sessionGame, "Series and single-hand games require session mode");
  assert.ok(!(seriesGame && singleHandGame), "Choose one session format");
  assert.ok(!(prefundedGame || certifiedGame) || singleHandGame, "Prefunding is for one-hand games");
  assert.ok(!fastDeal || certifiedGame, "Fast deals require certified funding");
  if (sessionGame) {
    const name = fastDeal ? "PokerFastCertifiedRelay" : certifiedGame ? "PokerCertifiedRelay"
      : prefundedGame ? "PokerPrefundedRelay" : seriesGame ? "PokerSeriesRelay" : "PokerSessionRelay";
    dependencies.sessionRelay = (await deployArtifact(`src/${name}.sol`, name)).identity;
  }
  const relay = dependencies.sessionRelay?.address;
  const tableName = certifiedGame ? "PokerTableCertified" : prefundedGame ? "PokerTablePrefunded" : singleHandGame ? "PokerTableSingle" : seriesGame ? "PokerTableSeries"
    : sessionGame ? "PokerTableSession" : backendMatchmaking ? "PokerTableMatched" : "PokerTable";
  const table = await deployArtifact(`src/${tableName}.sol`, tableName, {
    args: [queue, proof, fundingSeconds, actionSeconds, ...(relay ? [relay] : [])],
    async expectedImmutables(instance, block) {
      const values = {
        ...proof, issuer: signerAddress, seatCount: queue.seatCount, maxEntries: queue.maxEntries,
        epochBlocks: queue.epochBlocks, policyId: 2, firstHeight: block, fundingSeconds, actionSeconds, ...(relay && { sessionRelay: relay })
      };
      for (const [role, value] of Object.entries(values)) {
        const actual = await instance[role]({ blockTag: block });
        assert.equal(word(actual), word(value), "Unexpected getter: " + role);
      }
      return Object.values(values);
    }
  });
  const config = {
    chainId: 31337,
    tableAddress: table.identity.address,
    issuerAddress: signerAddress,
    deploymentBlock: table.receipt.blockNumber,
    proof,
    setup: "DEV ONLY",
    release: {
      schemaVersion: 1, manifestSha256, deploymentBlockHash: table.receipt.blockHash,
      checkpointSigner: checkpointAddress, tableRuntimeKeccak256: table.identity.runtimeKeccak256, dependencies
    }
  };
  stage = "RELEASE_IDENTITY";
  await assertReleaseAt(provider, readLocalRelease(config), config.deploymentBlock);
  return config;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    stage = "TABLE_SEAT_COUNT";
    const requestedSeats = process.env.MP_TABLE_SEATS ?? "3";
    assert.ok(requestedSeats === "3" || requestedSeats === "4", "Table seat count must be 3 or 4");
    const result = await deployLocal({
      rpcUrl: process.env.MP_ANVIL_RPC ?? "http://127.0.0.1:8545",
      issuer: process.env.MP_ISSUER_ADDRESS,
      checkpointSigner: process.env.MP_CHECKPOINT_SIGNER,
      seatCount: Number(requestedSeats),
      backendMatchmaking: process.env.MP_BACKEND_MATCHMAKING === "1",
      sessionGame: process.env.MP_SESSION_GAME === "1",
      seriesGame: process.env.MP_SERIES_GAME === "1",
      singleHandGame: process.env.MP_SINGLE_HAND_GAME === "1",
      prefundedGame: process.env.MP_PREFUNDED_GAME === "1", certifiedGame: process.env.MP_CERTIFIED_GAME === "1",
      fastDeal: process.env.MP_FAST_DEAL === "1"
    });
    stage = "RELEASE_RECORD";
    process.stdout.write(await writeLocalReleaseRecord(result, process.env.MP_LOCAL_RELEASE_DIR));
  } catch {
    process.stderr.write(`Local deployment failed (${stage}).\n`);
    process.exitCode = 1;
  }
}
