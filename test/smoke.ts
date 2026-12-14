/**
 * Live smoke test against a running gateway and T3N testnet.
 *
 *   npx tsx test/smoke.ts [base-url]          default https://egekey.egerobotics.com
 *
 * 1. Signs in to T3N with a fresh random wallet through /gateway/link (free), gets a
 *    token, and checks that the new DID is refused before any contract call (it has
 *    granted nothing), then revokes the token.
 * 2. With EGEKEY_GATEWAY_TOKEN set (a DID that granted the agent): gateway_status and
 *    one vault_check, about 40 credits from the sponsor. --flight adds flight_search;
 *    --book also books the cheapest test offer (Duffel test mode).
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Wallet } from "ethers";

const base = process.argv.slice(2).find((a) => a.startsWith("http")) ?? "https://egekey.egerobotics.com";
const text = (r: any) => (r.content?.[0]?.text ?? "") as string;
const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  const json: any = await res.json();
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${json.error ?? ""}`);
  return json;
};
async function mcp(token: string) {
  const client = new Client({ name: "egekey-smoke", version: "0.2.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}
async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const r: any = await client.callTool({ name, arguments: args });
  console.log(`\n## ${name}${r.isError ? " (isError)" : ""}\n${text(r)}`);
  return r;
}

// 1. A brand-new user.
const wallet = Wallet.createRandom();
console.log(`random wallet ${wallet.address}`);
const start = await post("/gateway/link/start", { method: "eth", address: wallet.address });
const linked = await post("/gateway/link/finish", { link_id: start.link_id, signature: await wallet.signMessage(start.message) });
console.log(`linked ${linked.did}, token expires ${linked.expires_at}`);
const fresh = await mcp(linked.token);
console.log("tools:", (await fresh.listTools()).tools.map((t) => t.name).join(", "));
await call(fresh, "gateway_status");
const refused = await call(fresh, "vault_check", { rules: { min_age: 18 } });
if (!refused.isError || !/not allowed/.test(text(refused))) throw new Error("expected a delegation refusal");
await fresh.close();
await post("/gateway/token/revoke", {}, { Authorization: `Bearer ${linked.token}` });
const after = await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${linked.token}` }, body: "{}" });
if (after.status !== 401) throw new Error(`revoked token still works (HTTP ${after.status})`);
console.log("\nrevoked token → HTTP 401");

// 2. A user who granted the agent.
const token = process.env.EGEKEY_GATEWAY_TOKEN?.trim();
if (token) {
  const client = await mcp(token);
  await call(client, "gateway_status");
  await call(client, "vault_check", { rules: { min_age: 18, max_debt_to_income_pct: 35, tax_residency_in: ["GB"] } });
  if (process.argv.includes("--flight") || process.argv.includes("--book")) {
    const departure = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const search = await call(client, "flight_search", { origin: "LHR", destination: "JFK", departure_date: departure });
    if (process.argv.includes("--book") && !search.isError) {
      const offers = JSON.parse(text(search)).offers as { id: string; total_amount: string; total_currency: string; passenger_ids: string[] }[];
      const cheapest = offers.sort((a, b) => Number(a.total_amount) - Number(b.total_amount))[0];
      await call(client, "flight_book", {
        offer_id: cheapest.id,
        passenger_id: cheapest.passenger_ids[0],
        total_amount: cheapest.total_amount,
        total_currency: cheapest.total_currency,
      });
    }
  }
  await client.close();
} else {
  console.log("\nEGEKEY_GATEWAY_TOKEN not set: skipped the granted-user part.");
}
