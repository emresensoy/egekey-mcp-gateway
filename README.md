# EgeKey MCP Gateway

A stdio MCP server that exposes the tenant's T3N contracts as tools. Every call goes to T3N
through `invoke()` as the org agent, acting for `customer_did`. The AI client never sees the
agent key, the customer's record or the sealed Duffel key.

| Tool | Contract function | Returns |
|---|---|---|
| `gateway_status` | `discoverWhoami` + contract versions | agent DID, customer DID, versions |
| `vault_check` | `z:<tid>:vault` `check` | one boolean per rule |
| `flight_search` | `z:<tid>:flight` `search-offers` | offer ids, prices, passenger ids |
| `flight_book` | `z:<tid>:flight` `book-offer` | order id, PNR, status (spends money; marked destructive) |

## Configuration

- `gateway.config.json`: network, `customer_did`, contract names. No secrets.
- `AGENT_API_KEY`: read from the environment only (`/root/secrets/terminal3-egekey/env`, loaded by `claude.sh`).

## Run

```bash
npm start          # stdio server (an MCP client normally starts it)
npm run smoke      # MCP client test: status, vault_check, invalid input, flight_search
npm run smoke -- --book   # also books the cheapest test offer
npm run check      # type-check
```

Claude Code picks it up from `/home/terminal3-egekey/.mcp.json` as `egekey-t3n`.

Every tool call is metered on the agent's own T3N balance. A 403 with `reason: insufficient_credit`
means the org admin must fund the agent (`t3n agent fund`).
