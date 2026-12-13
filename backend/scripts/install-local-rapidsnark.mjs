import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [directory, ...extra] = process.argv.slice(2);
assert.ok(directory && !extra.length, "Usage: node backend/scripts/install-local-rapidsnark.mjs DIRECTORY");
const release = "v0.0.8";
const builds = {
  arm64: ["arm64", "dbd2c1498663223232f9c3ad02259d2839e62e784e9b1f6a0e9bd5070443990d"],
  x64: ["x86_64", "df116044e6edfd409aa198a9bc828f0f038ddfeaa3243d350460da3a08376631"]
};
assert.ok(process.platform === "darwin" && builds[process.arch], "The bundled local prover supports macOS arm64 and x64");
const [arch, digest] = builds[process.arch];
const packageName = `rapidsnark-macOS-${arch}-${release}`;
const output = resolve(directory);
const binary = join(output, "bin", "mental-poker-rapidsnark");
if (await stat(binary).catch(() => undefined)) {
  console.log(binary);
} else {
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(join(dirname(output), ".rapidsnark-"));
  try {
    const url = `https://github.com/iden3/rapidsnark/releases/download/${release}/${packageName}.zip`;
    const response = await fetch(url, { signal: AbortSignal.timeout(45_000) });
    assert.ok(response.ok, "RapidSNARK download failed");
    const archive = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash("sha256").update(archive).digest("hex"), digest, "Unexpected RapidSNARK archive");
    const zip = join(temporary, "release.zip");
    await writeFile(zip, archive, { mode: 0o600 });
    execFileSync("unzip", ["-q", zip, "-d", temporary]);
    const library = join(temporary, packageName);
    const source = fileURLToPath(new URL("./rapidsnark-stdio.c", import.meta.url));
    execFileSync("clang", ["-O2", "-I", join(library, "include"), source, "-L", join(library, "lib"),
      "-lrapidsnark", "-Wl,-rpath,@loader_path/../lib", "-o", join(library, "bin", "mental-poker-rapidsnark")], { stdio: "inherit" });
    await rename(library, output);
    console.log(binary);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
