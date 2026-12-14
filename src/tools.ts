/**
 * The MCP tools, built per request for the one DID the caller's token is bound to.
 *
 * Every contract call passes the same gate, in order:
 *   1. the DID comes from the token, never from tool input (no tool takes a DID);
 *   2. the Paymaster budget for that DID and for all users today;
 *   3. T3N's delegation check: has this DID allowed the agent this exact function?
 *   4. the delegated invoke, as the agent, for this DID only;
 *   5. one usage-ledger line, whatever the outcome.
 * T3N enforces the delegation again on invoke; step 3 gives a clear answer without
 * spending credit, and stops a call for a user who revoked access.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InvokeError } from "@terminal3/t3n-sdk";
import { z } from "zod";
import type { Config, ContractKey } from "./config.js";
import type { Outcome, Paymaster } from "./paymaster.js";
import type { T3n } from "./t3n.js";
import type { TokenRecord } from "./tokens.js";

export type Deps = { config: Config; t3n: T3n; paymaster: Paymaster };

/** Tool name → the one contract function it may call. */
export const TOOL_FUNCTIONS = {
  vault_check: { contract: "vault", fn: "check" },
  flight_search: { contract: "flight", fn: "search-offers" },
  flight_book: { contract: "flight", fn: "book-offer" },
} as const satisfies Record<string, { contract: ContractKey; fn: string }>;
type ToolName = keyof typeof TOOL_FUNCTIONS;

const text = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const failure = (message: string) => ({ isError: true, content: [{ type: "text" as const, text: message }] });

const country = z.string().regex(/^[A-Z]{2}$/, "two-letter ISO 3166-1 code, e.g. GB");
const countries = z.array(country).min(1);

export function buildServer({ config, t3n, paymaster }: Deps, caller: Pick<TokenRecord, "did" | "via">): McpServer {
  const { did, via } = caller;
  const server = new McpServer({ name: "egekey-agent-gateway", version: "0.2.0" });
  const panel = config.public_origin;

  async function gated(tool: ToolName, input: unknown) {
    const { contract: key, fn } = TOOL_FUNCTIONS[tool];
    const contract = config.contracts[key];
    const log = (outcome: Outcome, credits = 0, reason?: string) =>
      paymaster.record({ did, via, tool, function: fn, outcome, credits, ...(reason && { reason }) });

    const over = paymaster.check(did, fn);
    if (over) {
      log(over);
      const today = paymaster.today(did);
      return failure(
        over === "budget_user"
          ? `Your free EgeKey allowance for today is used up (${today.used_credits} of ${today.limit_credits} credits). It resets at ${today.resets_at}.`
          : `EgeKey's sponsored credit for all users is used up for today. Try again after ${today.resets_at}.`,
      );
    }

    try {
      if (!(await t3n.isDelegated(contract, did, fn))) {
        log("not_delegated");
        return failure(`You have not allowed the EgeKey agent to call ${fn} for you. Allow it in the EgeKey panel: ${panel}`);
      }
    } catch (err) {
      log("error", 0, reasonOf(err));
      return failure(t3nFailure(err));
    }

    const credits = paymaster.estimate(fn);
    try {
      const result = await t3n.call(contract, fn, did, input);
      log("ok", credits);
      return text(result);
    } catch (err) {
      if (err instanceof InvokeError && (err.status === 401 || err.status === 403)) {
        if (err.reason === "insufficient_credit") {
          console.error("PAYMASTER: T3N reports the agent is out of credit; fund it (my-t3n-app, agent-funding.json).");
          log("agent_out_of_credit", 0, err.reason);
          return failure("EgeKey's sponsor balance is empty right now. The operator has been alerted; try again later.");
        }
        log("refused", 0, err.reason);
      } else {
        log("error", credits, reasonOf(err)); // may have run on T3N: count it
      }
      return failure(t3nFailure(err));
    }
  }

  server.registerTool(
    "gateway_status",
    {
      title: "Gateway status",
      description:
        "Show who you are signed in as, which EgeKey agent acts for you, what you have allowed it to do, " +
        "and how much of today's free (sponsored) allowance you have left.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const allowed = Object.fromEntries(
        await Promise.all(
          Object.entries(TOOL_FUNCTIONS).map(async ([tool, { contract, fn }]) => [
            tool,
            await t3n.isDelegated(config.contracts[contract], did, fn).catch(() => null),
          ]),
        ),
      );
      paymaster.record({ did, via, tool: "gateway_status", outcome: "ok", credits: 0 });
      return text({
        gateway: "EgeKey Agent Gateway",
        environment: config.environment,
        your_did: did,
        agent_did: await t3n.agentDid().catch(() => null),
        allowed,
        sponsored_credits_today: paymaster.today(did),
        panel,
      });
    },
  );

  server.registerTool(
    "vault_check",
    {
      title: "Ask your vault yes/no questions",
      description:
        "Ask yes/no questions about your sealed EgeKey record (age, residency, KYC, ID validity, income, balance, " +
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
    ({ rules }) => gated("vault_check", { rules }),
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
    ({ origin, destination, departure_date }) =>
      gated("flight_search", { origin, destination, departure_date, cabin_class: "economy", adult_count: 1 }),
  );

  server.registerTool(
    "flight_book",
    {
      title: "Book and pay for a flight offer",
      description:
        "Book a flight offer from flight_search and pay for it. Your name, contact details and passport go from " +
        "inside the T3N enclave straight to Duffel; only the order id and PNR come back. " +
        "This spends money: confirm the offer and price with the user first.",
      inputSchema: {
        offer_id: z.string().startsWith("off_"),
        passenger_id: z.string().startsWith("pas_"),
        total_amount: z.string().regex(/^\d+(\.\d{1,2})?$/, "the offer's total_amount, e.g. 215.47"),
        total_currency: z.string().regex(/^[A-Z]{3}$/, "the offer's total_currency, e.g. USD"),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    (input) => gated("flight_book", input),
  );

  return server;
}

const reasonOf = (err: unknown) => (err instanceof InvokeError ? (err.reason ?? `http_${err.status ?? "none"}`) : (err as Error)?.constructor?.name);

/** InvokeError messages are fixed strings and its reason a validated code: safe to show. */
function t3nFailure(err: unknown): string {
  if (err instanceof InvokeError) {
    return `T3N refused the call (HTTP ${err.status ?? "?"}${err.reason ? `, reason: ${err.reason}` : ""}).`;
  }
  console.error(`gateway: unexpected failure (${(err as Error)?.constructor?.name})`);
  return "The gateway could not reach T3N. Try again in a minute.";
}
