import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { ethers } from 'ethers';

const artifactPath = new URL('../../contracts/out/PokerChannelEscrow.sol/PokerChannelEscrow.json', import.meta.url);
const templatePath = new URL('./channel-escrow-deploy.html', import.meta.url);
const outputDirectory = new URL('../../release-work/channel-escrow-wallet/', import.meta.url);
const challengeSeconds = 3600;

const [artifact, template] = await Promise.all([
  readFile(artifactPath, 'utf8').then(JSON.parse),
  readFile(templatePath, 'utf8'),
]);

const constructor = artifact.abi.find((entry) => entry.type === 'constructor');
const immutable = Object.values(artifact.deployedBytecode.immutableReferences ?? {});
const initCode = artifact.bytecode.object;
const runtimeCode = artifact.deployedBytecode.object;
const isBytecode = (value) => /^0x(?:[0-9a-f]{2})+$/.test(value);
if (constructor?.inputs.length !== 1 || constructor.inputs[0].type !== 'uint64'
  || constructor.inputs[0].name !== 'challengeWindow'
  || immutable.length !== 1 || immutable[0].length === 0
  || !isBytecode(initCode) || !isBytecode(runtimeCode)) {
  throw new Error('PokerChannelEscrow build artifact has an unexpected constructor or bytecode.');
}

const encodedWindow = ethers.utils.defaultAbiCoder.encode(['uint64'], [challengeSeconds]).slice(2);
const patched = Buffer.from(runtimeCode.slice(2), 'hex');
for (const { start, length } of immutable[0]) {
  if (!Number.isInteger(start) || start < 0 || length !== 32 || start + length > patched.length
    || patched.subarray(start, start + length).some((byte) => byte !== 0)) {
    throw new Error('Unexpected challengeSeconds immutable reference.');
  }
  patched.set(Buffer.from(encodedWindow, 'hex'), start);
}
const runtime = `0x${patched.toString('hex')}`;
const deployment = {
  contract: 'PokerChannelEscrow',
  challengeSeconds,
  data: initCode + encodedWindow,
  runtime,
  runtimeHash: ethers.utils.keccak256(runtime),
};

const withCode = template.replace('/* DEPLOYMENT_DATA */ null', JSON.stringify(deployment));
const script = withCode.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!script || withCode === template) throw new Error('Deployment HTML template is missing its script or data marker.');
const scriptHash = createHash('sha256').update(script).digest('base64');

await mkdir(outputDirectory, { recursive: true });
const page = new URL('index.html', outputDirectory);
await writeFile(page, withCode.replace('SCRIPT_HASH', `sha256-${scriptHash}`));
process.stdout.write(`${page.pathname}\n`);
