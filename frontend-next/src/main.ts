// Entry point. Startup checks are those of the audited frontend/src/main.ts:
// the OIDC callback popup relays and stops (FS-12 pinned match origin), a
// framed document is never isolated (FS-20), and the bundled deployment must
// match this build's circuit pin (FS-29). The screens are new (appShell.ts).
import { assertReleaseProfile, parseDeployment, type Deployment } from "./config/deployment";
import pin from "./generated/circuit-pin.json";
import { browserChannel, createServices, redirectUriOf } from "./app/wiring";
import { isFramed, originIsolation, startupCallback } from "./app/originIsolation";
import { mountApp, mountCallbackNotice } from "./app/appShell";
import { ProverClient, type WorkerLike } from "./prover/client";

const app = document.getElementById("app");
if (!app) throw new Error("Missing #app");

const isolation = originIsolation(location, __MP_MATCH_ORIGIN__, isFramed(window));

if (startupCallback(location, history, browserChannel, isolation) === "relayed") {
  mountCallbackNotice(app, () => window.close());
} else {
  const client = new ProverClient({
    createWorker: () =>
      new Worker(new URL("./prover/worker.ts", import.meta.url), { type: "module" }) as unknown as WorkerLike,
    artifactBase: new URL("./circuits/", document.baseURI).href
  });

  let deployment: Deployment | undefined;
  let configError = false;
  try {
    deployment = __MP_DEPLOYMENT__ === null ? undefined : parseDeployment(JSON.parse(__MP_DEPLOYMENT__));
    if (deployment) assertReleaseProfile(deployment, pin);
  } catch {
    deployment = undefined;
    configError = true;
  }

  const services = deployment
    ? createServices(deployment, client, {
        redirectUri: redirectUriOf(location),
        injected: (window as { ethereum?: unknown }).ethereum,
        openWindow: (url) => window.open(url, "mental-poker-login", "popup,width=480,height=680"),
        channel: browserChannel,
        isolation
      })
    : undefined;

  // Service B serves the same bundle under /proof/, with read-only access.
  const proofLobby = import.meta.env.VITE_LOCAL_POKER === "1" &&
    location.origin === "http://localhost:9192" && location.pathname === "/proof/" &&
    !isFramed(window) && __MP_MATCH_ORIGIN__ ? new URL("/", __MP_MATCH_ORIGIN__).href : undefined;
  if (proofLobby) {
    document.documentElement.classList.add("proof-service");
    document.title = "공개 검증 · 경기 검증 센터";
  }
  mountApp(app, { client, ...(services ? { services } : {}), configError, proofLobby });
}
