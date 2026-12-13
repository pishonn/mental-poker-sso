import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
export const root = fileURLToPath(new URL("../", import.meta.url));

export function run(command, args, capture = false) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: capture ? "pipe" : "inherit"
  });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error("Tool terminated by " + result.signal);
  if (!capture && result.status !== 0) throw new Error("Tool exited with status " + result.status + ": " + args[0]);
  return result;
}

export function snark(args, capture = false) {
  const cli = join(dirname(require.resolve("snarkjs")), "cli.cjs");
  return run(process.execPath, [cli, ...args], capture);
}
