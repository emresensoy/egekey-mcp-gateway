/** Non-secret settings from gateway.config.json. Secrets come from the environment only. */
import { readFileSync } from "node:fs";

export type ContractKey = "vault" | "flight";

export type Config = {
  environment: "testnet" | "production";
  listen: { host: string; port: number };
  /** The panel's origin. Browser requests to the link endpoints must come from it. */
  public_origin: string;
  state_dir: string;
  token_ttl_days: number;
  /** EgeKey's own DIDs (developer tenant, owner board). Never counted as users in reports. */
  internal_dids: string[];
  contracts: Record<ContractKey, string>;
  paymaster: {
    /** Sponsored credit one user may spend per UTC day. */
    daily_credits_per_did: number;
    /** Sponsored credit all users together may spend per UTC day. */
    daily_credits_total: number;
    /** Estimated credit per contract function, charged against the budgets above. */
    estimated_credits: Record<string, number>;
  };
};

export function loadConfig(path = new URL("../gateway.config.json", import.meta.url)): Config {
  const config: Config = JSON.parse(readFileSync(path, "utf8"));
  if (process.env.EGEKEY_GATEWAY_STATE_DIR) config.state_dir = process.env.EGEKEY_GATEWAY_STATE_DIR;
  if (process.env.EGEKEY_GATEWAY_PORT) config.listen.port = Number(process.env.EGEKEY_GATEWAY_PORT);
  return config;
}

export const DID_PATTERN = /^did:t3n:[0-9a-f]{40}$/;
