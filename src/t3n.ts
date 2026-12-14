/**
 * The gateway's only path to Terminal 3: documented keyed calls made as the org agent.
 * The agent key stays in this process; it is never returned, logged or put in an error.
 */
import {
  setEnvironment,
  getNodeUrl,
  getContractVersion,
  invoke,
  discoverWhoami,
  discoverCheckDelegation,
} from "@terminal3/t3n-sdk";
import type { Config } from "./config.js";

export type T3n = {
  /** The agent's own DID (whoami). */
  agentDid(): Promise<string>;
  /** Whether `did` has delegated `fn` on `contract` to the agent (member and org delegation). */
  isDelegated(contract: string, did: string, fn: string): Promise<boolean>;
  /** One delegated call to a tenant contract, as the agent, for `did`. */
  call(contract: string, fn: string, did: string, input: unknown): Promise<unknown>;
  contractVersion(contract: string): Promise<string>;
};

export function agentT3n(config: Config, apiKey: string): T3n {
  setEnvironment(config.environment);
  const baseUrl = getNodeUrl();
  const cred = { baseUrl, apiKey };
  let agentDid: Promise<string> | undefined;
  return {
    agentDid: () => (agentDid ??= discoverWhoami(cred).then((w) => w.did)),
    isDelegated: async (contract, did, fn) =>
      (await discoverCheckDelegation(cred, { contract, pii_did: did, functions: [fn], scopes: [] })).authorised,
    contractVersion: (contract) => getContractVersion(baseUrl, contract),
    call: async (contract, fn, did, input) =>
      invoke({
        ...cred,
        request: {
          contract_id: contract,
          contract_version: await getContractVersion(baseUrl, contract),
          function_name: fn,
          pii_did: did,
          input,
        },
      }),
  };
}
