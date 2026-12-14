/**
 * Linking an AI client to a user: the user signs in to T3N through this server, and the
 * DID that T3N's enclave returns from `authenticate()` gets a gateway token. The DID is
 * never taken from the browser, only from T3N.
 *
 * Wallet: start sends back the exact Sign-In with Ethereum message the T3N challenge
 * needs; the browser wallet signs it (personal_sign); finish hands the signature to the
 * T3N session. Email: start makes T3N send a one-time code; finish hands in the code.
 *
 * Each pending sign-in lives at most LINK_TTL_MS and holds its own T3N session.
 */
import { randomUUID } from "node:crypto";
import {
  T3nClient,
  getNodeUrl,
  loadWasmComponent,
  resolveTrustAnchor,
  createEthAuthInput,
  createEmailOtpAuthInput,
} from "@terminal3/t3n-sdk";
import { Signature, hashMessage, recoverAddress } from "ethers";
import type { Config } from "./config.js";
import { buildSiweMessage } from "./siwe.js";

const LINK_TTL_MS = 5 * 60_000;
const STEP_TIMEOUT_MS = 60_000;
const MAX_PENDING = 50;

export class LinkError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)));
  promise.catch(() => {}); // a rejection nobody awaits must not crash the process
  return { promise, resolve, reject };
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new LinkError(`${what} timed out`, 504)), ms).unref())]);
}

type Pending = { method: "eth" | "email"; answer: Deferred<string>; did: Promise<string>; timer: NodeJS.Timeout };

export type StartRequest = { method: "eth"; address: string } | { method: "email"; email: string };

export class Linker {
  private readonly pending = new Map<string, Pending>();
  private anchor?: Promise<{ trustAnchor: Awaited<ReturnType<typeof resolveTrustAnchor>>; wasm: Awaited<ReturnType<typeof loadWasmComponent>> }>;

  constructor(private readonly config: Config) {}

  /** The enclave trust anchor and WASM component, loaded once; retried after a failure. */
  private loadAnchor() {
    return (this.anchor ??= (async () => ({
      trustAnchor: await resolveTrustAnchor(this.config.environment), // verifies the enclave
      wasm: await loadWasmComponent(),
    }))().catch((err) => {
      this.anchor = undefined;
      throw err;
    }));
  }

  /** Begins a T3N sign-in. Wallet: returns the message to sign. Email: T3N has sent the code. */
  async start(req: StartRequest): Promise<{ link_id: string; message?: string }> {
    if (this.pending.size >= MAX_PENDING) throw new LinkError("too many sign-ins in progress, try again in a minute", 503);
    const answer = deferred<string>();
    const ready = deferred<string | undefined>();
    const { trustAnchor, wasm } = await this.loadAnchor();
    let input;
    let handlers;

    if (req.method === "eth") {
      const address = String(req.address ?? "").toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(address)) throw new LinkError("address must be 0x and 40 hex digits");
      handlers = {
        EthSign: async (r: Record<string, unknown>) => {
          const message = buildSiweMessage({ address, challenge: Buffer.from(String(r.challenge), "base64") });
          ready.resolve(message);
          const signature = await answer.promise;
          return new TextEncoder().encode(
            JSON.stringify({ host_to_guest: "EthSign", message, signature: checkedSignature(message, signature, address) }),
          );
        },
      };
      input = createEthAuthInput(address);
    } else if (req.method === "email") {
      const email = String(req.email ?? "").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new LinkError("not an email address");
      input = createEmailOtpAuthInput({
        email,
        getOtpCode: () => {
          ready.resolve(undefined);
          return answer.promise;
        },
      });
    } else {
      throw new LinkError("method must be eth or email");
    }

    const client = new T3nClient({ baseUrl: getNodeUrl(), trustAnchor, wasmComponent: wasm, handlers });
    const did = (async () => {
      await client.handshake();
      return (await client.authenticate(input)).value as string;
    })();
    did.catch(() => {});

    try {
      const message = await within(
        Promise.race([ready.promise, did.then(() => Promise.reject(new LinkError("T3N finished the sign-in without asking for proof", 502)))]),
        STEP_TIMEOUT_MS,
        "starting the sign-in",
      );
      const link_id = randomUUID();
      const timer = setTimeout(() => this.drop(link_id), LINK_TTL_MS).unref();
      this.pending.set(link_id, { method: req.method, answer, did, timer });
      return { link_id, ...(message && { message }) };
    } catch (err) {
      answer.reject(new Error("sign-in abandoned"));
      throw asLinkError(err);
    }
  }

  /** Hands the signature or code to T3N; returns the DID T3N signed in. One attempt per link. */
  async finish(linkId: string, answer: string): Promise<string> {
    const p = this.pending.get(String(linkId));
    if (!p) throw new LinkError("unknown or expired sign-in, start again", 404);
    this.drop(linkId, false);
    if (typeof answer !== "string" || !answer || answer.length > 200) throw new LinkError("missing signature or code");
    p.answer.resolve(answer.trim());
    try {
      return await within(p.did, STEP_TIMEOUT_MS, "the sign-in");
    } catch (err) {
      throw asLinkError(err);
    }
  }

  private drop(linkId: string, abandon = true) {
    const p = this.pending.get(linkId);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(linkId);
    if (abandon) p.answer.reject(new Error("sign-in expired"));
  }
}

/** The 65-byte r||s||v signature, base64, after checking it recovers to `address`. */
function checkedSignature(message: string, signature: string, address: string): string {
  let sig: Signature;
  try {
    sig = Signature.from(signature);
  } catch {
    throw new LinkError("malformed signature");
  }
  if (recoverAddress(hashMessage(message), sig).toLowerCase() !== address) throw new LinkError("the signature is not from that address");
  return Buffer.from(sig.serialized.slice(2), "hex").toString("base64");
}

/** SDK errors can carry server text; callers get a fixed message, the log gets the class name. */
function asLinkError(err: unknown): LinkError {
  if (err instanceof LinkError) return err;
  console.error(`link: T3N sign-in failed (${(err as Error)?.constructor?.name ?? "unknown"})`);
  return new LinkError("T3N did not accept the sign-in: check the code or signature and start again", 401);
}
