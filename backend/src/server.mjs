import { createServer } from "node:http";
import { createAdmissionService, RequestError } from "./admission.mjs";
// Keycloak removed (2026-12-01): identity is the wallet (wallet-identity.mjs).
// The Keycloak path is kept below as comments; admission-profile.mjs and
// oidc.mjs are unchanged and still tested.
// import { admissionProfile } from "./admission-profile.mjs";
// import { createTokenVerifier } from "./oidc.mjs";
import { createHandler, createPublicRequestGate } from "./http.mjs";
import { checkWalletSubject, verifyWalletClaim, walletAdmissionProfile } from "./wallet-identity.mjs";
import { configuredShowdownCheckpoint } from "./showdown-checkpoint.mjs";
import { loadLocalMatchPolicy } from "./match-policy.mjs";
import { publicAdmissionProfile, threeWalletDemoEnabled, validationProviderForRelease } from "./sepolia-release.mjs";
import { configuredSepoliaAuthority } from "./sepolia-checkpoint.mjs";
import { configuredMatchmaking } from "./matchmaking.mjs";
import { configuredSessionRelay } from "./session-relay.mjs";
import { loopbackAnvilProvider } from "./local-release.mjs";

async function start(env, initializeOnly) {
  const port = Number(env.MP_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  // Keycloak: const { issuer, chainId, origins, storePath } = admissionProfile(env);
  const publicMode = env.MP_CHAIN_ID === "421614";
  const profile = publicMode ? await publicAdmissionProfile(env) : walletAdmissionProfile(env);
  const localThree = env.MP_LOCAL_THREE_WALLETS === "1" && env.MP_CHAIN_ID === "31337" && profile.chainId === 31337;
  const threeWalletDemo = localThree || threeWalletDemoEnabled(env, profile);
  const { issuer, chainId, origins, storePath } = profile;
  const accountKey = env.MP_ACCOUNT_KEY_HEX;
  if (!accountKey || !/^[a-fA-F0-9]{64}$/.test(accountKey)) throw new Error("Invalid account key");
  // Keycloak:
  // const verifyBearer = createTokenVerifier({
  //   issuer,
  //   audience: env.MP_OIDC_AUDIENCE ?? "mental-poker-admission",
  //   clientId: env.MP_OIDC_CLIENT_ID ?? "mental-poker-browser"
  // });
  const verifyBearer = verifyWalletClaim;
  const table = publicMode ? profile.release.table : env.MP_TABLE_ADDRESS;
  if (initializeOnly && !storePath) throw new Error("Missing admission store path");
  const publicAuthority = publicMode ? await configuredSepoliaAuthority(env, profile.release, profile.rpcUrl) : undefined;
  const stakePolicy = publicMode ? publicAuthority.stakePolicy : !initializeOnly && chainId === 31337
    ? await loadLocalMatchPolicy(env.MP_ANVIL_RPC ?? "http://127.0.0.1:8545", table)
    : undefined;
  const service = createAdmissionService({
    issuer,
    chainId,
    table,
    stakePolicy,
    accountKey: Buffer.from(accountKey, "hex"),
    issuerPrivateKey: env.MP_ISSUER_PRIVATE_KEY,
    storePath,
    initializeStore: initializeOnly || chainId === 31337
  });
  if (initializeOnly) {
    service.close();
    process.stdout.write("Admission store initialized.\n");
    return;
  }
  const showdownCheckpoint = publicMode || env.MP_ADMISSION_ONLY === "1" ? undefined : await configuredShowdownCheckpoint(env, { chainId, table });
  const provider = publicMode ? validationProviderForRelease(env, profile.release, profile.rpcUrl)
    : loopbackAnvilProvider(env.MP_ANVIL_RPC ?? "http://127.0.0.1:8545");
  const sessionRelay = await configuredSessionRelay({ provider, table, chainId, expected: profile.release?.dependencies.sessionRelay, env, storePath });
  const matchmaking = await configuredMatchmaking({ provider, table, chainId, storePath,
    issuerPrivateKey: env.MP_ISSUER_PRIVATE_KEY, sessionRelay, threeWalletDemo });
  const server = createServer(
    { requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 12_000 },
    // Keycloak: createHandler({ service, verifyBearer, origins, showdownCheckpoint })
    createHandler({ service, verifyBearer, origins, showdownCheckpoint, checkSubject: checkWalletSubject,
      publicAuthority, matchmaking, sessionRelay, requestGate: publicMode || matchmaking ? createPublicRequestGate() : undefined })
  );
  server.on("close", () => { matchmaking?.close(); sessionRelay?.close(); service.close(); });
  server.on("error", () => {
    process.stderr.write("Unable to start the admission HTTP service.\n");
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => {
    if (threeWalletDemo && publicMode) process.stdout.write("로컬 Arbitrum Sepolia 시연 모드에서 같은 구간의 지갑 3개로 매칭합니다.\n");
  });
}

try {
  const args = process.argv.slice(2);
  const initializeOnly = args.length === 1 && args[0] === "--initialize-admission-store";
  if (args.length && !initializeOnly) throw new Error("Invalid admission command");
  await start(process.env, initializeOnly);
} catch (error) {
  const startupMessages = {
    validation_node_unavailable: "Arbitrum Sepolia RPC could not verify the table at startup.\n",
    local_relayer_invalid: "별도의 Arbitrum Sepolia 시연용 중계 지갑을 설정해 주세요.\n",
    local_relayer_unfunded: "이 Mac의 중계 지갑에 거래를 시작할 Arbitrum Sepolia 테스트 ETH가 필요합니다.\n",
    managed_relayer_unavailable: "관리형 중계에 연결하지 못했습니다. HTTPS 주소, 중계 ID, API 토큰과 Arbitrum Sepolia 설정을 확인해 주세요.\n",
    managed_relayer_unfunded: "관리형 중계 지갑에 거래를 시작할 Arbitrum Sepolia 테스트 ETH가 필요합니다.\n"
  };
  const message = (error instanceof RequestError && startupMessages[error.code])
    || "Invalid admission service configuration.\n";
  process.stderr.write(message);
  process.exitCode = 1;
}
