import { createHmac, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { openAdmissionStore } from "./admission-store.mjs";
import { maxStakeWei } from "./match-policy.mjs";

const require = createRequire(import.meta.url);
const { Wallet, utils } = require("ethers");

const chains = new Set([31337, 421614]);
const LIMIT64 = 1n << 64n;

export const bindingTypes = {
  WalletBinding: [
    { name: "wallet", type: "address" },
    { name: "epoch", type: "uint64" },
    { name: "maxWei", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" }
  ]
};

export const admissionTypes = {
  Admission: [
    { name: "wallet", type: "address" },
    { name: "accountTag", type: "bytes32" },
    { name: "epoch", type: "uint64" },
    { name: "maxWei", type: "uint256" },
    { name: "nonce", type: "bytes32" },
    { name: "expiresAt", type: "uint64" }
  ]
};

export class RequestError extends Error {
  constructor(status, code, retryAfter) {
    super(code);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

function uint(value, limit) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,38}$/.test(value) || BigInt(value) >= limit) {
    throw new RequestError(400, "invalid_request");
  }
  return value;
}

function address(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error("Invalid address");
  const result = utils.getAddress(value);
  if (result === "0x" + "0".repeat(40)) throw new Error("Invalid address");
  return result;
}

function bearerSubject(subject) {
  if (typeof subject !== "string" || !subject || subject.length > 255) throw new RequestError(401, "unauthorized");
  return subject;
}

export function createAdmissionService({
  chainId, table, issuer, accountKey, issuerPrivateKey, now = Date.now,
  stakePolicy: { minimumWei = 1n, maximumWei = maxStakeWei } = {},
  storePath = ":memory:", initializeStore = storePath === ":memory:"
}) {
  if (!chains.has(chainId) || !Buffer.isBuffer(accountKey) || accountKey.length < 32 || typeof issuer !== "string") {
    throw new Error("Invalid admission configuration");
  }
  if (typeof minimumWei !== "bigint" || typeof maximumWei !== "bigint" ||
      minimumWei < 1n || maximumWei < minimumWei || maximumWei > maxStakeWei) {
    throw new Error("Invalid stake policy");
  }
  const domain = { version: "1", chainId, verifyingContract: address(table) };
  const bindingDomain = { ...domain, name: "MentalPokerWalletBinding" };
  const admissionDomain = { ...domain, name: "MentalPokerAdmission" };
  const signer = new Wallet(issuerPrivateKey);
  const hmacKey = Buffer.from(accountKey);
  const scope = [issuer, chainId, domain.verifyingContract];
  const digest = (parts) => createHmac("sha256", hmacKey).update(JSON.stringify(parts)).digest("hex");
  const identity = digest(["MentalPokerAdmissionStore/v1", ...scope, signer.address]);
  const challenges = openAdmissionStore(storePath, identity, initializeStore);

  const freshNonce = () => "0x" + randomBytes(32).toString("hex");
  const seconds = () => Math.floor(now() / 1000);
  const tagFor = (subject) => "0x" + digest([...scope, subject]);

  function challenge(subject, body) {
    const subjectId = bearerSubject(subject);
    const { epoch, maxWei } = body;
    const requestedChain = uint(body.chainId, LIMIT64);
    if (requestedChain !== String(chainId)) throw new RequestError(400, "unsupported_chain");
    let wallet;
    try {
      wallet = address(body.wallet);
    } catch {
      throw new RequestError(400, "invalid_request");
    }
    uint(epoch, LIMIT64);
    const amount = BigInt(uint(maxWei, maxStakeWei + 1n));
    if (amount < minimumWei || amount > maximumWei) throw new RequestError(400, "invalid_request");

    const issuedAt = seconds();
    const accountTag = tagFor(subjectId);
    const challengeId = freshNonce();
    const expiresAt = String(issuedAt + 120);
    const message = { wallet, epoch, maxWei, nonce: challengeId, issuedAt: String(issuedAt), expiresAt };
    if (!challenges.issue(challengeId, accountTag, message, issuedAt)) {
      throw new RequestError(429, "too_many_challenges");
    }
    return {
      challengeId,
      typedData: {
        domain: { ...bindingDomain, chainId: String(chainId) },
        types: {
          EIP712Domain: [
            { name: "name", type: "string" },
            { name: "version", type: "string" },
            { name: "chainId", type: "uint256" },
            { name: "verifyingContract", type: "address" }
          ],
          ...bindingTypes
        },
        primaryType: "WalletBinding",
        message: { ...message }
      },
      expiresAt
    };
  }

  async function bind(subject, { challengeId, signature }) {
    const accountTag = tagFor(bearerSubject(subject));
    if (typeof challengeId !== "string" || !/^0x[0-9a-f]{64}$/.test(challengeId)) {
      throw new RequestError(400, "invalid_request");
    }
    const message = challenges.read(challengeId, accountTag, seconds());
    if (!message) throw new RequestError(401, "invalid_challenge");

    if (typeof signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
      throw new RequestError(401, "invalid_signature");
    }
    let wallet;
    try {
      wallet = utils.verifyTypedData(bindingDomain, bindingTypes, message, signature);
    } catch {
      throw new RequestError(401, "invalid_signature");
    }
    if (wallet !== message.wallet) throw new RequestError(401, "invalid_signature");

    const admission = {
      wallet, accountTag, epoch: message.epoch, maxWei: message.maxWei, nonce: freshNonce(),
      expiresAt: String(seconds() + 180)
    };
    const issuerSig = await signer._signTypedData(admissionDomain, admissionTypes, admission);
    // Return a signed ticket only if this request consumed the still-live row.
    if (!challenges.consume(challengeId, accountTag, seconds())) throw new RequestError(401, "invalid_challenge");
    return { admission, issuerSig };
  }

  return { issuerAddress: signer.address, challenge, bind, close: challenges.close };
}
