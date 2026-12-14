/**
 * Paymaster: EgeKey pays for its users' agent calls.
 *
 * Every contract call the gateway makes is charged by T3N to the org agent's balance,
 * which the org admin tops up with `fundAgent` (my-t3n-app/agent-funding.json). Users
 * need no credit of their own for agent calls. To keep one user from draining the
 * sponsor, each DID gets a daily budget and all users share a daily cap (UTC days).
 *
 * T3N exposes no call that reads an agent's balance or a call's exact price, so charges
 * are estimates from gateway.config.json (`check` was measured on 2026-12-14; the flight
 * functions are not measured yet). A call T3N refused before running (HTTP 401/403) is
 * not charged; anything else that reached T3N is.
 *
 * The same append-only ledger (usage.jsonl) is the gateway's usage record: one line per
 * tool call with the caller's DID, tool, outcome and estimated credit. No tool input or
 * output is written to it.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./config.js";

export type Outcome =
  | "ok" // T3N accepted the call and answered (a contract may still answer with an error value)
  | "not_delegated" // the user has not allowed the agent this function; T3N not called
  | "budget_user" // the user's daily sponsored budget is used up; T3N not called
  | "budget_total" // the daily sponsored cap for all users is used up; T3N not called
  | "agent_out_of_credit" // T3N refused: the sponsor (agent) balance is empty
  | "refused" // T3N refused the call (401/403, other reasons)
  | "error"; // transport failure, timeout or gateway fault; may have been charged

export type UsageEntry = {
  ts: string;
  did: string;
  /** How the caller's token was issued: a T3N sign-in (a real user) or the operator. */
  via: "t3n-sign-in" | "operator";
  tool: string;
  function?: string;
  outcome: Outcome;
  reason?: string;
  credits: number;
};

const utcDay = (d: Date) => d.toISOString().slice(0, 10);

export class Paymaster {
  private readonly ledger: string;
  private day = "";
  private spentByDid = new Map<string, number>();
  private spentTotal = 0;

  constructor(
    stateDir: string,
    private readonly cfg: Config["paymaster"],
  ) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.ledger = join(stateDir, "usage.jsonl");
    for (const e of readUsage(stateDir)) this.count(e);
  }

  estimate(fn: string): number {
    const credits = this.cfg.estimated_credits[fn];
    if (typeof credits !== "number") throw new Error(`no estimated_credits for ${fn} in gateway.config.json`);
    return credits;
  }

  /** Whether a call to `fn` for `did` fits today's budgets; the refusal outcome if not. */
  check(did: string, fn: string, now = new Date()): "budget_user" | "budget_total" | undefined {
    this.roll(now);
    const credits = this.estimate(fn);
    if ((this.spentByDid.get(did) ?? 0) + credits > this.cfg.daily_credits_per_did) return "budget_user";
    if (this.spentTotal + credits > this.cfg.daily_credits_total) return "budget_total";
    return undefined;
  }

  record(entry: Omit<UsageEntry, "ts">, now = new Date()): UsageEntry {
    const full: UsageEntry = { ts: now.toISOString(), ...entry };
    appendFileSync(this.ledger, JSON.stringify(full) + "\n", { mode: 0o600 });
    this.count(full);
    return full;
  }

  today(did: string, now = new Date()) {
    this.roll(now);
    const tomorrow = new Date(`${utcDay(now)}T00:00:00Z`);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    return {
      used_credits: round(this.spentByDid.get(did) ?? 0),
      limit_credits: this.cfg.daily_credits_per_did,
      resets_at: tomorrow.toISOString(),
    };
  }

  private roll(now: Date) {
    const day = utcDay(now);
    if (day !== this.day) {
      this.day = day;
      this.spentByDid = new Map();
      this.spentTotal = 0;
    }
  }

  private count(e: UsageEntry) {
    const at = new Date(e.ts);
    if (utcDay(at) < this.day) return;
    this.roll(at);
    if (!e.credits) return;
    this.spentByDid.set(e.did, (this.spentByDid.get(e.did) ?? 0) + e.credits);
    this.spentTotal += e.credits;
  }
}

export function readUsage(stateDir: string): UsageEntry[] {
  let text: string;
  try {
    text = readFileSync(join(stateDir, "usage.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as UsageEntry];
      } catch {
        return [];
      }
    });
}

const round = (n: number) => Math.round(n * 100) / 100;
