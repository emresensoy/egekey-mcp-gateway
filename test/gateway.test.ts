/**
 * Offline tests: the HTTP gateway with a stub T3N. No network, no credit.
 *   npm test
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InvokeError } from "@terminal3/t3n-sdk";
import { loadConfig } from "../src/config.js";
import { Paymaster } from "../src/paymaster.js";
import { createGateway, type Gateway } from "../src/server.js";
import { TokenStore } from "../src/tokens.js";
import type { T3n } from "../src/t3n.js";

const ALICE = "did:t3n:" + "a".repeat(40);
const BOB = "did:t3n:" + "b".repeat(40);

type Call = { contract: string; fn: string; did: string; input: unknown };

async function setup(opts: { delegated?: (did: string, fn: string) => boolean; call?: (c: Call) => unknown; perDid?: number } = {}) {
  const config = loadConfig();
  config.state_dir = mkdtempSync(join(tmpdir(), "egekey-gw-"));
  if (opts.perDid !== undefined) config.paymaster.daily_credits_per_did = opts.perDid;
  const calls: Call[] = [];
  const t3n: T3n = {
    agentDid: async () => "did:t3n:" + "0".repeat(40),
    isDelegated: async (_c, did, fn) => (opts.delegated ?? (() => true))(did, fn),
    contractVersion: async () => "0.0.0",
    call: async (contract, fn, did, input) => {
      const c = { contract, fn, did, input };
      calls.push(c);
      return opts.call ? opts.call(c) : { results: { min_age: true } };
    },
  };
  const gw: Gateway = {
    config,
    t3n,
    paymaster: new Paymaster(config.state_dir, config.paymaster),
    tokens: new TokenStore(config.state_dir, config.token_ttl_days),
  };
  const server = createGateway(gw).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const connect = async (token: string) => {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return client;
  };
  const ledger = () =>
    readFileSync(join(config.state_dir, "usage.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  return { gw, base, calls, connect, ledger, close: () => server.close() };
}

const textOf = (r: any) => r.content[0].text as string;

test("MCP needs a valid token", async () => {
  const s = await setup();
  try {
    assert.equal((await fetch(`${s.base}/mcp`, { method: "POST", body: "{}" })).status, 401);
    const bad = await fetch(`${s.base}/mcp`, { method: "POST", body: "{}", headers: { Authorization: "Bearer egk_" + "x".repeat(43) } });
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate") ?? "", /^Bearer/);
    assert.equal((await fetch(`${s.base}/mcp`)).status, 405);
  } finally {
    s.close();
  }
});

test("a call acts only for the token's DID and is charged to the Paymaster ledger", async () => {
  const s = await setup();
  try {
    const { token } = s.gw.tokens.issue(ALICE, "operator");
    const client = await connect(s, token);
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ["flight_book", "flight_search", "gateway_status", "vault_check"]);
    for (const t of (await client.listTools()).tools) assert.ok(!JSON.stringify(t.inputSchema).includes("did"), `${t.name} must not take a DID`);

    const r: any = await client.callTool({ name: "vault_check", arguments: { rules: { min_age: 18 } } });
    assert.ok(!r.isError, textOf(r));
    assert.deepEqual(s.calls, [{ contract: s.gw.config.contracts.vault, fn: "check", did: ALICE, input: { rules: { min_age: 18 } } }]);
    const [entry] = s.ledger();
    assert.equal(entry.did, ALICE);
    assert.equal(entry.via, "operator");
    assert.equal(entry.outcome, "ok");
    assert.equal(entry.credits, s.gw.config.paymaster.estimated_credits.check);
    assert.ok(!JSON.stringify(entry).includes("min_age"), "the ledger never holds tool input");
    await client.close();
  } finally {
    s.close();
  }
});

test("no delegation: refused before T3N is called", async () => {
  const s = await setup({ delegated: (did) => did === ALICE });
  try {
    const client = await connect(s, s.gw.tokens.issue(BOB, "operator").token);
    const r: any = await client.callTool({ name: "vault_check", arguments: { rules: { min_age: 18 } } });
    assert.ok(r.isError);
    assert.match(textOf(r), /not allowed the EgeKey agent to call check/);
    assert.equal(s.calls.length, 0);
    assert.equal(s.ledger()[0].outcome, "not_delegated");
    assert.equal(s.ledger()[0].credits, 0);
    await client.close();
  } finally {
    s.close();
  }
});

test("Paymaster: the daily budget per DID stops calls before T3N", async () => {
  const s = await setup({ perDid: 50 }); // one check (40.12) fits, two do not
  try {
    const client = await connect(s, s.gw.tokens.issue(ALICE, "operator").token);
    const ask = () => client.callTool({ name: "vault_check", arguments: { rules: { min_age: 18 } } }) as Promise<any>;
    assert.ok(!(await ask()).isError);
    const second = await ask();
    assert.ok(second.isError);
    assert.match(textOf(second), /allowance for today is used up/);
    assert.equal(s.calls.length, 1);
    assert.deepEqual(s.ledger().map((e) => e.outcome), ["ok", "budget_user"]);

    const status: any = await client.callTool({ name: "gateway_status", arguments: {} });
    const body = JSON.parse(textOf(status));
    assert.equal(body.your_did, ALICE);
    assert.equal(body.sponsored_credits_today.used_credits, 40.12);
    await client.close();
  } finally {
    s.close();
  }
});

test("sponsor out of credit: friendly error, not charged", async () => {
  const s = await setup({
    call: () => {
      throw new InvokeError("refused", 403, "insufficient_credit");
    },
  });
  try {
    const client = await connect(s, s.gw.tokens.issue(ALICE, "operator").token);
    const r: any = await client.callTool({ name: "vault_check", arguments: { rules: { min_age: 18 } } });
    assert.ok(r.isError);
    assert.match(textOf(r), /sponsor balance is empty/);
    assert.deepEqual([s.ledger()[0].outcome, s.ledger()[0].credits], ["agent_out_of_credit", 0]);
    await client.close();
  } finally {
    s.close();
  }
});

test("tokens: one live token per DID, expiry, revoke", async () => {
  const s = await setup();
  try {
    const first = s.gw.tokens.issue(ALICE, "operator").token;
    const second = s.gw.tokens.issue(ALICE, "operator").token;
    assert.equal(s.gw.tokens.resolve(first), undefined, "a new token replaces the old one");
    assert.equal(s.gw.tokens.resolve(second)?.did, ALICE);
    assert.equal(s.gw.tokens.resolve(second, new Date(Date.now() + 91 * 86_400_000)), undefined, "expired");

    const revoke = (token: string, headers: Record<string, string> = {}) =>
      fetch(`${s.base}/gateway/token/revoke`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, ...headers }, body: "{}" });
    assert.equal((await revoke(second, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await revoke(second)).status, 200);
    assert.equal(s.gw.tokens.resolve(second), undefined);
    assert.equal((await revoke(second)).status, 404);
  } finally {
    s.close();
  }
});

test("link endpoints refuse other origins and non-JSON bodies", async () => {
  const s = await setup();
  try {
    const post = (headers: Record<string, string>) => fetch(`${s.base}/gateway/link/start`, { method: "POST", headers, body: "{}" });
    assert.equal((await post({ "Content-Type": "application/json", Origin: "https://evil.example" })).status, 403);
    assert.equal((await post({ "Content-Type": "text/plain" })).status, 415);
  } finally {
    s.close();
  }
});

function connect(s: Awaited<ReturnType<typeof setup>>, token: string) {
  return s.connect(token);
}
