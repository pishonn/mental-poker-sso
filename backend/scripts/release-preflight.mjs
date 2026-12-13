// Read-only public readiness inventory; never broadcasts, uploads or approves.
// Local records are never promoted. A structural/digest check is not an
// independent ceremony, consensus proof or publication check.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../../circuits/lib/dev-evm-release.mjs';
import { readApprovedPublicManifest, approvedDigest, sepoliaSetup, SOLO_SETUP } from '../../circuits/lib/public-release.mjs';
import { MANAGED_CHECKPOINT_MODE, admissionValidationMode, readPublicDeployment, validationProviderForRelease, verifyPublicNode } from '../src/sepolia-release.mjs';
const root = fileURLToPath(new URL('../../', import.meta.url));
const checks = [];
const add = (name, ready, reason) => checks.push({name,ready,reason});
const id = process.env.MP_PUBLIC_RELEASE_ID;
const setup = sepoliaSetup(process.env.MP_SEPOLIA_PROFILE);
if (id !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)) throw new Error('Invalid release ID');
const dir = id ? join(root,'release-work',id) : undefined;
let manifest, manifestSha256, approvedDeployment;
try {
  if (!dir) throw new Error('No isolated public release selected; local DEV ONLY is never approved.');
  const bytes = await readFile(join(dir,'circuits/build/manifest.json'));
  manifest = readApprovedPublicManifest(bytes, process.env.MP_APPROVED_MANIFEST_SHA256, await readFile(join(root,'circuits/build/manifest.json')), setup);
  manifestSha256 = sha256(bytes);
  if (manifest.ceremony.phase1.sha256 !== approvedDigest(process.env.MP_APPROVED_PTAU_SHA256,'MP_APPROVED_PTAU_SHA256')) throw new Error('Phase 1 approval mismatch');
  add('Approved release manifest',true,'Structure and approval digests match.');
} catch { add('Approved release manifest',false,'Run the selected Sepolia setup workflow and review the exact Phase 1 and manifest digests.'); }
try {
  if (!manifest || !dir) throw new Error();
  approvedDeployment = readPublicDeployment(await readFile(join(dir,'deployment.json')), process.env.MP_APPROVED_DEPLOYMENT_SHA256,manifestSha256, setup);
  add('Public deployment configuration',true,'Sepolia-only config, approved deployment digest, explicit showdown mode and distinct HTTPS origins.');
} catch { add('Public deployment configuration',false,'Contract receipts, verified release identity, showdown configuration and the separately approved deployment config are needed.'); }
try {
  if (!approvedDeployment || !dir) throw new Error();
  const d = JSON.parse(await readFile(join(dir,'frontend-next/dist/deployment.json'),'utf8'));
  if (d.chainId !== 421614 || d.setup !== setup || d.devAccounts !== false || d.release?.manifestSha256 !== manifestSha256 ||
      d.release?.checkpointSigner !== approvedDeployment.release.checkpointSigner?.toLowerCase() ||
      d.showdownRpcUrl !== approvedDeployment.config.showdownRpcUrl ||
      d.release?.checkpointMode !== approvedDeployment.release.checkpointMode || d.matchOrigin !== approvedDeployment.matchOrigin || d.tableAddress !== approvedDeployment.release.table.toLowerCase()) throw new Error();
  add('Frontend build target',true,'Isolated public metadata matches the approved config; still run independent static/IPFS/live checks.');
} catch { add('Frontend build target',false,'No matching isolated public dist. Local dist remains DEV ONLY.'); }
// These are live verification milestones, not booleans that can be cleared
// by renaming a manifest or manually creating a local marker.
add('Setup and verifier provenance',false,setup === SOLO_SETUP
  ? 'Run release:public verify/stage-contracts with MP_SEPOLIA_PROFILE=solo-demo. This profile trusts the single contributor.'
  : 'Run release:public verify/stage-contracts on independently reviewed multiparty inputs.');
let managed;
try {
  if (!approvedDeployment) throw new Error();
  const { release, rpcUrl } = approvedDeployment;
  const mode = admissionValidationMode(process.env, release);
  managed = mode === MANAGED_CHECKPOINT_MODE;
  await verifyPublicNode({ provider: validationProviderForRelease(process.env, release, rpcUrl), release, mode });
  add('Sepolia validation RPC health',true,(managed ? 'Managed RPC' : 'Private Nitro') + ' returned fresh pinned safe/latest state and the expected deployment and policy.');
} catch { add('Sepolia validation RPC health',false,managed
  ? 'Set MP_MANAGED_VALIDATION_RPC to the private Arbitrum Sepolia HTTPS endpoint and verify its safe/latest state.'
  : 'Need an approved deployment and a healthy validation RPC for its checkpoint mode.'); }
add('Sepolia wallet admission and showdown',false,'Requires actual HTTPS service, persistent store, live readiness and 3/4-seat full-hand/recovery verification for the configured showdown mode.');
add('Sepolia deployment and verification',false,'Unsigned plan/receipt verification implemented; actual user-signed transactions and independent identity/cost checks required.');
add('HTTPS and IPFS publication',false,'Isolated build workflow implemented; user must provision dedicated origins, validate HTTPS, publish/pin, independently retrieve and test.');
for(const {name,ready,reason} of checks) console.log(`${ready?'CHECKED':'BLOCKED'} ${name}: ${reason}`);
console.log(setup + ': BLOCKED until external/live gates are reviewed (no broadcast, no upload)');
process.exitCode=2;
