import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { preview } from "../../frontend-next/node_modules/vite/dist/node/index.js";
import { nativeShuffleHandler } from "../src/native-shuffle.mjs";

const [dist, executable, log, origin] = process.argv.slice(2);
const address = new URL(origin);
const native = nativeShuffleHandler({ executable, circuits: join(dist, "circuits"), origin,
  onProof: () => void appendFile(log, "shuffle\n", { mode: 0o600 }).catch(() => {}) });
await preview({
  build: { outDir: dist },
  preview: { host: address.hostname, port: Number(address.port), strictPort: true },
  plugins: [{
    name: "local-native-shuffle-test",
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        void native(req, res).then((handled) => { if (!handled) next(); }, next);
      });
    }
  }]
});
