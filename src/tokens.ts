/**
 * Gateway access tokens. Each token is bound to one T3N DID, proven by a T3N sign-in
 * (see link.ts) or vouched for by the operator (issue-token.ts).
 *
 * Only the SHA-256 of a token is stored, one file per token: tokens/<sha256>.json.
 * A DID holds at most one live token; issuing a new one deletes the old.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, chownSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DID_PATTERN } from "./config.js";

export type TokenRecord = { did: string; created_at: string; expires_at: string; via: "t3n-sign-in" | "operator" };

const TOKEN_PATTERN = /^egk_[A-Za-z0-9_-]{43}$/;
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class TokenStore {
  private readonly dir: string;

  constructor(stateDir: string, private readonly ttlDays: number) {
    this.dir = join(stateDir, "tokens");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  issue(did: string, via: TokenRecord["via"], now = new Date()): { token: string; record: TokenRecord } {
    if (!DID_PATTERN.test(did)) throw new Error("not a did:t3n DID");
    for (const [file, rec] of this.entries()) if (rec.did === did) rmSync(join(this.dir, file), { force: true });
    const token = `egk_${randomBytes(32).toString("base64url")}`;
    const record: TokenRecord = {
      did,
      created_at: now.toISOString(),
      expires_at: new Date(now.getTime() + this.ttlDays * 86_400_000).toISOString(),
      via,
    };
    const path = join(this.dir, `${hash(token)}.json`);
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    // The operator CLI runs as root; hand the file to the service user that owns the store.
    const owner = statSync(this.dir);
    chownSync(tmp, owner.uid, owner.gid);
    renameSync(tmp, path);
    return { token, record };
  }

  /** The live token's record (DID and how it was issued), or undefined. */
  resolve(token: string, now = new Date()): TokenRecord | undefined {
    if (!TOKEN_PATTERN.test(token)) return undefined;
    let record: TokenRecord;
    try {
      record = JSON.parse(readFileSync(join(this.dir, `${hash(token)}.json`), "utf8"));
    } catch {
      return undefined;
    }
    return new Date(record.expires_at) > now ? record : undefined;
  }

  revoke(token: string): boolean {
    if (!TOKEN_PATTERN.test(token)) return false;
    const path = join(this.dir, `${hash(token)}.json`);
    try {
      statSync(path);
    } catch {
      return false;
    }
    rmSync(path, { force: true });
    return true;
  }

  /** Live tokens, for reports. */
  live(now = new Date()): TokenRecord[] {
    return this.entries()
      .map(([, r]) => r)
      .filter((r) => new Date(r.expires_at) > now);
  }

  private entries(): [string, TokenRecord][] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f): [string, TokenRecord][] => {
        try {
          return [[f, JSON.parse(readFileSync(join(this.dir, f), "utf8"))]];
        } catch {
          return [];
        }
      });
  }
}
