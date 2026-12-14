/**
 * EgeKey MCP Gateway (stdio).
 *
 * Exposes the tenant's T3N contracts as MCP tools. Every call goes to T3N as the
 * org agent through invoke(), acting for `customer_did`. The AI client never sees
 * the agent key, the customer's record or the sealed Duffel key: only yes/no
 * answers, flight offers and booking references come back.
 *
 * Secrets come from the environment only: AGENT_API_KEY (required).
 * Non-secret settings come from gateway.config.json next to this folder.
 * stdout carries the MCP protocol, so diagnostics go to stderr.
 */
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  setEnvironment,
  getNodeUrl,
  getContractVersion,
  invoke,
  discoverWhoami,
  InvokeError,
} from "@terminal3/t3n-sdk";

type Config = {
  environment: "testnet" | "production";
  customer_did: string;
  contracts: { vault: string; flight: string };
};

const config: Config = JSON.parse(readFileSync(new URL("../gateway.config.json", import.meta.url), "utf8"));
const apiKey = process.env.AGENT_API_KEY?.trim();
if (!apiKey) {
  console.error("AGENT_API_KEY is not set. Start the gateway from a shell that loaded /root/secrets/terminal3-egekey/env.");
  process.exit(1);
}
setEnvironment(config.environment);
const baseUrl = getNodeUrl();

/** One delegated call to a tenant contract, as the agent, for the configured customer. */
async function callContract(contract: string, functionName: string, input: unknown): Promise<unknown> {
  return invoke({
    baseUrl,
    apiKey: apiKey!,
    request: {
      contract_id: contract,
      contract_version: await getContractVersion(baseUrl, contract),
      function_name: functionName,
      pii_did: config.customer_did,
      input,
    },
  });
}

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/** invoke() errors carry fixed messages and a validated reason code, never secrets. */
function fail(err: unknown) {
  let text: string;
  if (err instanceof InvokeError) {
    const hint =
      err.reason === "insufficient_credit"
        ? "The agent is out of credit: the org admin must fund it (t3n agent fund)."
        : err.status === 403
          ? "Refused by T3N: the agent may lack a grant for this function, or be out of credit."
          : "";
    text = `T3N refused the call (HTTP ${err.status ?? "?"}${err.reason ? `, reason: ${err.reason}` : ""}). ${hint}`.trim();
  } else {
    text = `Gateway error: ${(err as Error).message}`;
  }
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const country = z.string().regex(/^[A-Z]{2}$/, "two-letter ISO 3166-1 code, e.g. GB");
const countries = z.array(country).min(1);

const server = new McpServer({ name: "egekey-mcp-gateway", version: "0.1.0" });

server.registerTool(
  "gateway_status",
  {
    title: "Gateway status",
    description: "Show which T3N agent this gateway acts as, for which customer, and the live contract versions.",
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async () => {
    try {
      const who = await discoverWhoami({ baseUrl, apiKey: apiKey! });
      const versions = Object.fromEntries(
        await Promise.all(
          Object.entries(config.contracts).map(async ([k, c]) => [k, { contract: c, version: await getContractVersion(baseUrl, c) }]),
        ),
      );
      return ok({ environment: config.environment, agent_did: who.did, customer_did: config.customer_did, contracts: versions });
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "vault_check",
  {
    title: "Ask the customer's vault yes/no questions",
    description:
      "Ask yes/no questions about the customer's sealed record (age, residency, KYC, ID validity, income, balance, " +
      "debt-to-income). Returns one boolean per rule asked, never a value. Ask only the rules you need.",
    inputSchema: {
      rules: z
        .object({
          min_age: z.number().int().min(0).optional(),
          residency_in: countries.optional(),
          nationality_in: countries.optional(),
          tax_residency_in: countries.optional(),
          kyc_verified: z.literal(true).optional(),
          kyc_verified_within_months: z.number().int().min(1).optional(),
          id_not_expired: z.literal(true).optional(),
          id_valid_for_months: z.number().int().min(0).optional(),
          min_balance_cents: z.number().int().optional(),
          min_monthly_income_cents: z.number().int().min(0).optional(),
          max_debt_to_income_pct: z.number().int().min(0).max(100).optional(),
          account_open_min_months: z.number().int().min(0).optional(),
          employed: z.literal(true).optional(),
        })
        .strict()
        .describe("Amounts are in minor units (cents). Flag rules accept only true; leave a rule out to skip it."),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ rules }) => {
    try {
      return ok(await callContract(config.contracts.vault, "check", { rules }));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "flight_search",
  {
    title: "Search flights",
    description: "Search one-way flight offers through Duffel (test mode). Returns offer ids, prices and passenger ids.",
    inputSchema: {
      origin: z.string().regex(/^[A-Z]{3}$/, "IATA airport code, e.g. LHR"),
      destination: z.string().regex(/^[A-Z]{3}$/, "IATA airport code, e.g. JFK"),
      departure_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  async ({ origin, destination, departure_date }) => {
    try {
      return ok(
        await callContract(config.contracts.flight, "search-offers", {
          origin,
          destination,
          departure_date,
          cabin_class: "economy",
          adult_count: 1,
        }),
      );
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "flight_book",
  {
    title: "Book and pay for a flight offer",
    description:
      "Book a flight offer from flight_search and pay for it. The passenger's name, contact details and passport " +
      "go from inside the T3N enclave straight to Duffel; only the order id and PNR come back. " +
      "This spends money: confirm the offer and price with the user first.",
    inputSchema: {
      offer_id: z.string().startsWith("off_"),
      passenger_id: z.string().startsWith("pas_"),
      total_amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "the offer's total_amount, e.g. 215.47"),
      total_currency: z.string().regex(/^[A-Z]{3}$/, "the offer's total_currency, e.g. USD"),
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  },
  async (input) => {
    try {
      return ok(await callContract(config.contracts.flight, "book-offer", input));
    } catch (err) {
      return fail(err);
    }
  },
);

await server.connect(new StdioServerTransport());
console.error(`egekey-mcp-gateway ready (${config.environment}, acting for ${config.customer_did})`);
