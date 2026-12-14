# Open technical questions

What we know, what we assume, and what Terminal 3 has not answered yet. The gateway does
not rely on any behaviour listed here as unknown.

Clarified by Terminal 3 (Ian Chong):

- There is no public hosted MCP server on testnet. A self-hosted MCP server may use the
  SDK's functions. **We self-host** (this repository).
- OAuth clients must currently be registered by Terminal 3.
- The microgrant is judged mainly on genuine user traction.

## Unanswered

1. **The `provider` parameter.** Our question to Terminal 3 about the `provider`
   parameter is still open. The gateway calls nothing that takes a `provider` (the SDK has
   one in the workload-token sign-in, `SubmitWorkloadToken { provider, id_token }`).
2. **OAuth and subject tokens.** The SDK accepts a delegated agent's OAuth bearer instead of
   an API key, and a user's delegation JWT as `X-T3N-Subject-Token`, issued by an
   organisation's IdP. Both need a registered OAuth client. Until we have one, the gateway
   authenticates as the org agent with its API key and authenticates users with its own
   DID-bound tokens. Open: how to register, and whether a subject token should replace our
   tokens once available.
3. **Is `delegation.check` metered?** The gateway calls `discoverCheckDelegation` before
   each contract call and three times for `gateway_status`. The ledger counts these as free.
4. **Price per call.** T3N returns no price for a call and no way to read an agent's
   balance. `check` costs about 40.12 credits (developer self-call, 2026-12-14). The prices of
   `search-offers` and `book-offer` are not measured: an agent call cannot be measured
   from the developer account (egress is refused for a self-call), and the agent's balance
   is not readable. The Paymaster assumes 100 credits each.
5. **Sponsoring users' own calls.** `fundAgent` funds agents only. A new user still needs
   their own test credit to seal a record and to grant the agent in the panel. Our
   sponsored-credit request to Terminal 3 DevRel is pending. This is the largest
   onboarding barrier.
6. **Contract error values.** `invoke` returns a contract-level error as a normal 2xx
   value. Its shape is not documented for our contracts, so the ledger records every 2xx as
   `ok` and charges it.
