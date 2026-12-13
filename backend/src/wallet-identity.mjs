// Wallet-only identity for the admission issuer (Keycloak removed 2026-12-01).
//
// The browser sends `Authorization: Bearer <its wallet address>`. The address
// is only a claim: the issuer still makes the wallet sign the EIP-712
// WalletBinding challenge, and bind() recovers the signer and compares it with
// the challenged wallet. The account tag in the admission becomes
// HMAC(scope, "wallet:" + address), so the contract's reservedAccounts and
// reservedWallets limits now mean the same thing: one seat per wallet.
//
// To restore Keycloak: in server.mjs use admissionProfile + createTokenVerifier
// (oidc.mjs, unchanged) instead of walletAdmissionProfile + verifyWalletClaim,
// and drop `checkSubject` from createHandler. See docs/frontend-next/README.md.
import { createRequire } from "node:module";
import { isAbsolute } from "node:path";
import { RequestError } from "./admission.mjs";

const require = createRequire(import.meta.url);
const { utils } = require("ethers");

/** Scope string used where the OIDC issuer URL used to be (HMAC domain of account tags). */
export const WALLET_IDENTITY = "wallet-identity:v1";
const PREFIX = "wallet:";
const LOOPBACK = ["localhost", "127.0.0.1", "[::1]"];

function walletOf(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) return undefined;
  try {
    const checksummed = utils.getAddress(value);
    return checksummed === "0x" + "0".repeat(40) ? undefined : checksummed;
  } catch {
    // Invalid user input (including an incorrect address checksum) is not
    // an internal server error. Keep the caller's existing 4xx handling.
    return undefined;
  }
}

/** `Bearer 0x…` -> "wallet:0x…" (checksummed). Anything else is unauthorized. */
export async function verifyWalletClaim(authorization) {
  const match = typeof authorization === "string" ? /^Bearer (0x[0-9a-fA-F]{40})$/.exec(authorization) : null;
  const wallet = match ? walletOf(match[1]) : undefined;
  if (!wallet) throw new RequestError(401, "unauthorized");
  return PREFIX + wallet;
}

/**
 * A challenge may only be requested for the wallet the request claims, so no
 * one can obtain an admission carrying another wallet's account tag (which
 * would let them reserve that tag in the contract). bind() needs no extra
 * check: the stored challenge is keyed by the same tag and its signature must
 * recover the challenged wallet.
 */
export function checkWalletSubject(subject, body, endpoint) {
  if (endpoint !== "challenge") return;
  const wallet = walletOf(body?.wallet);
  if (!wallet || subject !== PREFIX + wallet) throw new RequestError(400, "invalid_request");
}

/** admissionProfile without an OIDC issuer: local Anvil only (loopback origins). */
export function walletAdmissionProfile(env) {
  const chainId = Number(env.MP_CHAIN_ID);
  if (chainId !== 31337) throw new Error("Wallet-only admission is limited to the local Anvil chain");
  const origins = (env.MP_ORIGINS ?? "http://localhost:5173").split(",").map((origin) => origin.trim());
  for (const origin of origins) {
    const url = new URL(origin);
    if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK.includes(url.hostname) || url.origin !== origin) {
      throw new Error("Expected an exact loopback admission origin");
    }
  }
  const storePath = env.MP_ADMISSION_DB;
  if (storePath !== undefined && !isAbsolute(storePath)) throw new Error("Expected an absolute admission store path");
  return { chainId, issuer: WALLET_IDENTITY, origins, storePath };
}
