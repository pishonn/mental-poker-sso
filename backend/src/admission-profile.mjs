import { isIP } from "node:net";
import { isAbsolute } from "node:path";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function demoUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Demo admission requires loopback URLs");
  }
  return url;
}

function submissionUrl(value) {
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, "");
  const labels = host.split(".");
  if (url.protocol !== "https:" || isIP(host) || labels.length < 2 || host.length > 253 ||
    !labels.every((label) => dnsLabel.test(label)) || host.endsWith(".localhost") || host.endsWith(".invalid")) {
    throw new Error("Submission admission requires an HTTPS host");
  }
  return url;
}

export function admissionProfile(env) {
  const chainId = Number(env.MP_CHAIN_ID);
  const issuer = env.MP_OIDC_ISSUER;
  const origins = (env.MP_ORIGINS ?? "http://localhost:5173").split(",").map((origin) => origin.trim());
  const storePath = env.MP_ADMISSION_DB;
  if (storePath !== undefined && !isAbsolute(storePath)) throw new Error("Expected an absolute admission store path");

  const local = chainId === 31337;
  if (!local && chainId !== 421614) throw new Error("Unsupported admission chain");
  const parseUrl = local ? demoUrl : submissionUrl;
  const realm = local ? "mental-poker-demo" : "mental-poker-submission";
  if (!parseUrl(issuer).pathname.endsWith(`/realms/${realm}`) || (!local && !storePath)) {
    throw new Error("Missing admission profile configuration");
  }
  for (const origin of origins) {
    if (parseUrl(origin).origin !== origin) throw new Error("Expected an exact admission origin");
  }
  return { chainId, issuer, origins, storePath };
}
