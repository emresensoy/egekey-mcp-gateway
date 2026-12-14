/**
 * Gateway usage report from the Paymaster ledger and the token store: unique DIDs,
 * genuine activity (calls that reached T3N) and estimated sponsored credit.
 *
 *   sudo npx tsx src/report.ts [--days 7]
 *
 * T3N's own activity log (my-t3n-app/analytics.ts) is the authoritative record of what
 * the agent did; this report adds what only the gateway sees: linked users, budget and
 * delegation refusals, and the estimated credit per user.
 */
import { loadConfig } from "./config.js";
import { readUsage } from "./paymaster.js";
import { TokenStore } from "./tokens.js";

const config = loadConfig();
const daysArg = process.argv.indexOf("--days");
const days = daysArg > 0 ? Number(process.argv[daysArg + 1]) : 7;
const since = new Date(Date.now() - days * 86_400_000).toISOString();

const all = readUsage(config.state_dir);
const recent = all.filter((e) => e.ts >= since);
const reached = (e: (typeof all)[number]) => e.outcome === "ok" || e.outcome === "error" || e.outcome === "refused";
const short = (did: string) => did.replace(/^did:t3n:(.{6}).*(.{4})$/, "did:t3n:$1…$2");
const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
const distinct = (xs: string[]) => new Set(xs).size;

const linked = new TokenStore(config.state_dir, config.token_ttl_days).live();
console.log(`EgeKey Agent Gateway usage (${config.environment}), last ${days} days, generated ${new Date().toISOString()}\n`);
console.log(`Linked users (live tokens): ${linked.length}  (via T3N sign-in: ${linked.filter((t) => t.via === "t3n-sign-in").length}, operator: ${linked.filter((t) => t.via === "operator").length})`);
console.log(`Unique DIDs calling tools: ${distinct(recent.map((e) => e.did))} in ${days} days, ${distinct(all.map((e) => e.did))} all time`);
console.log(`Unique DIDs with a contract call that reached T3N: ${distinct(recent.filter((e) => e.function && reached(e)).map((e) => e.did))} in ${days} days`);
// Genuine users: proved their DID with a T3N sign-in, allowed the agent, and used it. This
// leaves out EgeKey's own DIDs (internal_dids) and smoke-test wallets (they never grant the agent).
const internal = new Set(config.internal_dids);
const genuine = (xs: typeof all) =>
  distinct(xs.filter((e) => e.via === "t3n-sign-in" && e.outcome === "ok" && e.function && !internal.has(e.did)).map((e) => e.did));
console.log(`Genuine users (T3N sign-in, at least one answered contract call): ${genuine(recent)} in ${days} days, ${genuine(all)} all time`);
console.log(`Estimated sponsored credit: ${sum(recent.map((e) => e.credits))} in ${days} days, ${sum(all.map((e) => e.credits))} all time\n`);

const byTool = new Map<string, Map<string, number>>();
for (const e of recent) {
  const row = byTool.get(e.tool) ?? new Map();
  row.set(e.outcome, (row.get(e.outcome) ?? 0) + 1);
  byTool.set(e.tool, row);
}
console.log("Calls by tool and outcome:");
for (const [tool, row] of byTool) console.log(`  ${tool.padEnd(15)} ${[...row].map(([o, n]) => `${o}=${n}`).join("  ")}`);

const byDay = new Map<string, { dids: Set<string>; calls: number; credits: number }>();
for (const e of recent) {
  const d = byDay.get(e.ts.slice(0, 10)) ?? { dids: new Set(), calls: 0, credits: 0 };
  d.dids.add(e.did);
  d.calls++;
  d.credits += e.credits;
  byDay.set(e.ts.slice(0, 10), d);
}
console.log("\nPer UTC day:            DIDs  calls  credits");
for (const [day, d] of [...byDay].sort()) console.log(`  ${day}            ${String(d.dids.size).padStart(4)}  ${String(d.calls).padStart(5)}  ${sum([d.credits]).toFixed(2).padStart(7)}`);

const byDid = new Map<string, number>();
for (const e of recent) byDid.set(e.did, (byDid.get(e.did) ?? 0) + e.credits);
console.log("\nTop users by estimated credit:");
for (const [did, c] of [...byDid].sort((a, b) => b[1] - a[1]).slice(0, 10))
  console.log(`  ${short(did)}  ${sum([c]).toFixed(2)}${internal.has(did) ? "  (EgeKey's own DID)" : ""}`);
