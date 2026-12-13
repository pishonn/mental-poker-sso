import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const frontend = new URL("../../frontend/", import.meta.url);

export async function openBrowserVaultProbe(page, scope) {
  // Reuse the locked browser bundler and the real storage code. The probe runs
  // only in the test tab and returns neither ciphertext nor private values.
  const require = createRequire(new URL("package.json", frontend));
  const { build } = createRequire(require.resolve("vite/package.json"))("esbuild");
  const { outputFiles: [bundle] } = await build({
    stdin: {
      resolveDir: fileURLToPath(frontend),
      contents: `
        import { openIndexedDbBackend } from "./src/secrets/indexedDb";
        import { SecretVault, VaultError } from "./src/secrets/vault";

        export async function open(scope) {
          const backend = await openIndexedDbBackend();
          const vault = await SecretVault.open(backend);
          const id = await SecretVault.recordId(scope);
          return {
            async state() {
              const record = await backend.get(id);
              if (record === undefined) return "missing";
              if (!record || typeof record !== "object") return "unexpected";
              if (record.erased === true && !("iv" in record) && !("ct" in record)) return "erased";
              if (record.iv instanceof Uint8Array && record.ct instanceof Uint8Array) return "sealed";
              return "unexpected";
            },
            async tryObtain() {
              let generated = false;
              try {
                await vault.obtain(scope, () => {
                  generated = true;
                  throw new Error("The generator must never be reached");
                });
                return { generated, reason: "obtained" };
              } catch (error) {
                return { generated, reason: error instanceof VaultError ? error.reason : "unexpected" };
              }
            }
          };
        }
      `
    },
    bundle: true,
    write: false,
    format: "iife",
    globalName: "vaultProbe",
    target: "es2022"
  });
  return page.evaluateHandle(`(() => {
    ${bundle.text}
    return vaultProbe.open(${JSON.stringify(scope)});
  })()`);
}
