// Read-only probe. Provider errors can contain the private RPC URL.
import { MANAGED_CHECKPOINT_MODE, managedValidationProvider, readNodeHeads } from "../src/sepolia-release.mjs";

try {
  const provider = managedValidationProvider(process.env.MP_MANAGED_VALIDATION_RPC);
  const { safe, latest } = await readNodeHeads(provider, undefined, MANAGED_CHECKPOINT_MODE);
  console.log(JSON.stringify({
    chainId: 421614,
    safeBlock: safe.number,
    latestBlock: latest.number,
    safeLagSeconds: latest.timestamp - safe.timestamp
  }, null, 2));
} catch {
  console.error("Managed RPC check failed. Verify MP_MANAGED_VALIDATION_RPC, Sepolia chain ID, and fresh safe/latest block support.");
  process.exitCode = 1;
}
