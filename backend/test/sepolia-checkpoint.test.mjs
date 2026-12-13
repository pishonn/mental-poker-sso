// Unit fixtures only: none are published contracts, real trusted-setup
// artifacts, live network results or actual deployment approvals.
import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { sha256 } from "../../circuits/lib/dev-evm-release.mjs";
import { PUBLIC_SETUP, SOLO_SETUP } from "../../circuits/lib/public-release.mjs";
import { proofRoles, localLibraries } from "../src/local-release.mjs";
import { createSepoliaShowdownCheckpoint } from "../src/sepolia-checkpoint.mjs";
import { BROWSER_RPC_MODE, CHECKPOINT_MODE, MANAGED_CHECKPOINT_MODE, PLAYER_NODE_MODE, makePublicDeployment, managedValidationProvider, readPublicDeployment,
  readNodeHeads, threeWalletDemoEnabled, validationNodeProvider, validationProviderForRelease } from "../src/sepolia-release.mjs";
import { SHOWDOWN_TYPES, showdownDomain } from "../src/showdown-checkpoint.mjs";
import { createHandler, createPublicRequestGate } from "../src/http.mjs";
import { RequestError } from "../src/admission.mjs";
const { Wallet, BigNumber, utils } = createRequire(import.meta.url)("ethers");
const signer = Wallet.createRandom(), issuer = Wallet.createRandom();
const hex = (n, l = 32) => "0x" + n.toString(16).padStart(2, "0").repeat(l);
const table = hex(1,20), actor = hex(2,20), now = () => 1_000_000;
const release = { chainId: 421614, table, checkpointSigner: signer.address, checkpointMode: CHECKPOINT_MODE };
const request = { matchId: hex(5), actor, nonce: hex(6) };
function fixture(n = 3) {
  const view = { status: 2, phase: 5, street: 3, actorSeat: 255, handId: 1, seq: 17,
    seats: Array.from({length:n},(_,i)=>hex(i+2,20)), seatCount: n, deadline: BigNumber.from(1500), deckRoot: BigNumber.from(9),
    pendingMask: (1<<n)-1, foldedMask: 0, openedCards: [...Array(2*n).fill(255),0,1,2,3,4] };
  return { safe: { block: { number: 20, hash: hex(20), timestamp: 900 }, view: {...view}, forfeitedMask: 0 },
    latest: { block: { number: 31, hash: hex(31), timestamp: 1000 }, view: {...view}, forfeitedMask: 0 } };
}
function checkpoint(state, opts={}) {
  return createSepoliaShowdownCheckpoint({release, signer, now, readCanonical: async()=>state, ...opts});
}
test("Sepolia signs only a safe-confirmed eligible showdown, with latest snapshot and distinct domain", async () => {
  for(const n of [3,4]) {
    const state = fixture(n); state.latest.view.pendingMask &= ~2; // another seat already completed
    const {checkpoint: cp, signature} = await checkpoint(state)(request);
    assert.equal(cp.blockNumber,31); assert.equal(cp.pendingMask,state.latest.view.pendingMask); assert.equal(cp.expiresAt,1015);
    assert.equal(utils.verifyTypedData(showdownDomain(release),SHOWDOWN_TYPES,cp,signature),signer.address);
    assert.notEqual(utils.verifyTypedData(showdownDomain({...release,chainId:31337}),SHOWDOWN_TYPES,cp,signature),signer.address);
  }
});
test("withhold public signature on disagreement, ineligible seat, stale node or insufficient deadline", async () => {
  for (const mutate of [s=>s.safe.view.phase=4,s=>s.latest.view.handId=2,s=>s.latest.view.seq=18,s=>s.latest.view.deckRoot=BigNumber.from(10),
    s=>s.latest.view.foldedMask=1,s=>s.safe.view.pendingMask=6,s=>s.latest.forfeitedMask=1,
    s=>s.latest.view.openedCards=[255,255,255,255,255,255,0,1,2,3,3],s=>s.latest.block.timestamp=700,
    s=>s.latest.block.timestamp=1050,s=>s.safe.block.number=32,s=>{s.latest.view.deadline=BigNumber.from(1030);s.safe.view.deadline=BigNumber.from(1030)},
    s=>{s.safe.view.pendingMask=1;s.latest.view.pendingMask=3}]) {
    const state = fixture(); mutate(state); await assert.rejects(checkpoint(state)(request),{ status:409,code:"showdown_unavailable" });
  }
  await assert.rejects(checkpoint(fixture())({...request,nonce:"0x01"}),{status:400});
  await assert.rejects(checkpoint(fixture(),{readCanonical:async()=>{throw Error("node offline")}})(request));
});
test("managed checkpoints retain state checks and use a distinct signature domain", async () => {
  const managed = { ...release, checkpointMode: MANAGED_CHECKPOINT_MODE };
  const { checkpoint: cp, signature } = await checkpoint(fixture(), { release: managed })(request);
  assert.equal(utils.verifyTypedData(showdownDomain(managed), SHOWDOWN_TYPES, cp, signature), signer.address);
  assert.notEqual(utils.verifyTypedData(showdownDomain(release), SHOWDOWN_TYPES, cp, signature), signer.address);
  const disagreement = fixture();
  disagreement.safe.view.phase = 4;
  await assert.rejects(checkpoint(disagreement, { release: managed })(request), { status: 409 });
});
function rpcProvider({ syncing=false, chain="0x66eee", client="nitro/v3.0.0", reorg=false, stale=false, unsafe=false }={}) {
 const blocks={safe:{number:"0x14",timestamp:"0x384",hash:hex(20)},latest:{number:"0x1f",timestamp:stale?"0x200":"0x3e8",hash:hex(31)}};
 return {async send(method,args){if(method==="eth_chainId")return chain;if(method==="web3_clientVersion")return client;if(method==="eth_syncing")return syncing;
    if(method==="eth_getBlockByNumber") {const tag=args[0];if(tag==="safe"&&unsafe)return null;if(tag==="safe"||tag==="latest")return blocks[tag];
      if(tag==="0x14")return reorg?{...blocks.safe,hash:hex(50)}:blocks.safe;if(tag==="0x1f")return blocks.latest;} throw Error(method);}};
}
test("node health requires actual safe/latest responses and consistent pinned block identities",async()=>{
 const ok=await readNodeHeads(rpcProvider(),now);assert.equal(ok.safe.number,20);assert.equal(ok.latest.number,31);
 for(const args of [{syncing:true},{chain:"0x7a69"},{client:"anvil/v1.0"},{reorg:true},{stale:true},{unsafe:true}]) await assert.rejects(readNodeHeads(rpcProvider(args),now));
 for(const url of ["https://remote.example.test","http://192.168.1.1:8547","http://localhost:8547","http://127.0.0.1/path","http://127.0.0.1:8547/?key=1"]) assert.throws(()=>validationNodeProvider(url));
 assert.ok(validationNodeProvider("http://127.0.0.1:8547"));
});
test("managed RPC accepts fresh pinned Sepolia heads without node administration methods", async () => {
  const checks = (args) => ({
    send(method, params) {
      if (method === "web3_clientVersion" || method === "eth_syncing") throw Error("unsupported");
      return rpcProvider(args).send(method, params);
    }
  });
  await assert.rejects(readNodeHeads(checks({}), now), /unsupported/);
  const ok = await readNodeHeads(checks({}), now, MANAGED_CHECKPOINT_MODE);
  assert.equal(ok.safe.number, 20);
  for (const args of [{ chain: "0x1" }, { reorg: true }, { stale: true }, { unsafe: true }]) {
    await assert.rejects(readNodeHeads(checks(args), now, MANAGED_CHECKPOINT_MODE));
  }
});
test("managed RPC selection requires a solo opt-in and a private HTTPS URL", () => {
  const managedUrl = "https://provider.example.test/path/fixture?token=synthetic";
  const env = { MP_SEPOLIA_PROFILE: "solo-demo", MP_MANAGED_VALIDATION_RPC: managedUrl, MP_VALIDATION_RPC: "http://127.0.0.1:8547" };
  const managed = { ...release, checkpointMode: MANAGED_CHECKPOINT_MODE };
  assert.equal(validationProviderForRelease(env, managed, "https://rpc.example.test").connection.url, managedUrl);
  assert.equal(validationProviderForRelease(env, release).connection.url, env.MP_VALIDATION_RPC + "/");
  assert.throws(() => validationProviderForRelease({ ...env, MP_SEPOLIA_PROFILE: "public" }, managed));
  assert.throws(() => validationProviderForRelease({ ...env, MP_MANAGED_VALIDATION_RPC: undefined }, managed));
  assert.throws(() => managedValidationProvider(managedUrl, managedUrl), /distinct public/);
  for (const url of ["http://provider.example.test", "https://127.0.0.1/rpc", "https://[::1]/", "https://user:pw@rpc.example.test", "https://provider.example.test/rpc#x"]) {
    assert.throws(() => managedValidationProvider(url));
  }
});
const roles=[...Object.keys(proofRoles),...localLibraries];
function deploymentFixture(){
 const dependencies=Object.fromEntries(roles.map((role,i)=>[role,{address:hex(i+30,20),runtimeKeccak256:hex(i+30)}]));
 const record={chainId:421614, tableAddress:table,issuerAddress:issuer.address,deploymentBlock:10,
   proof:Object.fromEntries(Object.keys(proofRoles).map(role=>[role,dependencies[role].address])),setup:"PUBLIC CEREMONY",
   release:{schemaVersion:1,manifestSha256:"ab".repeat(32),deploymentBlockHash:hex(10),tableRuntimeKeccak256:hex(11),dependencies}};
 const recordBytes=Buffer.from(JSON.stringify(record));
 const settings={contractRecordBytes:recordBytes,approvedReleaseSha256:sha256(recordBytes),approvedManifestSha256:record.release.manifestSha256,
   checkpointSigner:signer.address,rpcUrl:"https://rpc.example.test/rpc",admissionUrl:"https://api.example.test",matchOrigin:"https://game.example.test"};
 return {settings,record};
}
test("final public deployment requires approved record/pin, distinct signer and exact independent HTTPS origins",()=>{
 const {settings}=deploymentFixture();const bytes=makePublicDeployment(settings);const result=readPublicDeployment(bytes,sha256(bytes),settings.approvedManifestSha256);
 assert.equal(result.release.checkpointMode,CHECKPOINT_MODE); assert.equal(result.release.checkpointSigner,signer.address);
 for(const overrides of [{approvedReleaseSha256:"cd".repeat(32)},{approvedManifestSha256:"cd".repeat(32)},{checkpointSigner:issuer.address},
   {matchOrigin:settings.admissionUrl},{matchOrigin:"http://game.example.test"},{matchOrigin:"https://game.example.test/ipfs/cid"},
   {rpcUrl:"http://127.0.0.1:8547"},{admissionUrl:"https://127.0.0.1"}]) assert.throws(()=>makePublicDeployment({...settings,...overrides}));
 assert.throws(()=>readPublicDeployment(bytes,"00".repeat(32),settings.approvedManifestSha256));
});
test("solo Sepolia label requires a corresponding opt-in for contract records and backend config", () => {
  const { settings, record } = deploymentFixture();
  const contractRecordBytes = Buffer.from(JSON.stringify({ ...record, setup: SOLO_SETUP }));
  const solo = { ...settings, contractRecordBytes, approvedReleaseSha256: sha256(contractRecordBytes) };
  assert.throws(() => makePublicDeployment(solo), /selected Sepolia profile/);
  const bytes = makePublicDeployment({ ...solo, setup: SOLO_SETUP });
  assert.throws(() => readPublicDeployment(bytes, sha256(bytes), solo.approvedManifestSha256), /selected Sepolia profile/);
  assert.equal(readPublicDeployment(bytes, sha256(bytes), solo.approvedManifestSha256, SOLO_SETUP).config.setup, SOLO_SETUP);
});
test("three-wallet matchmaking requires explicit opt-in on the local solo Sepolia origins", () => {
  const env = { MP_SEPOLIA_DEMO_THREE_WALLETS: "1" };
  const profile = { chainId: 421614, config: { setup: SOLO_SETUP }, matchOrigin: "https://play.mental-poker.test:9543",
    admissionUrl: "https://api.mental-poker.test:9544" };
  assert.equal(threeWalletDemoEnabled({}, profile), false);
  assert.equal(threeWalletDemoEnabled(env, profile), true);
  for (const other of [{ chainId: 31337 }, { config: { setup: PUBLIC_SETUP } },
    { matchOrigin: "https://game.example.test" }, { admissionUrl: "https://api.example.test" }]) {
    assert.throws(() => threeWalletDemoEnabled(env, { ...profile, ...other }), /local solo Sepolia demo/);
  }
});
test("player-node deployment pins the loopback verifier and requires no operator showdown signer", () => {
  const { settings } = deploymentFixture();
  const direct = { ...settings, checkpointSigner: undefined, checkpointMode: PLAYER_NODE_MODE, showdownRpcUrl: "http://127.0.0.1:8547" };
  const bytes = makePublicDeployment(direct);
  const { release, config } = readPublicDeployment(bytes, sha256(bytes), direct.approvedManifestSha256);
  assert.equal(release.checkpointMode, PLAYER_NODE_MODE);
  assert.equal(release.checkpointSigner, undefined);
  assert.equal(config.showdownRpcUrl, direct.showdownRpcUrl);
  assert.throws(() => makePublicDeployment({ ...direct, checkpointSigner: settings.checkpointSigner }));
  assert.throws(() => makePublicDeployment({ ...direct, showdownRpcUrl: settings.rpcUrl }));
  assert.throws(() => makePublicDeployment({ ...direct, showdownRpcUrl: undefined }));
});
test("only a solo deployment can pin managed checkpoints and the public config carries the mode only", () => {
  const { settings, record } = deploymentFixture();
  const managed = { ...settings, checkpointMode: MANAGED_CHECKPOINT_MODE };
  assert.throws(() => makePublicDeployment(managed), /only for the solo/);
  const contractRecordBytes = Buffer.from(JSON.stringify({ ...record, setup: SOLO_SETUP }));
  const solo = { ...managed, contractRecordBytes, approvedReleaseSha256: sha256(contractRecordBytes), setup: SOLO_SETUP };
  const bytes = makePublicDeployment(solo);
  const { release, config } = readPublicDeployment(bytes, sha256(bytes), solo.approvedManifestSha256, SOLO_SETUP);
  assert.equal(release.checkpointMode, MANAGED_CHECKPOINT_MODE);
  assert.equal(config.rpcUrl, settings.rpcUrl);
  assert.equal(config.managedValidationRpc, undefined);
  assert.equal(config.release.managedValidationRpc, undefined);
  assert.throws(() => makePublicDeployment({ ...solo, managedValidationRpc: solo.rpcUrl + "?token=synthetic" }), /distinct public/);
});
test("direct browser RPC is solo-only and uses a separate server-side provider without a signer", () => {
  const { settings, record } = deploymentFixture();
  const browser = { ...settings, checkpointSigner: undefined, checkpointMode: BROWSER_RPC_MODE };
  assert.throws(() => makePublicDeployment(browser), /solo demo profile/);
  const contractRecordBytes = Buffer.from(JSON.stringify({ ...record, setup: SOLO_SETUP }));
  const solo = { ...browser, contractRecordBytes, approvedReleaseSha256: sha256(contractRecordBytes), setup: SOLO_SETUP };
  const bytes = makePublicDeployment(solo);
  const { release, config } = readPublicDeployment(bytes, sha256(bytes), solo.approvedManifestSha256, SOLO_SETUP);
  assert.equal(release.checkpointMode, BROWSER_RPC_MODE);
  assert.equal(release.checkpointSigner, undefined);
  assert.equal(config.showdownRpcUrl, undefined);
  const env = { MP_SEPOLIA_PROFILE: "solo-demo", MP_MANAGED_VALIDATION_RPC: "https://server-rpc.example.test" };
  assert.equal(validationProviderForRelease(env, release, config.rpcUrl).connection.url, new URL(env.MP_MANAGED_VALIDATION_RPC).href);
  assert.throws(() => makePublicDeployment({ ...solo, checkpointSigner: settings.checkpointSigner }));
  assert.throws(() => makePublicDeployment({ ...solo, managedValidationRpc: solo.rpcUrl }), /distinct public/);
  const officialRpc = "https://sepolia-rollup.arbitrum.io/rpc";
  assert.doesNotThrow(() => makePublicDeployment({ ...solo, rpcUrl: officialRpc, managedValidationRpc: officialRpc }));
  assert.equal(validationProviderForRelease({ ...env, MP_MANAGED_VALIDATION_RPC: officialRpc },
    release, officialRpc).connection.url, officialRpc);
  assert.throws(() => makePublicDeployment({ ...solo, rpcUrl: officialRpc,
    managedValidationRpc: officialRpc + "?token=synthetic" }), /distinct public/);
});
test("public API separates local and public routes; blocks admissions while node unavailable; bounds concurrent work",async()=>{
 let checked=0;
 const handler=createHandler({ service:{challenge(){throw Error("must not issue")}}, verifyBearer:async()=>"wallet:test", origins:["https://game.example.test"],
   publicAuthority:{ checkpoint:async()=>({ok:true}),status:async()=>({ready:true}),beforeAdmission:async()=>{checked++;throw new RequestError(503,"validation_node_unavailable")} },requestGate:createPublicRequestGate() });
 async function call(url,body){const req={url,method:"POST",headers:{origin:"https://game.example.test","content-type":"application/json"},iterator:()=>[Buffer.from(JSON.stringify(body))].values(),resume(){}};
   const res={setHeader(){},end(text){this.body=JSON.parse(text)},destroyed:false};await handler(req,res);return res;}
 assert.equal((await call("/v1/local/showdown-checkpoint",request)).statusCode,404);
 assert.equal((await call("/v1/sepolia/showdown-checkpoint",request)).statusCode,200);
 assert.equal((await call("/v1/sepolia/status",{})).statusCode,200);
 assert.equal((await call("/v1/wallet/challenge",{wallet:actor,chainId:"421614",epoch:"1",maxWei:"1"})).statusCode,503);assert.equal(checked,1);
 let ms=0;const gate=createPublicRequestGate({perSecond:2,concurrent:1,now:()=>ms});const done=gate();assert.throws(gate,{status:429});done();gate()();assert.throws(gate,{status:429});ms=1001;gate()();
});
