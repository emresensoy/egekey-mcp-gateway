/**
 * Operator CLI: issue a gateway token for a DID without a T3N sign-in, for example the
 * developer's own DID, which signs in with an API key rather than a wallet or email.
 * Use it only for a DID you control. It replaces that DID's previous token.
 *
 *   sudo npx tsx src/issue-token.ts did:t3n:<40 hex>
 *
 * The token goes to stdout once; nothing else is printed there.
 */
import { loadConfig, DID_PATTERN } from "./config.js";
import { TokenStore } from "./tokens.js";

const did = process.argv[2] ?? "";
if (!DID_PATTERN.test(did)) {
  console.error("usage: issue-token.ts did:t3n:<40 hex>");
  process.exit(2);
}
const config = loadConfig();
const { token, record } = new TokenStore(config.state_dir, config.token_ttl_days).issue(did, "operator");
console.error(`token for ${did}, expires ${record.expires_at}`);
process.stdout.write(token + "\n");
