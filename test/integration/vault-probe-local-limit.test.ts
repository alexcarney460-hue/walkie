import { afterAll, beforeAll, expect, test } from "bun:test";
import { WalkieError } from "../../src/client/index.ts";
import { Cluster, type TestNode } from "../helpers/cluster.ts";

let cluster: Cluster;
let borrower: TestNode;
const body = { account: "a".repeat(24), node: "0123456789abcdef", provider: "claude" as const };

beforeAll(async () => {
  cluster = new Cluster();
  borrower = await cluster.add({ name: "borrower", login: "borrower@example.com" });
  await borrower.client().init("team", "borrower");
}, 30_000);
afterAll(async () => { await cluster.close(); });

test("exhausting the local lease guard blocks readiness probes without consuming a probe token", async () => {
  // Drain the local guard down to 20 tokens (WALK-206 raised capacity from 20 to 3600), then exhaust the rest over HTTP.
  const bucket = { capacity: 3600, perSecond: 1 };
  for (let i = 0; i < 3580; i++) expect(borrower.d.core.limiter.take("vault-lease-local", bucket)).toBe(true);
  for (let i = 0; i < 20; i++) {
    const error = await borrower.client().vaultLease(body).then(() => null, (e: unknown) => e as WalkieError);
    expect(error?.code).toBe("not_found");
  }
  for (let i = 0; i < 2; i++) {
    const error = await borrower.client().vaultProbe(body).then(() => null, (e: unknown) => e as WalkieError);
    expect(error?.code).toBe("rate_limited");
  }
});
