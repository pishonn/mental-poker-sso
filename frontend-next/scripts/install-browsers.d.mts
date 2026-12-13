export const ADVISORY: string;
export const PATCHED_PLAYWRIGHT: string;
export function atLeast(v: string, min: string): boolean;
export function proxyVariables(env: Readonly<Record<string, string | undefined>>): string[];
export function installDecision(
  version: string,
  env: Readonly<Record<string, string | undefined>>
): { allowed: true; patched: boolean } | { allowed: false; variables: string[] };
export function refusalText(version: string, variables: readonly string[]): string;
export function environmentRefusals(env: Readonly<Record<string, string | undefined>>): string[];
export function installerEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string>;
export function environmentRefusalText(reasons: readonly string[]): string;
export const HTTPS_ONLY_PRELOAD: string;
export function installerArgs(cli: string): string[];
