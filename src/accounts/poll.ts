// One usage poll for one account on the machine that holds its login. Reads the CLI's CURRENT access token
// read-only, never refreshes it (an expiring token is skipped: the CLI refreshes it the next time it runs), and asks
// only the allow-listed usage endpoints (http.ts). Returns the reading and when to poll next.
import { lstatSync, readdirSync, realpathSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { AccountCompute, AccountProvider, AccountUsage, CloudUsage, ResetClock } from "../protocol/accounts.ts";
import { claudeFingerprintFrom, fetchClaudeUsage, readClaudeToken, type KeychainReader } from "./adapters/claude.ts";
import { fetchCodexUsage, passiveCodexReading, readCodexToken } from "./adapters/codex.ts";
import { wasCodexSessionsShared } from "./vault/codex-shared.ts";
import { grokReading, identifyGrok } from "./adapters/grok.ts";
import { fetchKimiIdentity, fetchKimiUsage, readKimiToken } from "./adapters/kimi.ts";
import { pollGoogleAccount } from "./adapters/google.ts";
import { pollKaggleAccount } from "./adapters/kaggle.ts";
import { pollModalAccount, type ModalRunner } from "./adapters/modal.ts";
import { errorName, UsageHttpError, type FetchLike } from "./http.ts";
import { unknownReading, type AccessToken, type Identity, type Login, type Reading } from "./types.ts";

export const POLL_MS = 5 * 60_000;
export const FAST_POLL_MS = 60_000;
/** A window at least this used polls every FAST_POLL_MS. */
export const FAST_POLL_USED_PCT = 80;
export const MAX_BACKOFF_MS = 30 * 60_000;
/** A token expiring sooner than this is left alone (the CLI is about to refresh it). */
export const TOKEN_MARGIN_MS = 2 * 60_000;
export const RELOGIN_RETRY_MS = 15 * 60_000;
export const KEYCHAIN_BLOCK_MS = 6 * 60 * 60_000;
export const RESET_REREAD_DELAY_MS = 60_000;

/** Bring a read forward shortly after a future provider reset; a past reset cannot create a poll loop. */
export function nextResetPollAt(clock: readonly ResetClock[], usage: AccountUsage | Reading | null, now: number): number | null {
  const due = clock.flatMap((c) => c.resets_at !== null && c.resets_at > now && (usage?.at ?? 0) < c.resets_at
    ? [c.resets_at + RESET_REREAD_DELAY_MS] : []);
  return due.length ? Math.min(...due) : null;
}

export interface PollDeps {
  fetch: FetchLike;
  keychain: KeychainReader;
  now: number;
  /** Keychain reads are off until then (it did not answer without a prompt). */
  keychainBlockedUntil: number;
  /** How many polls in a row were skipped for an expiring token (Opus LOW 5: after the first, every 5 min). */
  tokenSkips?: number;
  /** ACCOUNTS-2: a vault Claude account's setup-token (read for this one request). */
  vaultToken?: { read: () => Promise<string>; expiresAt: number | null };
  /** This machine's Codex vault root; even an unreadable vault index may leave shared sessions links here. */
  codexVaultRoot?: string;
  /** This login's sessions folder was shared before; its unlabelled rollout files remain unsafe to attribute. */
  passiveBlocked?: boolean;
  /** User home directory & walkie home directory (for Google local & vaulted credential lookup). */
  home?: string;
  walkieHome?: string;
  /** Whether local Google Antigravity reads may consult macOS Keychain (disabled when tests inject a mock keychain). */
  allowAgyKeychain?: boolean;
  /** Revalidate the selected direct Claude identity immediately after its asynchronous credential read. */
  claudeIdentityCurrent?: () => boolean;
  /** The retry state belongs only to this direct credential. */
  claudePreviousFingerprint?: string;
  /** Injectable Modal CLI runner (for tests; defaults to local `modal` binary). */
  modalRunner?: ModalRunner;
}

/** A vault setup-token the usage endpoint will not meter is asked again this rarely. */
export const METERLESS_RETRY_MS = 6 * 60 * 60_000;

export interface PollResult {
  /** This request obtained a new API measurement; retained readings on failures never set this. */
  measured?: true;
  /** null: keep the previous reading (a transient failure); it goes stale on its own. */
  reading: Reading | null;
  nextInMs: number;
  /** Backoff to carry into the next failure (0 after a success). */
  backoffMs: number;
  /** Kimi / Google / Kaggle / Modal: the verified account the token belongs to. */
  identity?: Identity;
  /** Google: bundled Colab compute summary (CCUs, burn rate, active VMs, eligible GPUs/TPUs). */
  compute?: AccountCompute;
  /** Kaggle / Modal: cloud GPU/compute usage summary (weekly GPU/TPU hours, billing spend/credits, active jobs). */
  cloudUsage?: CloudUsage;
  keychainBlockedUntil?: number;
  /** A short scrubbed error for the log (never contains the token). */
  error?: string;
  /** This poll was skipped for an expiring token. */
  skipped?: true;
  /** Positive evidence that the local Codex sessions folder is or was shared; persist the passive-reading fence. */
  passiveShared?: true;
  /** HTTP 401 classification. The body is inspected at the HTTP boundary and never retained here. */
  refusal?: "named" | "generic";
  /**
   * Round 6: the digest (claudeFingerprintFrom, never a token) of the Claude credential this poll actually read, so the
   * service applies the result to that credential generation and never to one that replaced it meanwhile.
   */
  fingerprint?: string;
}

export function cadence(r: Reading): number {
  return r.windows.some((w) => w.used_pct >= FAST_POLL_USED_PCT) ? FAST_POLL_MS : POLL_MS;
}

/**
 * A failed poll. A named 401 needs a re-login; a generic 401 is a strike. Anything else, 403 included (a scope or policy
 * refusal a new login may not fix), backs off 5 → 10 → 20 → 30 min, or longer when Retry-After says so. The error is
 * a fixed code (http.ts); an unexpected exception is logged by its class name only.
 */
function failed(err: unknown, prev: Reading | null, backoffMs: number, now: number): PollResult {
  const http = err instanceof UsageHttpError ? err : null;
  const status = http?.status ?? 0;
  const error = http ? `${http.message}${http.diagnostic ? `; ${http.diagnostic}` : ""}` : `usage poll failed (${errorName(err)})`;
  if (status === 401) {
    return http?.namedRefusal
      ? { reading: { ...unknownReading(now, "login_expired"), state: "relogin" }, nextInMs: RELOGIN_RETRY_MS, backoffMs: 0, error, refusal: "named" }
      : { reading: prev ? { ...prev, check_reason: "http_error" } : unknownReading(now, "http_error"),
        nextInMs: FAST_POLL_MS, backoffMs: 0, error, refusal: "generic" };
  }
  const backoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_MS, backoffMs * 2 || POLL_MS));
  const next = Math.max(backoff, http?.retryAfterMs ?? 0);
  const reason = status === 429 ? "rate_limited" : "http_error";
  const errorPage = http?.message === "usage response is not JSON";
  return { reading: prev ? { ...prev, check_reason: reason, error_page: errorPage ? true : undefined } : { ...unknownReading(now, reason), ...(errorPage ? { error_page: true as const } : {}) }, nextInMs: next, backoffMs: backoff, error };
}

/** Whether a token may be used now: false when it expires within the margin (never refreshed by us). */
export function tokenUsable(t: AccessToken, now: number): boolean {
  return t.expiresAt === null || t.expiresAt - now > TOKEN_MARGIN_MS;
}

/**
 * An expiring token is skipped (never refreshed). The first skip re-checks in 60 s (the CLI is probably refreshing it
 * right now); after that every 5 min, so an idle login is not read every minute for a week.
 */
function tokenGate(t: AccessToken, prev: Reading | null, now: number, skips: number): PollResult | null {
  if (tokenUsable(t, now)) return null;
  if (t.refreshExpired) return { reading: { ...unknownReading(now, "login_expired"), state: "relogin" }, nextInMs: RELOGIN_RETRY_MS, backoffMs: 0 };
  return {
    reading: prev && prev.state !== "unknown" ? null : unknownReading(now, "token_expiring"),
    nextInMs: skips > 0 ? POLL_MS : FAST_POLL_MS, backoffMs: 0, skipped: true,
  };
}

/**
 * A vault setup-token (ACCOUNTS-2): tried once on the usage endpoint. A setup-token may carry only the inference
 * scope, so a 401 / 403 there means "no meter for this login" (reason no_usage_api, asked again in 6 h), never
 * "needs re-login": a refused token is learned from a session that actually used it (a mark).
 */
async function pollVaultClaude(prev: Reading | null, backoffMs: number, d: PollDeps & { vaultToken: NonNullable<PollDeps["vaultToken"]> }): Promise<PollResult> {
  let value: string;
  try { value = await d.vaultToken.read(); } catch (err) {
    return { reading: unknownReading(d.now, "no_token"), nextInMs: POLL_MS, backoffMs: 0, error: `vault read failed (${errorName(err)})` };
  }
  try {
    const r = await fetchClaudeUsage(d.fetch, { value, expiresAt: d.vaultToken.expiresAt }, d.now);
    return { reading: r, measured: true, nextInMs: Math.max(POLL_MS, cadence(r)), backoffMs: 0 };
  } catch (err) {
    const status = err instanceof UsageHttpError ? err.status : 0;
    if (status === 401 && err instanceof UsageHttpError && err.namedRefusal) return failed(err, prev, backoffMs, d.now);
    if (status === 401 || status === 403) return { reading: unknownReading(d.now, "no_usage_api"), nextInMs: METERLESS_RETRY_MS, backoffMs: 0 };
    return failed(err, prev, backoffMs, d.now);
  }
}

async function pollClaude(login: Login, identity: Identity, prev: Reading | null, backoffMs: number, d: PollDeps): Promise<PollResult> {
  if (login.vault) return d.vaultToken ? pollVaultClaude(prev, backoffMs, { ...d, vaultToken: d.vaultToken }) : { reading: unknownReading(d.now, "no_token"), nextInMs: POLL_MS, backoffMs: 0 };
  if (login.isDefault && d.keychainBlockedUntil > d.now) {
    return { reading: prev ? { ...prev, check_reason: "keychain_unavailable" } : unknownReading(d.now, "keychain_unavailable"), nextInMs: d.keychainBlockedUntil - d.now, backoffMs: 0 };
  }
  let fingerprint: string | null = null;
  const t = await readClaudeToken(login, d.keychain, undefined, 0, undefined, (raw) => { fingerprint = claudeFingerprintFrom(raw, identity.id); });
  const stamp = (r: PollResult): PollResult => fingerprint ? { ...r, fingerprint } : r;
  if (d.claudeIdentityCurrent && !d.claudeIdentityCurrent()) return { reading: null, nextInMs: POLL_MS, backoffMs: 0 };
  if (t === "keychain_unavailable") {
    return { reading: prev ? { ...prev, check_reason: "keychain_unavailable" } : unknownReading(d.now, "keychain_unavailable"), nextInMs: KEYCHAIN_BLOCK_MS, backoffMs: 0, keychainBlockedUntil: d.now + KEYCHAIN_BLOCK_MS };
  }
  if (t === "none") return { reading: unknownReading(d.now, "no_token"), nextInMs: POLL_MS, backoffMs: 0 };
  const gate = tokenGate(t, prev, d.now, d.tokenSkips ?? 0);
  if (gate) return stamp(gate);
  const failureBackoff = d.claudePreviousFingerprint && fingerprint && d.claudePreviousFingerprint !== fingerprint ? 0 : backoffMs;
  try {
    const r = await fetchClaudeUsage(d.fetch, t, d.now);
    return stamp({ reading: r, measured: true, nextInMs: Math.max(POLL_MS, cadence(r)), backoffMs: 0 });
  } catch (err) {
    return stamp(failed(err, prev, failureBackoff, d.now));
  }
}

function keepResets(r: Reading | null, prev: Reading | null): Reading | null {
  return r && !r.resets && prev?.resets ? { ...r, resets: prev.resets } : r;
}

type ShareState = "shared" | "unshared" | "unknown";

export function sharesCodexSessions(login: Login, vaultRoot?: string): ShareState {
  if (!vaultRoot) return "unshared";
  let sessions: string;
  try { sessions = realpathSync(join(login.dir, "sessions")); } catch { return "unknown"; }
  const marked = wasCodexSessionsShared(vaultRoot, sessions);
  if (marked === "shared") return "shared";
  let homes: Dirent[];
  try { homes = readdirSync(vaultRoot, { withFileTypes: true }); }
  catch (err) { return (err as NodeJS.ErrnoException).code === "ENOENT" ? marked : "unknown"; }
  let uncertain = marked === "unknown";
  for (const home of homes) {
    const homePath = join(vaultRoot, home.name);
    if (!home.isDirectory()) {
      if (!home.isSymbolicLink()) continue;
      try { if (!statSync(homePath).isDirectory()) continue; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") uncertain = true;
        continue;
      }
    }
    const link = join(vaultRoot, home.name, "sessions");
    try {
      if (!lstatSync(link).isSymbolicLink()) continue;
      if (realpathSync(link) === sessions) return "shared";
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") uncertain = true; }
  }
  return uncertain ? "unknown" : "unshared";
}

async function pollCodex(login: Login, identity: Identity, prev: Reading | null, backoffMs: number, d: PollDeps): Promise<PollResult> {
  // A session file says nothing about limit resets: the last API reading's count is carried over (RESET-1).
  // A vault account home shares sessions/ with the user's own CODEX_HOME: its session files are not this login's.
  const sharing = login.vault ? "unshared" : sharesCodexSessions(login, d.codexVaultRoot);
  const shared = sharing === "shared";
  const safePrev = prev?.reason === "reading_now" || ((sharing !== "unshared" || d.passiveBlocked) && prev?.source === "session") ? null : prev;
  const passive = login.vault || sharing !== "unshared" || d.passiveBlocked
    ? null : (() => { try { return keepResets(passiveCodexReading(login, d.now), safePrev); } catch { return null; } })();
  const finish = (result: PollResult): PollResult => shared ? { ...result, passiveShared: true } : result;
  // A session-log refusal is accepted only in the named shapes (parseCodexSessionRefusal), so it is a named refusal.
  if (passive?.state === "relogin") return finish({ reading: passive, nextInMs: RELOGIN_RETRY_MS, backoffMs: 0, refusal: "named" });
  let credentialIssue: string | undefined;
  const t = readCodexToken(login, (reason) => { credentialIssue = reason; });
  if (t === "none") return finish(passive ? { reading: passive, nextInMs: cadence(passive), backoffMs: 0 } : { reading: unknownReading(d.now, "no_token"), nextInMs: POLL_MS, backoffMs: 0, ...(credentialIssue ? { error: credentialIssue } : {}) });
  if (t.apiKey) return finish({ reading: unknownReading(d.now, "api_key_login"), nextInMs: 60 * 60_000, backoffMs: 0 });
  const gate = tokenGate(t, safePrev, d.now, d.tokenSkips ?? 0);
  if (gate) return finish(passive && gate.reading?.state !== "relogin" ? { ...gate, reading: passive } : gate);
  try {
    let label: string | undefined;
    const r = await fetchCodexUsage(d.fetch, t, d.now, (masked) => { label = masked; });
    return finish({ reading: r, nextInMs: cadence(r), backoffMs: 0, ...(label && identity.label === "ChatGPT account" ? { identity: { ...identity, label } } : {}) });
  } catch (err) {
    const f = failed(err, safePrev, backoffMs, d.now);
    // A session file's reading is better than none (or than a stale API reading) while the endpoint fails.
    return finish(passive && f.reading?.state !== "relogin" && (!safePrev || passive.at > safePrev.at) ? { ...f, reading: passive } : f);
  }
}

/**
 * Kimi has no identity file: /me is asked on EVERY poll with the same token as /usages, so the reading is always
 * attributed to the account that token belongs to (a login change moves it; Codex MED 5). No answer, no reading.
 */
async function pollKimi(login: Login, prev: Reading | null, backoffMs: number, d: PollDeps): Promise<PollResult> {
  let credentialIssue: string | undefined;
  const t = readKimiToken(login, (reason) => { credentialIssue = reason; });
  if (t === "none") return { reading: unknownReading(d.now, "no_token"), nextInMs: POLL_MS, backoffMs: 0, ...(credentialIssue ? { error: credentialIssue } : {}) };
  const gate = tokenGate(t, prev, d.now, d.tokenSkips ?? 0);
  if (gate) return gate;
  try {
    const real = await fetchKimiIdentity(d.fetch, t);
    if (!real) throw new UsageHttpError(0, "usage identity unreadable");
    const r = await fetchKimiUsage(d.fetch, t, d.now);
    return { reading: r, nextInMs: cadence(r), backoffMs: 0, identity: real };
  } catch (err) {
    return failed(err, prev, backoffMs, d.now);
  }
}

/** One poll of one account. Never throws. */
export async function pollAccount(provider: AccountProvider, login: Login, identity: Identity, prev: Reading | null, backoffMs: number, d: PollDeps): Promise<PollResult> {
  try {
    if (provider === "claude") return await pollClaude(login, identity, prev, backoffMs, d);
    if (provider === "codex") return await pollCodex(login, identity, prev, backoffMs, d);
    if (provider === "kimi") return await pollKimi(login, prev, backoffMs, d);
    if (provider === "google") {
      const res = await pollGoogleAccount(login, identity, prev, backoffMs, {
        fetch: d.fetch,
        now: d.now,
        home: d.home ?? "",
        walkieHome: d.walkieHome,
        allowKeychain: d.allowAgyKeychain,
      });
      return res;
    }
    if (provider === "kaggle") {
      return await pollKaggleAccount(login, identity, prev, backoffMs, {
        fetch: d.fetch,
        now: d.now,
        home: d.home ?? "",
        walkieHome: d.walkieHome,
      });
    }
    if (provider === "modal") {
      return await pollModalAccount(login, identity, prev, backoffMs, {
        now: d.now,
        home: d.home ?? "",
        walkieHome: d.walkieHome,
        runner: d.modalRunner,
      });
    }
    const fresh = identifyGrok(login, d.now) ?? identity;
    return { reading: grokReading(login, fresh, d.now), nextInMs: FAST_POLL_MS, backoffMs: 0 }; // a local log read, no request
  } catch (err) {
    return failed(err, prev, backoffMs, d.now);
  }
}
