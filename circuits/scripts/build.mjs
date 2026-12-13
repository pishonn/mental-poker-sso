import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { checkedDevelopmentVerifier, guardDevelopmentVerifier } from "../lib/dev-evm-release.mjs";
import { CIRCUITS, DECK_SIZE, FR, SUBORDER, TREE_SIZE } from "../lib/spec.mjs";
import { root, run, snark } from "./toolchain.mjs";
import { isDevelopmentVerificationKey } from "./verification-key.mjs";

process.chdir(root);

const names = Object.keys(CIRCUITS);
const devPtau = process.env.MP_DEV_PTAU;
const compiler = "node_modules/.bin/circom2";
await access(compiler).catch(() => {
  throw new Error("Circom compiler missing. The orchestrator must prepare circuits npm dependencies with scripts disabled.");
});

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

const recipeFiles = [
  "package.json", "scripts/build.mjs", "scripts/toolchain.mjs", "scripts/verification-key.mjs",
  "lib/spec.mjs", "lib/dev-evm-release.mjs", "src/common.circom",
  ...names.map((name) => "src/" + name + ".circom")
];
const recipe = await Promise.all(recipeFiles.map(sha256));
const lock = await sha256("package-lock.json").catch((error) => {
  if (error.code !== "ENOENT") throw error;
  return "no-lockfile";
});
const ptauSource = devPtau ? await sha256(resolve(devPtau)) : "local-generated";
const sourceSha256 = createHash("sha256").update(JSON.stringify([recipe, lock, ptauSource])).digest("hex");
const outputDir = "build";
const manifestPath = "build/manifest.json";

function artifactPaths(name) {
  return {
    r1cs: name + ".r1cs",
    wasm: name + "_js/" + name + ".wasm",
    zkey: name + ".dev.zkey",
    vkey: name + ".vkey.json",
    solidity: name + "Verifier.sol"
  };
}

async function cachedBuildIsValid() {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.sourceSha256 !== sourceSha256 || manifest.setup !== "DEV ONLY") return false;
    for (const name of names) {
      const paths = artifactPaths(name);
      for (const [kind, path] of Object.entries(paths)) {
        const artifact = manifest.circuits[name].artifacts[kind];
        if (kind === "solidity") {
          checkedDevelopmentVerifier(manifest, name, await readFile(outputDir + "/" + path));
        } else if (artifact.path !== path || await sha256(outputDir + "/" + path) !== artifact.sha256) {
          return false;
        }
      }
      const key = JSON.parse(await readFile(outputDir + "/" + paths.vkey, "utf8"));
      if (!await isDevelopmentVerificationKey(key, CIRCUITS[name].publicSignals.length)) return false;
    }
    return true;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ERR_ASSERTION" ||
        error instanceof SyntaxError || error instanceof TypeError) return false;
    throw error;
  }
}

// Read only section 1 of the Circom R1CS file. Size the local development
// Powers of Tau to the largest circuit, including public input wires.
async function requiredPower(path) {
  const fd = await open(path);
  async function read(length, offset) {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await fd.read(bytes, 0, length, offset);
    if (bytesRead !== length) throw new Error("Truncated R1CS " + path);
    return bytes;
  }
  try {
    const fileHeader = await read(12, 0);
    if (fileHeader.toString("ascii", 0, 4) !== "r1cs") throw new Error("Invalid R1CS " + path);
    let cursor = 12;
    for (let i = 0; i < fileHeader.readUInt32LE(8); i++) {
      const section = await read(12, cursor);
      cursor += 12;
      if (section.readUInt32LE(0) === 1) {
        const fieldSize = (await read(4, cursor)).readUInt32LE();
        const header = await read(28, cursor + 4 + fieldSize);
        const publicOutputs = header.readUInt32LE(4);
        const publicInputs = header.readUInt32LE(8);
        const constraints = header.readUInt32LE(24);
        return Math.ceil(Math.log2(constraints + publicOutputs + publicInputs + 1));
      }
      const sectionSize = Number(section.readBigUInt64LE(4));
      if (!Number.isSafeInteger(sectionSize)) throw new Error("R1CS section offset exceeds safe integer range");
      cursor += sectionSize;
    }
    throw new Error("Missing R1CS header section");
  } finally {
    await fd.close();
  }
}

function generateDevelopmentPowers(power) {
  const stem = "build/dev-only-bn128-" + power;
  const initial = stem + ".initial.ptau";
  const contributed = stem + ".contributed.ptau";
  const pending = stem + ".pending.ptau";
  snark(["powersoftau", "new", "bn128", String(power), initial]);
  snark(["powersoftau", "contribute", initial, contributed, "--name=DEV ONLY", "-e=synthetic-local-demo"]);
  snark(["powersoftau", "prepare", "phase2", contributed, pending]);
  return { initial, contributed, pending };
}

async function buildDevelopmentKey(name, paths, ptau) {
  const temp = await mkdtemp(outputDir + "/.phase2-");
  const initial = temp + "/initial.zkey";
  const zkey = temp + "/" + paths.zkey;
  const vkey = temp + "/" + paths.vkey;
  const verifier = temp + "/" + paths.solidity;
  try {
    snark(["groth16", "setup", outputDir + "/" + paths.r1cs, ptau, initial]);
    // snarkjs 0.7.5 mixes OS randomness with this public entropy label.
    snark(["zkey", "contribute", initial, zkey, "--name=DEV ONLY", "-e=mental-poker-local-phase2"]);
    // The initial key was created from this R1CS and ptau just above. Verify
    // against it directly to avoid regenerating the full shuffle key in memory.
    snark(["zkvi", initial, ptau, zkey]);
    snark(["zkey", "export", "verificationkey", zkey, vkey]);
    const key = JSON.parse(await readFile(vkey, "utf8"));
    if (!await isDevelopmentVerificationKey(key, CIRCUITS[name].publicSignals.length)) {
      throw new Error("Invalid or uncontributed DEV ONLY verification key for " + name);
    }

    snark(["zkey", "export", "solidityverifier", zkey, verifier]);
    await writeFile(verifier, guardDevelopmentVerifier(name, await readFile(verifier, "utf8")));
    for (const file of [paths.zkey, paths.vkey, paths.solidity]) {
      await rename(temp + "/" + file, outputDir + "/" + file);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (await cachedBuildIsValid()) {
  console.log("Using verified local DEV ONLY circuit artifacts");
} else {
  await mkdir(outputDir, { recursive: true });
  await rm(manifestPath, { force: true });
  for (const name of names) {
    run(compiler, ["src/" + name + ".circom", "--r1cs", "--wasm", "--sym", "--O2", "-l", "node_modules", "-o", outputDir]);
  }

  const power = Math.max(12, ...await Promise.all(names.map((name) => requiredPower("build/" + name + ".r1cs"))));
  const ptau = devPtau ? resolve(devPtau) : "build/dev-only-bn128-" + power + ".ptau";
  if (!devPtau) {
    try {
      await access(ptau);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      const { initial, contributed, pending } = generateDevelopmentPowers(power);
      await rename(pending, ptau);
      await Promise.all([rm(initial), rm(contributed)]);
    }
  }

  const circuits = {};
  for (const name of names) {
    const paths = artifactPaths(name);
    await buildDevelopmentKey(name, paths, ptau);
    const entries = Object.entries(paths);
    const artifacts = Object.fromEntries(await Promise.all(entries.map(async ([kind, path]) => [
      kind, { path, sha256: await sha256(outputDir + "/" + path) }
    ])));
    circuits[name] = { ...CIRCUITS[name], artifacts };
  }

  const manifest = {
    schemaVersion: 1,
    protocolVersion: 2,
    setup: "DEV ONLY",
    proofSystem: "groth16",
    pairingCurve: "bn128",
    sourceSha256,
    developmentPowersOfTau: { minimumPower: power, sha256: await sha256(ptau) },
    toolchain: { circom2: "0.2.22", circomlib: "2.0.5", circomlibjs: "0.1.7", snarkjs: "0.7.5" },
    encoding: {
      scalarField: FR.toString(),
      babyJubjubSuborder: SUBORDER.toString(),
      publicValues: "canonical decimal field elements",
      point: "Baby Jubjub affine [x,y], fixed generator circomlib Base8",
      proof: "abi.encode(uint256[2] a,uint256[2][2] b,uint256[2] c); b in snarkjs Solidity order",
      ciphertext: ["Rx", "Ry", "Sx", "Sy"],
      hash: "circomlib Poseidon over BN254 Fr",
      contextTag: "Poseidon(1,ctx)",
      shuffleContextTag: "Poseidon(2,ctx,shufflerPkX,shufflerPkY,0)",
      deck: { size: DECK_SIZE, leafArity: 5, nodeArity: 2, treeSize: TREE_SIZE, padLeaf: "0", depth: 6 }
    },
    circuits
  };
  await writeFile(manifestPath + ".pending", JSON.stringify(manifest, null, 2) + "\n");
  await rename(manifestPath + ".pending", manifestPath);
  console.log("Built local DEV ONLY circuit artifacts");
}
