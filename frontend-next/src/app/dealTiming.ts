import type { Address } from "viem";

let enrollment: { key: string; at: number } | undefined;

export function demoDealTiming(): boolean {
  return typeof location !== "undefined" && location.protocol === "https:" &&
    location.hostname === "play.mental-poker.test" && location.port === "9543" &&
    new URLSearchParams(location.search).get("time-deal") === "1";
}

function key(table: Address, wallet: Address): string {
  return `${table}:${wallet}`.toLowerCase();
}

export function markDemoEnrollment(table: Address, wallet: Address): void {
  if (demoDealTiming()) enrollment = { key: key(table, wallet), at: Date.now() };
}

export function demoEnrollmentTime(table: Address, wallet: Address): number | undefined {
  return enrollment?.key === key(table, wallet) ? enrollment.at : undefined;
}
