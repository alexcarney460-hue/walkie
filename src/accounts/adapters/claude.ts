// Claude Code subscription accounts.
//   identify: ~/.claude.json (or $CLAUDE_CONFIG_DIR/.claude.json) `oauthAccount` — account/org uuids, email, tier.
//   token:    the CURRENT access token, read-only: macOS Keychain item "Claude Code-credentials" (default config dir
//             only), else <config dir>/.credentials.json (Linux / WSL). The item is read with /usr/bin/security, the
//             tool Claude Code itself writes it with (so it is on the item's access list and reads without a prompt),
//             in its own session with no terminal, a minimal environment and a hard 3 s deadline; any failure but
//             "not found" turns Keychain reads off for 6 h (poll.ts).
//   usage:    GET https://api.anthropic.com/api/oauth/usage (anthropic-beta: oauth-2025-04-20); `limits[]` parsed
//             generically (session / weekly / weekly per model), five_hour / seven_day as the fallback.
// Never calls a token or refresh endpoint: an expiring token is skipped until Claude Code refreshes it itself.
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { AccountWindow } from "../../protocol/accounts.ts";
import { runProcess, type RunOptions, type RunResult } from "../../daemon/procs.ts";
import { getUsageJson, USAGE_URLS, type FetchLike } from "../http.ts";
import { accountId, claudePlan, maskEmail, modelScope } from "../mask.ts";
import type { AccessToken, Identity, Login, Reading } from "../types.ts";
import { num, readingFrom, toMs, window } from "../windows.ts";

export const KEYCHAIN_SERVICE = "Claude Code-credentials";

/** A digest of the stable refresh credential (or setup token), scoped to the account ID. */
export function claudeFingerprintFrom(raw: string, id: string): string | null {
  try {
    const oauth = (JSON.parse(raw) as { claudeAiOauth?: Record<string, unknown> }).claudeAiOauth;
    const refresh = oauth?.refreshToken;
    const access = oauth?.accessToken;
    const expires = oauth?.expiresAt;
    const setup = typeof access === "string" && /^sk-ant-oat[0-9]{2}-[A-Za-z0-9_-]{16,1024}$/.test(access)
      && (expires === null || expires === undefined || (typeof expires === "number" && expires > Date.now() + 30 * 86_400_000));
    const value = typeof refresh === "string" && refresh ? refresh : setup ? access : null;
    if (typeof value !== "string" || !value || value.length > 8_192) return null;
    return createHash("sha256").update(`${id.length}:${id}:${value}`).digest("hex");
  } catch { return null; }
}

/** File-backed Claude login fingerprint; Keychain-backed defaults are checked asynchronously by the service. */
export function claudeFingerprint(login: Login, id: string): string | null {
  const file = join(login.dir, ".credentials.json");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 64 * 1024) return null;
    return claudeFingerprintFrom(readFileSync(file, "utf8"), id);
  } catch { return null; }
}
export const BETA_HEADER = "oauth-2025-04-20";

/** The global config file for a config dir: ~/.claude.json for the default dir, <dir>/.claude.json otherwise. */
export function claudeJsonPath(login: Login, home = homedir()): string {
  return login.isDefault ? join(home, ".claude.json") : join(login.dir, ".claude.json");
}

const OauthAccount = z.object({
  accountUuid: z.string().min(8).max(100),
  organizationUuid: z.string().max(100).nullable().optional(),
  emailAddress: z.string().max(320).nullable().optional(),
  organizationRateLimitTier: z.string().max(100).nullable().optional(),
  billingType: z.string().max(100).nullable().optional(),
});

/** Identity from the parsed global config (exported for fixtures). */
export function claudeIdentityFrom(config: unknown): Identity | null {
  const oa = OauthAccount.safeParse((config as { oauthAccount?: unknown } | null)?.oauthAccount);
  if (!oa.success) return null;
  const a = oa.data;
  return {
    provider: "claude",
    id: accountId("claude", a.accountUuid, a.organizationUuid ?? ""),
    label: maskEmail(a.emailAddress) ?? "Claude account",
    plan: claudePlan(a.organizationRateLimitTier),
  };
}

export function identifyClaude(login: Login, home = homedir()): Identity | null {
  const path = claudeJsonPath(login, home);
  if (!existsSync(path)) return null;
  try {
    return claudeIdentityFrom(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return null;
  }
}

const Creds = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(8).max(8_192),
    expiresAt: z.number().nullable().optional(),
    scopes: z.array(z.string().max(128)).max(32).optional(),
    subscriptionType: z.string().max(128).optional(),
    refreshTokenExpiresAt: z.number().nullable().optional(),
  }),
});

/** The access token from a credentials JSON (Keychain item or .credentials.json); nothing else is kept. */
export function claudeTokenFrom(raw: string): AccessToken | null {
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const c = Creds.safeParse(parsed);
  if (!c.success) return null;
  const o = c.data.claudeAiOauth;
  const refreshExp = o.refreshTokenExpiresAt ?? null;
  return {
    value: o.accessToken, expiresAt: o.expiresAt ?? null,
    ...(o.scopes ? { scopes: o.scopes } : {}),
    ...(o.subscriptionType ? { subscriptionType: o.subscriptionType } : {}),
    ...(refreshExp !== null && refreshExp < Date.now() ? { refreshExpired: true } : {}),
  };
}

/**
 * Reads the Keychain item's secret: the secret, null when there is no such item, "timeout" when `security` did not
 * finish by the deadline (it may be showing a prompt) and "unavailable" for any other failure (locked Keychain,
 * interaction not allowed, a refused access). Either of the last two turns Keychain reads off for 6 h.
 */
export type KeychainReader = (service: string, signal?: AbortSignal) => Promise<string | null | "timeout" | "unavailable">;

export const KEYCHAIN_TIMEOUT_MS = 3_000;
/** readClaudeToken's own bound on any reader (a reader that never answers cannot hold up the poll). */
export const KEYCHAIN_DEADLINE_MS = KEYCHAIN_TIMEOUT_MS + 1_500;
/** `security` exit status for errSecItemNotFound. */
const SECURITY_NOT_FOUND = 44;

export type Runner = (argv: string[], opts: RunOptions) => Promise<RunResult>;

export function makeSystemKeychain(run: Runner = runProcess, platform: string = process.platform): KeychainReader {
  return async (service, signal) => {
    if (platform !== "darwin") return null;
    const r = await run(["/usr/bin/security", "find-generic-password", "-s", service, "-w"], {
      timeoutMs: KEYCHAIN_TIMEOUT_MS, max: 256 * 1024, detached: true, killGraceMs: 500,
      signal,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: homedir() },
    });
    if (r.kind === "timeout") return "timeout";
    if (r.kind !== "ok") return "unavailable";
    if (r.code === SECURITY_NOT_FOUND) return null;
    if (r.code !== 0) return "unavailable";
    return r.stdout.trim() || null;
  };
}

export const systemKeychain: KeychainReader = makeSystemKeychain();

/** One backoff per reader, shared by accounts polling and seat launches in this process. */
const keychainHolds = new WeakMap<KeychainReader, number>();
const keychainReads = new WeakMap<KeychainReader, Promise<Awaited<ReturnType<KeychainReader>>>>();
export function blockClaudeKeychain(reader: KeychainReader, until: number): void {
  keychainHolds.set(reader, Math.max(keychainHolds.get(reader) ?? 0, until));
}
export function guardedClaudeKeychain(reader: KeychainReader, blockMs: number): KeychainReader {
  return async (service) => {
    if ((keychainHolds.get(reader) ?? 0) > Date.now()) return "unavailable";
    const running = keychainReads.get(reader);
    if (running) return running;
    const pending = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), KEYCHAIN_TIMEOUT_MS + 500); });
        const result = await Promise.race([Promise.resolve().then(() => reader(service)).catch((): "unavailable" => "unavailable"), deadline]);
        if (result === "timeout" || result === "unavailable") blockClaudeKeychain(reader, Date.now() + blockMs);
        return result;
      } finally {
        clearTimeout(timer);
        keychainReads.delete(reader);
      }
    })();
    keychainReads.set(reader, pending);
    return pending;
  };
}

export type TokenResult = AccessToken | "none" | "keychain_unavailable";

/**
 * `onRaw` (round 6) sees the credential JSON the token came from, in this call only, so the poller can digest the
 * credential it actually used (claudeFingerprintFrom) and apply the result to that generation and no other.
 */
export async function readClaudeToken(login: Login, keychain: KeychainReader, deadlineMs = KEYCHAIN_DEADLINE_MS, minLeftMs = 0, signal?: AbortSignal,
  onRaw?: (raw: string) => void): Promise<TokenResult> {
  if (signal?.aborted) return "keychain_unavailable";
  const file = join(login.dir, ".credentials.json");
  if (existsSync(file)) {
    try {
      const raw = readFileSync(file, "utf8");
      const t = claudeTokenFrom(raw);
      if (t && (minLeftMs === 0 || (t.expiresAt !== null && Number.isFinite(t.expiresAt) && t.expiresAt >= Date.now() + minLeftMs))) { onRaw?.(raw); return t; }
    } catch { /* fall through */ }
  }
  if (!login.isDefault) return "none";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), deadlineMs); });
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<"unavailable">((resolve) => {
    onAbort = () => resolve("unavailable");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const raw = await Promise.race([keychain(KEYCHAIN_SERVICE, signal).catch((): "unavailable" => "unavailable"), late, aborted]);
  clearTimeout(timer);
  if (onAbort) signal?.removeEventListener("abort", onAbort);
  if (raw === "timeout" || raw === "unavailable") return "keychain_unavailable";
  const t = raw ? claudeTokenFrom(raw) : null;
  if (t && raw) onRaw?.(raw);
  return t || "none";
}

const Limit = z.object({
  kind: z.string().max(64).nullable().optional(),
  group: z.string().max(64).nullable().optional(),
  percent: z.number().nullable().optional(),
  resets_at: z.string().max(64).nullable().optional(),
  scope: z.object({
    model: z.object({ display_name: z.string().max(100).nullable().optional() }).nullable().optional(),
  }).nullable().optional(),
});
const LegacyWindow = z.object({ utilization: z.number().nullable().optional(), resets_at: z.string().max(64).nullable().optional() });

function limitWindow(raw: unknown): AccountWindow | null {
  const p = Limit.safeParse(raw);
  if (!p.success || typeof p.data.percent !== "number") return null;
  const l = p.data;
  const tag = `${l.kind ?? ""} ${l.group ?? ""}`.toLowerCase();
  const named = l.scope?.model?.display_name;
  const model = modelScope(named);
  const resets = toMs(l.resets_at);
  if (tag.includes("session")) return window("session", l.percent as number, resets, 5 * 3600);
  // A per-model window whose name is not a model name stays unnamed ("other"), never shown as the account's weekly.
  if (tag.includes("week")) {
    if (model) return window("weekly_model", l.percent as number, resets, 7 * 86_400, model);
    return named ? window("other", l.percent as number, resets, 7 * 86_400) : window("weekly", l.percent as number, resets, 7 * 86_400);
  }
  return window("other", l.percent as number, resets, null, null);
}

/** Parses the /api/oauth/usage body. Metered top-level windows fill gaps in `limits[]`. */
export function parseClaudeUsage(body: unknown, at: number): Reading {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const limits = Array.isArray(b.limits) ? b.limits.slice(0, 32) : [];
  const windows = limits.map(limitWindow).filter((w): w is AccountWindow => w !== null);
  const legacy: Array<[string, AccountWindow["kind"], string | null]> = [
    ["five_hour", "session", null], ["seven_day", "weekly", null],
    ...(limits.length ? [] : [["seven_day_opus", "weekly_model", "Opus"], ["seven_day_sonnet", "weekly_model", "Sonnet"]] as Array<[string, AccountWindow["kind"], string | null]>),
  ];
  const fallback = legacy.flatMap(([key, kind, scope]) => {
    const w = LegacyWindow.safeParse(b[key]);
    const u = w.success ? num(w.data.utilization) : null;
    if (!w.success || u === null) return [];
    return [window(kind, u, toMs(w.data.resets_at), kind === "session" ? 5 * 3600 : 7 * 86_400, scope)];
  });
  const keys = new Set(windows.map((w) => `${w.kind}:${w.scope ?? ""}`));
  const combined = [...windows, ...fallback.filter((w) => !keys.has(`${w.kind}:${w.scope ?? ""}`))];
  // One of each kind (and one per model), in the order the API listed them.
  const seen = new Set<string>();
  const unique = combined.filter((w) => {
    const k = `${w.kind}:${w.scope ?? ""}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const order = { session: 0, weekly: 1, weekly_model: 2, other: 3 } as const;
  return readingFrom(at, [...unique].sort((a, b) => order[a.kind] - order[b.kind]), "api");
}

export async function fetchClaudeUsage(fetchFn: FetchLike, token: AccessToken, at: number): Promise<Reading> {
  const body = await getUsageJson(fetchFn, USAGE_URLS.claude, {
    Authorization: `Bearer ${token.value}`, "anthropic-beta": BETA_HEADER,
  }, token.value);
  return parseClaudeUsage(body, at);
}
