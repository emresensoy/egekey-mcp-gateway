/**
 * Smoke test: start the gateway over stdio like an MCP client would, list its
 * tools and call the read-only ones. Each call is metered on the agent's balance.
 *
 *   npx tsx test/smoke.ts            status, vault_check, invalid input, flight_search
 *   npx tsx test/smoke.ts --book     also books the cheapest offer (Duffel test mode)
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "npx",
  args: ["tsx", new URL("../src/server.ts", import.meta.url).pathname],
  env: process.env as Record<string, string>,
  stderr: "inherit",
});
const client = new Client({ name: "egekey-smoke", version: "0.1.0" });
await client.connect(transport);

const text = (r: any) => (r.content?.[0]?.text ?? "") as string;
async function call(name: string, args: Record<string, unknown> = {}) {
  const r: any = await client.callTool({ name, arguments: args });
  console.log(`\n## ${name}${r.isError ? " (isError)" : ""}\n${text(r)}`);
  return r;
}

console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));

await call("gateway_status");
await call("vault_check", { rules: { min_age: 18, max_debt_to_income_pct: 35, tax_residency_in: ["GB"] } });
await call("vault_check", { rules: { min_age: -1 } }); // rejected by the schema, never reaches T3N

const departure = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
const search = await call("flight_search", { origin: "LHR", destination: "JFK", departure_date: departure });

if (process.argv.includes("--book") && !search.isError) {
  const offers = JSON.parse(text(search)).offers as { id: string; total_amount: string; total_currency: string; passenger_ids: string[] }[];
  const cheapest = offers.sort((a, b) => Number(a.total_amount) - Number(b.total_amount))[0];
  await call("flight_book", {
    offer_id: cheapest.id,
    passenger_id: cheapest.passenger_ids[0],
    total_amount: cheapest.total_amount,
    total_currency: cheapest.total_currency,
  });
}

await client.close();
