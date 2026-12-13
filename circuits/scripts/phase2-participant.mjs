import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { zKey } from "snarkjs";

const phase1 = "powersOfTau28_hez_final_18.ptau";
const phase1Sha256 = "e970efa7774da80101e0ac336d083ef3339855c98112539338d706b2b89ac694";
const ceremony = "mental-poker-sepolia-phase2-v1";
const pinned = {
  keyOwnership: {
    r1cs: "332295c36a3f9c230ada511a865244f6be29c4a9b86a498960fffcfc8ef62a22",
    initial: "110d388b3b5b054118f881d58abe6219fe31dbcc9b970ab72cf6eb537552b822"
  },
  shuffle: {
    r1cs: "ccacf23ed27ae20047955aabc0dd6f4736623d22b310c0eaf655bbd317afc047",
    initial: "ef1b25405238d486c4665ab311aecc72e183504cfba804f2c3aec53de2253245"
  },
  decryptShare: {
    r1cs: "ffb6d43555c5cf752073bd535258e8450a6f9e05c7c0248912f7bb4f8fd65698",
    initial: "ba7954b0e8077cb1bb6c438e6926e3a592cae2c275f18c6ee41fb7741569b114"
  }
};
const circuits = Object.keys(pinned);
const r1cs = name => join("r1cs", name + ".r1cs");
const initial = name => join("initial-zkeys", name + ".initial.zkey");
const key = (dir, name) => join(dir, name + ".zkey");
const participantId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,30}$/;
const shaPattern = /^[a-f0-9]{64}$/;
const contributionPattern = /^[a-f0-9]{128}$/;

async function hash(path) {
  assert.ok((await lstat(path)).isFile(), "Expected a regular file: " + path);
  const digest = createHash("sha256");
  for await (const bytes of createReadStream(path)) digest.update(bytes);
  return digest.digest("hex");
}

async function verifyInputs() {
  assert.equal(await hash(phase1), phase1Sha256, "Phase 1 digest mismatch");
  for (const name of circuits) {
    assert.equal(await hash(r1cs(name)), pinned[name].r1cs, name + ": R1CS digest mismatch");
    assert.equal(await hash(initial(name)), pinned[name].initial, name + ": initial zkey digest mismatch");
  }
}

// The pinned snarkjs verifier emits each cryptographically verified contribution
// as one logger call. Parse its whole entry and compare it with the handoff.
async function verifyZkey(file, name, participants) {
  const verified = [];
  const logger = {
    debug() {},
    warn() {},
    error(message) { console.error(message); },
    info(message) {
      if (!message.startsWith("contribution #")) return;
      const [title, ...lines] = message.split("\n");
      const entry = /^contribution #(\d+) ([a-zA-Z0-9_-]+):$/.exec(title);
      const digest = lines.join("").replace(/\s/g, "");
      assert.ok(entry && lines.length === 4 && contributionPattern.test(digest), "Unexpected snarkjs transcript format");
      verified.push([Number(entry[1]), entry[2], digest]);
    }
  };
  const ok = participants.length === 0
    ? await zKey.verifyFromR1cs(r1cs(name), phase1, file, logger)
    : await zKey.verifyFromInit(initial(name), phase1, file, logger);
  assert.equal(ok, true, name + ": snarkjs verification failed");
  const expected = participants.map(({ id, circuits: entries }, index) => [index + 1, id, entries[name].contributionHash]);
  assert.deepEqual(verified.reverse(), expected, name + ": handoff receipt does not match the verified transcript");
  console.log(name + ": zkey verified (" + participants.length + " contributions)");
}

async function verifyHandoff(dir) {
  if (!dir) {
    for (const name of circuits) await verifyZkey(initial(name), name, []);
    return [];
  }
  const receipt = JSON.parse(await readFile(join(dir, "receipt.json"), "utf8"));
  assert.equal(receipt.ceremony, ceremony, "Unexpected ceremony");
  const participants = receipt.participants;
  assert.ok(Array.isArray(participants) && participants.length > 0, "Missing contribution receipts");
  const ids = new Set();
  for (const { id } of participants) {
    assert.ok(typeof id === "string" && participantId.test(id) && !ids.has(id), "Invalid or repeated participant ID");
    ids.add(id);
  }
  for (const name of circuits) {
    let previous = pinned[name].initial;
    for (const participant of participants) {
      const entry = participant.circuits?.[name];
      assert.ok(entry && entry.inputSha256 === previous && shaPattern.test(entry.outputSha256) &&
        contributionPattern.test(entry.contributionHash), name + ": invalid receipt chain");
      previous = entry.outputSha256;
    }
    assert.equal(await hash(key(dir, name)), previous, name + ": handoff zkey digest mismatch");
    await verifyZkey(key(dir, name), name, participants);
  }
  return participants;
}

async function contribute(id, destination, incoming) {
  assert.ok(typeof id === "string" && participantId.test(id), "Use a public participant ID with letters, digits, dashes or underscores");
  const participants = await verifyHandoff(incoming);
  assert.ok(!participants.some(participant => participant.id === id), "Participant ID is already in this transcript");
  const output = resolve(destination);
  await mkdir(output, { mode: 0o700 });
  const entry = { id, circuits: {} };
  try {
    for (const name of circuits) {
      const source = incoming ? key(incoming, name) : initial(name);
      const file = key(output, name);
      const inputSha256 = await hash(source);
      const expectedInput = participants.at(-1)?.circuits[name].outputSha256 ?? pinned[name].initial;
      assert.equal(inputSha256, expectedInput, name + ": input changed before contribution");
      console.log(name + ": contributing on this device");
      // Additional entropy stays in this process. snarkjs also mixes OS randomness.
      const contributionHash = Buffer.from(await zKey.contribute(source, file, id, randomBytes(64).toString("hex"))).toString("hex");
      entry.circuits[name] = { inputSha256, outputSha256: await hash(file), contributionHash };
      await verifyZkey(file, name, [...participants, entry]);
    }
    await writeFile(join(output, "receipt.json"), JSON.stringify({ ceremony, participants: [...participants, entry] }, null, 2) + "\n", { flag: "wx" });
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
  console.log("Handoff ready: " + output);
}

async function record(dir, path, solo) {
  const participants = await verifyHandoff(dir);
  assert.ok(solo ? participants.length === 1 : participants.length >= 2,
    solo ? "Solo demo needs one contribution per circuit" : "Need at least two independently produced contributions per circuit");
  const record = {
    ...(solo ? { setup: "SOLO SEPOLIA DEMO" } : {}),
    phase1: "https://circom.info/" + phase1 + " sha256=" + phase1Sha256,
    circuits: Object.fromEntries(circuits.map(name => [name, {
      contributions: participants.map(({ id, circuits: entries }) =>
        id + " input=" + entries[name].inputSha256 + " output=" + entries[name].outputSha256 +
        " contribution=" + entries[name].contributionHash)
    }]))
  };
  await writeFile(path, JSON.stringify(record, null, 2) + "\n", { flag: "wx" });
  console.log((solo ? "Solo demo record ready for review: " : "Ceremony record ready for independent review: ") + resolve(path));
}

try {
  const [command, ...args] = process.argv.slice(2);
  await verifyInputs();
  if (command === "verify" && args.length <= 1) await verifyHandoff(args[0]);
  else if (command === "contribute" && [2, 3].includes(args.length)) await contribute(...args);
  else if (["record", "record-solo"].includes(command) && args.length === 2) await record(...args, command === "record-solo");
  else throw new Error("Use verify [handoff], contribute <participant-id> <new-output> [handoff], or record / record-solo <handoff> <record.json>");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  // snarkjs 0.7.5 caches the BN254 worker pool for API use in Node.
  await globalThis.curve_bn128?.terminate();
}
