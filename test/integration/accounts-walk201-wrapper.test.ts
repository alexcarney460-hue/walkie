// WALK-201 round 8: the wrapper DRIVEN through the fake Claude CLI (test/fixtures/switch/fake-claude), for the two
// findings whose round 7 proof was only a helper test. "refused" is a NAMED refusal (authentication_failed);
// "refused-plain" (added in round 8) is an UNNAMED 401.
import { afterEach, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { AccountsService } from "../../src/accounts/service.ts";
import { readMarks, writeMark } from "../../src/accounts/leases.ts";
import { fileKeyStore } from "../../src/accounts/vault/keystore.ts";
import { Vault } from "../../src/accounts/vault/vault.ts";
import { runWrapped } from "../../src/switch/wrapper.ts";
import { fakeFetch } from "../helpers/accounts.ts";
import { claudeVault, fp, genOf, harnessOpts, harnessTmp, logOf, TOK, until, type Driven } from "../helpers/switch-harness.ts";
import { IDS } from "../helpers/switch-harness.ts";

beforeAll(() => { process.env.WALKIE_VAULT_KEYSTORE = "file"; });
const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) (cleanups.pop() as () => void)(); });
const says: string[] = [];
const log = { debug() {}, info() {}, warn() {}, error() {} };

/** One wrapped session: waits for its start on `want`, types `turns`, waits for the move (or exits), returns the marks. */
async function session(d: string, turns: string[], o: { expectStart: string; moves: boolean }): Promise<void> {
  const before = logOf(d).filter((l) => l.start).length;
  const launched: Driven[] = [];
  const run = runWrapped(harnessOpts(d, "claude", [], launched, says));
  const started = () => logOf(d).filter((l) => l.start);
  await until(() => launched.length === 1 && started().length === before + 1, () => `says=${JSON.stringify(says)} out=${launched.map((l) => l.out.join("")).join("|")}`);
  expect(started().at(-1)?.fp).toBe(o.expectStart);
  for (const t of turns) launched[0]?.write(t);
  if (o.moves) {
    await until(() => launched.length === 2 && started().length === before + 2, () => `says=${JSON.stringify(says)} out=${launched.map((l) => l.out.join("")).join("|")}`);
    launched[1]?.write("/exit");
  } else {
    await until(() => logOf(d).filter((l) => l.turn === turns.at(-1)).length >= 1, () => `says=${JSON.stringify(says)}`);
    launched[0]?.write("/exit");
  }
  expect(await run).toBe(0);
}

test("item 9b: a named refusal recorded by the meter 25 h ago is not downgraded by an unnamed session 401, and still excludes", async () => {
  const d = harnessTmp(cleanups);
  await claudeVault(d);
  const w = join(d, "w");
  const gen = genOf(d)[IDS.a] as string;
  // A session is running on a when the meter's named mark comes in (as a long-lived session would see it), 25 h old.
  const before = logOf(d).filter((l) => l.start).length;
  const launched: Driven[] = [];
  const run = runWrapped(harnessOpts(d, "claude", [], launched, says));
  await until(() => launched.length === 1 && logOf(d).filter((l) => l.start).length === before + 1, () => `says=${JSON.stringify(says)}`);
  expect(logOf(d).filter((l) => l.start).at(-1)?.fp).toBe(fp(TOK.a));
  const markedAt = Date.now() - 25 * 3_600_000;
  writeMark(w, IDS.a, { state: "relogin", until: null, at: markedAt, reason: "named_refusal", strikes: 2, gen }, markedAt);
  launched[0]?.write("refused-plain"); // an UNNAMED 401 in that session, 25 h after the named mark
  await until(() => launched.length === 2 && logOf(d).filter((l) => l.start).length === before + 2, () => `says=${JSON.stringify(says)} out=${launched.map((l) => l.out.join("")).join("|")}`);
  expect(logOf(d).filter((l) => l.start).at(-1)?.fp).toBe(fp(TOK.b)); // the session moved off a
  launched[1]?.write("/exit");
  expect(await run).toBe(0);
  const mark = readMarks(w)[IDS.a];
  expect(mark).toMatchObject({ reason: "named_refusal", strikes: 2, at: markedAt, gen });
  // Still excluded: the next session starts on b.
  await session(d, ["hi"], { expectStart: fp(TOK.b), moves: false });
  expect(readMarks(w)[IDS.a]).toMatchObject({ reason: "named_refusal", strikes: 2, at: markedAt });
}, 60_000);

/** A meter check of every vault account through the real service over this harness vault (no daemon, no network). */
async function meterCheck(d: string): Promise<void> {
  const w = join(d, "w");
  const v = Vault.open(w, { keystore: fileKeyStore(w) });
  try {
    const entries = v.list();
    const f = fakeFetch();
    const svc = new AccountsService(w, log, () => undefined, { home: d, fetch: f.fetch, keychain: async () => null,
      vault: { list: () => entries, claudeToken: (id) => v.claudeToken(id) } });
    svc.syncVault();
    await svc.tick();
    expect(f.calls.length).toBeGreaterThan(0);
  } finally { v.close(); }
}

test("item 5 (watcher path): two unnamed session 401s exclude a login; a successful meter check makes it eligible again", async () => {
  const d = harnessTmp(cleanups);
  await claudeVault(d);
  const w = join(d, "w");
  await session(d, ["refused-plain"], { expectStart: fp(TOK.a), moves: true });
  expect(readMarks(w)[IDS.a]).toMatchObject({ state: "relogin", reason: "token_refused", strikes: 1 });
  await session(d, ["refused-plain"], { expectStart: fp(TOK.a), moves: true }); // one strike excluded nothing
  expect(readMarks(w)[IDS.a]).toMatchObject({ state: "relogin", reason: "token_refused", strikes: 2 });
  await session(d, ["hi"], { expectStart: fp(TOK.b), moves: false }); // confirmed: a is out
  await meterCheck(d); // the meter reads a's usage fine
  expect(readMarks(w)[IDS.a]).toBeUndefined();
  await session(d, ["hi"], { expectStart: fp(TOK.a), moves: false }); // eligible again
}, 90_000);

test("item 5 (watcher path): a NAMED session refusal stays through a successful meter check", async () => {
  const d = harnessTmp(cleanups);
  await claudeVault(d);
  const w = join(d, "w");
  await session(d, ["refused"], { expectStart: fp(TOK.a), moves: true });
  const named = readMarks(w)[IDS.a];
  expect(named).toMatchObject({ state: "relogin", reason: "named_refusal", strikes: 2 });
  await meterCheck(d);
  expect(readMarks(w)[IDS.a]).toMatchObject({ reason: "named_refusal", strikes: 2, at: named?.at });
  await session(d, ["hi"], { expectStart: fp(TOK.b), moves: false }); // still out
}, 60_000);
