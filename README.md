# EgeKey Agent Gateway

[![CI](https://github.com/emresensoy/egekey-mcp-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/emresensoy/egekey-mcp-gateway/actions/workflows/ci.yml)

Demo video (3:28): https://youtu.be/ytmAKdV_KSU

A self-hosted MCP server that lets any user's AI assistant use the EgeKey agent on
Terminal 3 (T3N), for that user only and only for what that user allowed. Terminal 3 runs
no hosted MCP server on testnet, so EgeKey hosts its own and calls T3N only through
documented `@terminal3/t3n-sdk` functions.

Live at `https://egekey.egerobotics.com/mcp`. Users get a token in the EgeKey panel at
<https://egekey.egerobotics.com>, step 5.

## How a call is authorised

```
AI client ──Bearer token──▶ /mcp (nginx → 127.0.0.1:8796)
                              │ 1. token → DID (tokens/<sha256>.json); 401 if missing or expired
                              │ 2. Paymaster: the DID's daily budget and the shared daily cap
                              │ 3. discoverCheckDelegation(contract, DID, [function])
                              │ 4. invoke(...) as the org agent, pii_did = DID
                              │ 5. one line in usage.jsonl
                              ▼
                     T3N enclave: z:<tenant>:vault check, z:<tenant>:flight search-offers / book-offer
```

- **Identity.** A token is bound to the DID that T3N's enclave returned from
  `authenticate()` during a sign-in run by this server (wallet signature or email code, see
  `src/link.ts`). The browser never tells the gateway which DID it is. The operator can also
  issue a token for a DID they control (`src/issue-token.ts`). One live token per DID; a new
  one replaces the old; tokens expire after 90 days and can be revoked.
- **Scoped delegation.** No tool takes a DID. Each tool maps to exactly one contract
  function. Before any contract call the gateway asks T3N whether this DID delegated this
  function to the agent; T3N enforces the delegation again on `invoke`. A user who revokes
  the grant in the panel is refused at once.
- **Tenant isolation.** Contracts are fixed in `gateway.config.json`; the only per-user value
  sent to T3N is `pii_did`, taken from the token.
- **Credentials.** `AGENT_API_KEY` lives in `/root/secrets/terminal3-egekey/gateway.env`, read
  by systemd as root; the service runs as the unprivileged `egekey-gw` user. MCP clients
  hold only their own DID-bound token. No key, token or tool input is logged.

## Paymaster

EgeKey pays for its users' agent calls: T3N charges every call to the org agent's balance,
which the org admin tops up with `fundAgent` (record each top-up in
`my-t3n-app/agent-funding.json`). Users need no credit for agent calls.

- Per DID: `daily_credits_per_did` (400, about 10 vault checks) per UTC day.
- All users together: `daily_credits_total` (4000) per UTC day.
- Charges are estimates (`estimated_credits`): T3N exposes no per-call price and no way to
  read an agent's balance. `check` was measured at 40.12 credits on 2026-12-14; the flight
  functions are not measured yet (100 assumed).
- When T3N answers `insufficient_credit`, users get a clear message and the journal gets a
  `PAYMASTER:` line telling the operator to fund the agent.

Users still pay from their own T3N balance for what they do themselves in the panel
(sealing a record, granting the agent). See `docs/OPEN-QUESTIONS.md`.

## Usage tracking

`usage.jsonl` in the state directory has one line per tool call: time, DID, how its token
was issued (`via`), tool, function, outcome and estimated credit. `npm run report` turns it
into unique DIDs, genuine users (signed in with T3N, allowed the agent, got an answer), calls
by outcome and credit per day and per user. T3N's own activity log
(`my-t3n-app/analytics.ts`) remains the authoritative record of what the agent did.

## Tools

| Tool | Contract function | Returns |
|---|---|---|
| `gateway_status` | `whoami` + delegation checks | your DID, the agent DID, what you allowed, today's allowance |
| `vault_check` | `z:<tid>:vault` `check` | one boolean per rule |
| `flight_search` | `z:<tid>:flight` `search-offers` | offer ids, prices, passenger ids |
| `flight_book` | `z:<tid>:flight` `book-offer` | order id, PNR, status (spends money; marked destructive) |

## Connect a client

```bash
claude mcp add --transport http egekey https://egekey.egerobotics.com/mcp \
  --header "Authorization: Bearer <token from the panel>"
```

This repository's parent folder has `.mcp.json`, which does the same with
`EGEKEY_GATEWAY_TOKEN` from the secrets file (the developer DID's operator token).

## Run and operate

```bash
npm test                     # offline: auth, delegation refusal, Paymaster budgets, tokens (stub T3N)
npm run smoke                # live: random-wallet sign-in → token → refusal → revoke; plus
                             # EGEKEY_GATEWAY_TOKEN=... for one vault_check (~40 credits)
npm run check                # type-check
sudo deploy/install.sh       # create the service user and gateway.env, install and restart the service
sudo npm run report -- --days 7
sudo npm run issue-token -- did:t3n:<40 hex>
journalctl -u egekey-gateway -f
```

nginx serves `/mcp` and `/gateway/` (see `../web/deploy/nginx-egekey.conf`) with rate
limits; the link endpoints accept browser calls only from the panel's origin.

Note: the certbot timer restores nginx files from its own snapshot after a renewal run. If
you edit the nginx config while certbot runs, install it again afterwards.

## License

Original EgeKey code in this repository is licensed under Apache-2.0; see [LICENSE](LICENSE). Third-party components retain their own licenses and notices. This license does not extend to separate EgeKey hardware, firmware or other repositories.
