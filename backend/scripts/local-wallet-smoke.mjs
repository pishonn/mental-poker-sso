// Normal-path smoke test. Creates its own isolated Anvil and synthetic wallets;
// never uses a live chain, external credentials or an existing service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { deployLocal } from '../src/deploy-local.mjs';
import { assertLocalAnvil, loopbackAnvilProvider } from '../src/local-release.mjs';

const { Contract, Wallet, utils } = createRequire(import.meta.url)('ethers');
const artifactPath = new URL('../../contracts/out/PokerTable.sol/PokerTable.json', import.meta.url);
const serverPath = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const children = new Set();
let stage = 'initialization';

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
function launch(executable, args, env) {
  const child = spawn(executable, args, { env, stdio: 'ignore' });
  children.add(child);
  child.once('close', () => children.delete(child));
  child.once('error', () => children.delete(child));
  return child;
}
async function ready(child, probe) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) throw new Error('Child exited');
    if (await probe().catch(() => false)) return;
    await delay(100);
  }
  throw new Error('Service did not become ready');
}
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const closed = new Promise(resolve => child.once('close', resolve));
  child.kill('SIGTERM');
  await Promise.race([closed, delay(1000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await closed;
}
function childEnvironment(extra = {}) {
  return { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...extra };
}
async function post(url, address, body) {
  const response = await fetch(url, { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${address}`, Origin: 'http://localhost:5173'
  }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, 'Admission HTTP response');
  return response.json();
}

const dir = await mkdtemp(join(tmpdir(), 'mp-wallet-smoke-'));
try {
  const rpcPort = await freePort();
  const rpcUrl = `http://127.0.0.1:${rpcPort}`;
  const chain = launch('anvil', ['--host', '127.0.0.1', '--port', String(rpcPort), '--chain-id', '31337', '--hardfork', 'cancun', '--gas-limit', '30000000', '--quiet'], childEnvironment());
  const provider = loopbackAnvilProvider(rpcUrl);
  stage = 'isolated Anvil startup';
  await ready(chain, async () => { await assertLocalAnvil(provider); return true; });
  const artifact = JSON.parse(await readFile(artifactPath, 'utf8'));
  for (const seatCount of [3, 4]) {
    stage = `${seatCount} seats: deployment`;
    const issuer = Wallet.createRandom();
    const checkpoint = Wallet.createRandom();
    const deployment = await deployLocal({ rpcUrl, issuer: issuer.address, checkpointSigner: checkpoint.address, seatCount });
    const configPath = join(dir, `release-${seatCount}.json`);
    await writeFile(configPath, JSON.stringify(deployment), { mode: 0o600 });
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    stage = `${seatCount} seats: admission startup`;
    const server = launch(process.execPath, [serverPath], childEnvironment({
      MP_CHAIN_ID: '31337', MP_PORT: String(port), MP_ORIGINS: 'http://localhost:5173',
      MP_TABLE_ADDRESS: deployment.tableAddress, MP_ANVIL_RPC: rpcUrl,
      MP_ISSUER_PRIVATE_KEY: issuer.privateKey, MP_CHECKPOINT_PRIVATE_KEY: checkpoint.privateKey,
      MP_LOCAL_RELEASE_FILE: configPath, MP_ACCOUNT_KEY_HEX: randomBytes(32).toString('hex'),
      MP_ADMISSION_DB: join(dir, `admission-${seatCount}.sqlite`)
    }));
    await ready(server, async () => (await fetch(base, { signal: AbortSignal.timeout(500) })).status === 404);
    const table = new Contract(deployment.tableAddress, artifact.abi, provider);
    assert.equal(Number(await table.seatCount()), seatCount);
    const wallets = Array.from({ length: seatCount }, () => Wallet.createRandom().connect(provider));
    const gasWallet = provider.getSigner(0);
    const [epoch] = await table.currentEpoch();
    for (const [index, wallet] of wallets.entries()) {
      stage = `${seatCount} seats: wallet ${index + 1} admission and queue`;
      await (await gasWallet.sendTransaction({ to: wallet.address, value: utils.parseEther('1') })).wait();
      const challenge = await post(base + '/v1/wallet/challenge', wallet.address, {
        wallet: wallet.address, chainId: '31337', epoch: epoch.toString(), maxWei: utils.parseEther('0.001').toString()
      });
      const { domain, types, message } = challenge.typedData;
      const signature = await wallet._signTypedData(domain, { WalletBinding: types.WalletBinding }, message);
      const ticket = await post(base + '/v1/wallet/bind', wallet.address, { challengeId: challenge.challengeId, signature });
      const receipt = await (await table.connect(wallet).joinQueue(ticket.admission, ticket.issuerSig)).wait();
      assert.equal(receipt.status, 1);
      assert.equal(await table.reservedWallets(wallet.address), true);
    }
    stage = `${seatCount} seats: match formation`;
    const [, , seedBlock] = await table.currentEpoch();
    const height = await provider.getBlockNumber();
    const mine = Number(seedBlock) - height + 1;
    if (mine > 0) await provider.send('anvil_mine', [utils.hexValue(mine)]);
    const formed = await (await table.connect(gasWallet).finalizeMatch(epoch)).wait();
    const event = formed.events.find(e => e.event === 'MatchFormed');
    assert.ok(event);
    assert.equal(event.args.seats.length, seatCount);
    stage = `${seatCount} seats: funding`;
    for (const wallet of wallets) {
      assert.ok(event.args.seats.includes(wallet.address));
      await (await table.connect(wallet).fundMatch(event.args.matchId, { value: event.args.stakeWei })).wait();
    }
    const match = await table.getMatch(event.args.matchId);
    assert.equal(Number(match.fundedMask), (1 << seatCount) - 1);
    assert.equal(Number(match.pendingMask), (1 << seatCount) - 1);
    assert.equal(Number(match.status), 2);
    console.log(`${seatCount}-seat LOCAL normal-path: contract deployment, wallet admission, matching and funding PASS`);
    await stop(server);
  }
  console.log('LOCAL WALLET SMOKE: PASS (no shuffle, showdown or external release tested)');
} catch {
  console.error(`LOCAL WALLET SMOKE: FAIL (${stage})`);
  process.exitCode = 1;
} finally {
  await Promise.all([...children].map(stop));
  await rm(dir, { recursive: true, force: true });
}
