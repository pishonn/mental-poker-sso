import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { poseidonContract } from "circomlibjs";
import ethers from "ethers";
import { curves, groth16 } from "snarkjs";
import {
  CIRCUITS, contextField, createMentalPokerCrypto, encodeSolidityProof
} from "../lib/protocol.mjs";
import { root } from "./toolchain.mjs";
import { isDevelopmentVerificationKey } from "./verification-key.mjs";
import { checkedDevelopmentVerifier, readDevelopmentManifest } from "../lib/dev-evm-release.mjs";
import { poseidonEvmRelease } from "./poseidon-evm.mjs";

const build = join(root, "build");
const verifierDir = join(root, "../contracts/src/generated");
const fixtureDir = join(root, "../contracts/test/fixtures/generated");
const manifestBytes = await readFile(join(build, "manifest.json")).catch((error) => {
  if (error.code !== "ENOENT") throw error;
  throw new Error("Run npm --prefix circuits run build before preparing the EVM fixtures");
});
const manifest = readDevelopmentManifest(manifestBytes);
assert.equal(manifest.protocolVersion, 2, "The current EVM fixtures require the version 2 shuffle verifier");

async function checkedArtifact(name, kind, relativePath) {
  const entry = manifest.circuits[name].artifacts[kind];
  assert.equal(entry.path, relativePath, `${name}: unexpected ${kind} path`);
  const path = join(build, relativePath);
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  assert.equal(digest.digest("hex"), entry.sha256, `${name}: ${kind} digest mismatch`);
  return path;
}

const artifacts = {};
for (const [name, spec] of Object.entries(CIRCUITS)) {
  const [wasm, zkey, vkey, solidity] = await Promise.all([
    checkedArtifact(name, "wasm", `${name}_js/${name}.wasm`),
    checkedArtifact(name, "zkey", `${name}.dev.zkey`),
    checkedArtifact(name, "vkey", `${name}.vkey.json`),
    readFile(join(build, `${name}Verifier.sol`))
  ]);
  const key = JSON.parse(await readFile(vkey, "utf8"));
  assert.equal(await isDevelopmentVerificationKey(key, spec.publicSignals.length), true, `${name}: invalid vkey`);
  artifacts[name] = { wasm, zkey, key, solidity: checkedDevelopmentVerifier(manifest, name, solidity) };
}

const vector = JSON.parse(await readFile(join(root, "test-vectors/v1-synthetic.json"), "utf8"));
const math = await createMentalPokerCrypto();
const initialDeck = math.initialDeck();
const actorAt = (seat) => "0x" + (0x33 + seat).toString(16).repeat(20);
const { defaultAbiCoder, keccak256 } = ethers.utils;
const context = {
  ...vector.context,
  matchId: keccak256(defaultAbiCoder.encode(["address", "uint64", "uint16"], [vector.context.table, 1, 0]))
};
const keyInputs = vector.secrets.map((secret, seat) => math.keyInput(
  contextField({ ...context, handId: "0", phase: "0", seq: "1", actor: actorAt(seat) }), secret
));
const jointKey = math.jointKey(vector.expected.playerKeys);
let finalCards = initialDeck.map((_, index) => index);
const shuffles = [];
let currentDeck = initialDeck;
for (const [seat, secret] of vector.secrets.entries()) {
  const ctx = contextField({ ...context, seq: String(seat + 2), actor: actorAt(seat) });
  const order = math.shuffleOrder(ctx, secret);
  const nonces = vector.randomizers.map((scalar) => String(BigInt(scalar) + BigInt(52 * seat)));
  const shuffle = math.shuffleInput(ctx, currentDeck, jointKey, order, nonces, secret);
  shuffles.push(shuffle);
  currentDeck = shuffle.newDeck;
  finalCards = order.map((index) => finalCards[index]);
}
const [shuffleInput, secondShuffle, finalShuffle] = shuffles;
assert.equal(shuffleInput.prevRoot, vector.expected.initialDeckRoot);
const boardPosition = 6;
const holePositions = [[2, 3, 4, 5], [0, 1, 4, 5], [0, 1, 2, 3]];

function shareInputs(seat, phase, seq, positions) {
  const ctx = contextField({ ...context, phase, seq, actor: actorAt(seat) });
  return positions.map((index) => math.shareInput(ctx, finalShuffle.newDeck, index, vector.secrets[seat]));
}

async function makeProof(name, witness) {
  const { wasm, zkey, key } = artifacts[name];
  const { proof, publicSignals } = await groth16.fullProve(witness, wasm, zkey, undefined, undefined, { singleThread: true });
  assert.deepEqual(publicSignals, CIRCUITS[name].publicSignals.map((signal) => witness[signal]));
  assert.equal(await groth16.verify(key, publicSignals, proof), true, `${name}: proof failed local verification`);
  return { encoded: encodeSolidityProof(proof), publicSignals };
}

const pairing = await curves.getCurveFromName("bn128");
let vectors, laterShuffles, laterKeys, showdown;
const holes = [];
const flops = [];
const turns = [];
const rivers = [];

async function proveShares(inputs) {
  const shares = [];
  for (const input of inputs) shares.push(await makeProof("decryptShare", input));
  return shares;
}

try {
  vectors = {
    key: await makeProof("keyOwnership", keyInputs[0]),
    shuffle: await makeProof("shuffle", shuffleInput)
  };
  laterKeys = {
    secondKey: await makeProof("keyOwnership", keyInputs[1]),
    thirdKey: await makeProof("keyOwnership", keyInputs[2])
  };
  laterShuffles = {
    secondShuffle: await makeProof("shuffle", secondShuffle),
    finalShuffle: await makeProof("shuffle", finalShuffle)
  };
  for (const [seat, positions] of holePositions.entries()) {
    holes.push(await proveShares(shareInputs(seat, "2", "5", positions)));
    flops.push(await proveShares(shareInputs(seat, "4", "9", [6, 7, 8])));
    turns.push(await proveShares(shareInputs(seat, "4", "10", [9])));
    rivers.push(await proveShares(shareInputs(seat, "4", "11", [10])));
  }
  showdown = [
    await proveShares(shareInputs(0, "5", "12", [0, 1])),
    await proveShares(shareInputs(2, "5", "12", [4, 5]))
  ];
} finally {
  await pairing.terminate();
}

const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
const header = `// SPDX-License-Identifier: MIT
// Generated DEV ONLY data for Foundry, manifest SHA-256 ${manifestSha256}.
pragma solidity 0.8.24;
`;
const solidityHex = (bytes) => `hex"${bytes.slice(2)}"`;

function proofFunction(name, { encoded, publicSignals }) {
  const type = `uint256[${publicSignals.length}]`;
  const data = defaultAbiCoder.encode([type, "bytes"], [publicSignals, encoded]);
  return `    function ${name}() external pure returns (${type} memory, bytes memory) {
        return abi.decode(${solidityHex(data)}, (${type}, bytes));
    }`;
}

function deckFunction(name, deck) {
  const data = defaultAbiCoder.encode(["uint256[208]"], [deck.flat()]);
  return `    function ${name}() external pure returns (uint256[208] memory) {
        return abi.decode(${solidityHex(data)}, (uint256[208]));
    }`;
}

function shareData(shares) {
  return defaultAbiCoder.encode(
    [`uint256[12][${shares.length}]`, `bytes[${shares.length}]`],
    [shares.map(({ publicSignals }) => publicSignals), shares.map(({ encoded }) => encoded)]
  );
}

const boardData = shareData(flops.map(([first]) => first));
const keyData = defaultAbiCoder.encode(["uint256[2][3]"], [vector.expected.playerKeys]);

const fixture = `${header}
contract SyntheticCryptoVectors {
${Object.entries(vectors).map(([name, value]) => proofFunction(name, value)).join("\n\n")}

${deckFunction("initialDeck", initialDeck)}

${deckFunction("shuffledDeck", shuffleInput.newDeck)}

    function playerKeys() external pure returns (uint256[2][3] memory) {
        return abi.decode(${solidityHex(keyData)}, (uint256[2][3]));
    }

    function board() external pure returns (uint256[12][3] memory, bytes[3] memory, uint8) {
        (uint256[12][3] memory signals, bytes[3] memory proofs) =
            abi.decode(${solidityHex(boardData)}, (uint256[12][3], bytes[3]));
        return (signals, proofs, ${finalCards[boardPosition]});
    }
}
`;
// Keep the full batch separate from the 208-word deck literals to leave
// room below the EVM deployed code-size limit in an unoptimized build.
const holeFixture = `${header}
contract SyntheticHoleShareVectors {
    function hole() external pure returns (uint256[12][4] memory, bytes[4] memory) {
        return abi.decode(${solidityHex(shareData(holes[0]))}, (uint256[12][4], bytes[4]));
    }
}
`;

const laterFixture = `${header}
contract SyntheticLaterShuffleVectors {
${Object.entries({ ...laterKeys, ...laterShuffles }).map(([name, value]) => proofFunction(name, value)).join("\n\n")}

${deckFunction("secondDeck", secondShuffle.newDeck)}

${deckFunction("finalDeck", finalShuffle.newDeck)}
}
`;

function batchFunction(batches, firstId = 0) {
  return `    function batch(uint8 id) external pure returns (uint256[12][] memory, bytes[] memory) {
${batches.map((shares, offset) => {
    const payload = defaultAbiCoder.encode(
      ["uint256[12][]", "bytes[]"],
      [shares.map(({ publicSignals }) => publicSignals), shares.map(({ encoded }) => encoded)]
    );
    return `        if (id == ${firstId + offset}) return abi.decode(${solidityHex(payload)}, (uint256[12][], bytes[]));`;
  }).join("\n")}
        revert("unknown fixture batch");
    }`;
}

const roundFixture = `${header}
contract SyntheticShareRoundVectors {
${batchFunction([...holes, ...flops])}

    function cardAt(uint8 index) external pure returns (uint8) {
        bytes memory cards = hex"${Buffer.from(finalCards).toString("hex")}";
        return uint8(cards[index]);
    }
}
`;
const lateRoundFixture = `${header}
contract SyntheticLateShareVectors {
${batchFunction([...turns, ...rivers, ...showdown], 6)}
}
`;

async function replace(path, data) {
  await writeFile(path + ".pending", data);
  await rename(path + ".pending", path);
}

await mkdir(verifierDir, { recursive: true });
await mkdir(fixtureDir, { recursive: true });
for (const [name, { solidity }] of Object.entries(artifacts)) {
  await replace(join(verifierDir, `${name}Verifier.sol`), solidity);
}
async function writePoseidonFixture(name, code) {
  const poseidonCode = `${header}
contract ${name} {
    function code() external pure returns (bytes memory) {
        return ${solidityHex(code)};
    }
}
`;
  await replace(join(fixtureDir, `${name}.sol`), poseidonCode);
}

for (const arity of [2, 5]) {
  // Keep the reference runtime for differential and gas tests.
  await writePoseidonFixture(`Poseidon${arity}InitCode`, poseidonContract.createCode(arity));
}
const { hash2Init, hash5InitPrefix } = poseidonEvmRelease();
await writePoseidonFixture("PokerPoseidon2InitCode", hash2Init);
// Solidity's fixture wrappers have their own EIP-170 limit. Reassemble
// the chunks and append the Poseidon2 address before CREATE.
const split = 2 + 2 * 13_000;
await writePoseidonFixture("PokerPoseidon5InitCodeFirst", hash5InitPrefix.slice(0, split));
await writePoseidonFixture("PokerPoseidon5InitCodeLast", "0x" + hash5InitPrefix.slice(split));
await replace(join(fixtureDir, "SyntheticCryptoVectors.sol"), fixture);
await replace(join(fixtureDir, "SyntheticLaterShuffleVectors.sol"), laterFixture);
await replace(join(fixtureDir, "SyntheticHoleShareVectors.sol"), holeFixture);
await replace(join(fixtureDir, "SyntheticShareRoundVectors.sol"), roundFixture);
await replace(join(fixtureDir, "SyntheticLateShareVectors.sol"), lateRoundFixture);
console.log(`Prepared DEV ONLY Foundry fixtures for manifest ${manifestSha256}`);
