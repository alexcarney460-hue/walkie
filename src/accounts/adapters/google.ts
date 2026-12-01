// Google accounts & bundled Colab compute adapter.
//   identify: vaulted ~/.walkie/vault/google/<id>/meta.json, else local ~/.gemini/google_accounts.json /
//             ~/.config/colab-cli/token.json / ~/.gemini/oauth_creds.json (id_token claims).
//   poll:     verifies identity via GET https://www.googleapis.com/oauth2/v2/userinfo and reads Colab Compute Units
//             + live GPU/TPU assignments via https://colab.research.google.com/tun/m/{ccu-info,assignments}.
//   refresh:  for vaulted accounts owned by Sqwakie, persists refreshed access_token atomically (0600);
//             for unvaulted ~/.config/colab-cli/token.json, caches refreshed access_token in memory only (never mutates
//             colab-cli's file on disk). Never prints or leaks any token.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { AccountCompute } from "../../protocol/accounts.ts";
import { PLAN_RE } from "../../protocol/accounts.ts";
import {
  fetchColabCcuInfo,
  fetchGoogleUserInfo,
  GoogleClientError,
  listColabAssignments,
  refreshGoogleOAuthToken,
  type ColabAssignment,
  type ColabCcuInfo,
  type GoogleOAuthCredential,
} from "../../daemon/compute/google-client.ts";
import type { FetchLike } from "../http.ts";
import { accountId, maskEmail } from "../mask.ts";
import { unknownReading, type Identity, type Login, type Reading } from "../types.ts";
import { inferredVaultHome, readVaultCredential } from "../vault/vault-path.ts";
import { writeGoogleAgyVaultFiles, writeGoogleVaultFiles } from "../vault/google-home.ts";
import { localAgyTokenPath, parseGoogleAgyToken, readLocalAgyToken, renewGoogleAgyToken } from "../vault/google-access.ts";
import { toMs } from "../windows.ts";

const MAX_CRED_BYTES = 64 * 1024;
const TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;

/** In-memory cache of refreshed short-lived Google access tokens (never written to unvaulted CLI files). */
const accessCache = new Map<string, { accessToken: string; expiresAt: number }>();

export function clearGoogleAccessCache(): void {
  accessCache.clear();
}

export const localColabTokenPath = (home: string): string => join(home, ".config", "colab-cli", "token.json");
export const localGeminiAccountsPath = (home: string): string => join(home, ".gemini", "google_accounts.json");
export const localGeminiOAuthPath = (home: string): string => join(home, ".gemini", "oauth_creds.json");
export const localAgyLoginDir = (home: string): string => join(home, ".gemini", "antigravity-cli");

function readSafeRegularFile(path: string, maxBytes = MAX_CRED_BYTES): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function hasLocalGoogleLogin(home: string, opts: { allowKeychain?: boolean } = {}): boolean {
  for (const p of [localColabTokenPath(home), localGeminiAccountsPath(home), localGeminiOAuthPath(home), localAgyTokenPath(home)]) {
    try {
      const st = lstatSync(p);
      if (st.isFile() && !st.isSymbolicLink() && st.size > 0 && st.size <= MAX_CRED_BYTES) return true;
    } catch { /* missing */ }
  }
  return readLocalAgyToken(home, opts) !== null;
}

export function hasLocalAgyLogin(home: string, opts: { allowKeychain?: boolean } = {}): boolean {
  return readLocalAgyToken(home, opts) !== null;
}

const CredSchema = z.object({
  token: z.string().nullable().optional(),
  access_token: z.string().nullable().optional(),
  refresh_token: z.string().nullable().optional(),
  token_uri: z.string().nullable().optional(),
  client_id: z.string().nullable().optional(),
  client_secret: z.string().nullable().optional(),
  scopes: z.array(z.string()).optional(),
  scope: z.string().optional(),
  account: z.string().nullable().optional(),
  expiry: z.string().nullable().optional(),
  expiry_date: z.number().nullable().optional(),
  id_token: z.string().nullable().optional(),
}).passthrough();

const MetaSchema = z.object({
  sub: z.string().min(1).max(128),
  label: z.string().min(1).max(48),
  plan: z.string().max(24).nullable().optional(),
});

function decodeJwtPayload(jwt: string | null | undefined): Record<string, unknown> | null {
  if (!jwt || typeof jwt !== "string") return null;
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseCredJson(text: string): GoogleOAuthCredential | null {
  try {
    const p = CredSchema.safeParse(JSON.parse(text));
    if (!p.success) return null;
    const d = p.data;
    const scopes = d.scopes ?? (typeof d.scope === "string" ? d.scope.split(/\s+/).filter(Boolean) : undefined);
    return {
      token: d.token ?? d.access_token ?? null,
      refresh_token: d.refresh_token ?? null,
      token_uri: d.token_uri ?? null,
      client_id: d.client_id ?? null,
      client_secret: d.client_secret ?? null,
      ...(scopes ? { scopes } : {}),
      account: d.account ?? null,
      expiry: d.expiry ?? null,
      access_token: d.access_token ?? null,
      expiry_date: d.expiry_date ?? null,
      id_token: d.id_token ?? null,
    };
  } catch {
    return null;
  }
}

function agyStoredToOAuthCred(rawText: string): GoogleOAuthCredential | null {
  const parsed = parseGoogleAgyToken(rawText);
  if (!parsed) return null;
  return {
    token: parsed.token.access_token,
    access_token: parsed.token.access_token,
    refresh_token: parsed.token.refresh_token ?? null,
    expiry: parsed.token.expiry ?? null,
    account: parsed.id_token_email ?? null,
  };
}

/** Reads a Google OAuth credential from a vault home or local colab-cli/gemini/agy files. */
export function readGoogleCredential(
  login: Login,
  home: string,
  walkieHome?: string,
  refusal: (reason: string) => void = () => undefined,
  opts: { allowKeychain?: boolean } = {},
): {
  cred: GoogleOAuthCredential;
  path: string;
  hasColabScope: boolean;
  vaultHome: { walkieHome: string; home: string } | null;
  agyVaultRaw?: string;
} | null {
  const vault = inferredVaultHome("google", login.dir);
  if (login.vault || vault) {
    const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
    const vh = vault?.home ?? login.dir;
    const text = readVaultCredential(wh, "google", vh, "token.json", MAX_CRED_BYTES, refusal);
    if (text !== null) {
      const cred = parseCredJson(text);
      if (cred) {
        return {
          cred,
          path: join(vh, "token.json"),
          hasColabScope: credHasColabScope(cred),
          vaultHome: { walkieHome: wh, home: vh },
        };
      }
    }
    const agyText = readVaultCredential(wh, "google", vh, "agy-token.json", MAX_CRED_BYTES, refusal);
    if (agyText !== null) {
      const cred = agyStoredToOAuthCred(agyText);
      if (cred) {
        return {
          cred,
          path: join(vh, "agy-token.json"),
          // Antigravity OAuth carries cloud-platform scope which works on Colab ccu-info/assignments;
          // pollGoogleAccount degrades cleanly to no_usage_api on 403 scope_denied.
          hasColabScope: true,
          vaultHome: { walkieHome: wh, home: vh },
          agyVaultRaw: agyText,
        };
      }
    }
    return null;
  }
  if (resolve(login.dir) === resolve(localAgyLoginDir(home))) {
    const localAgy = readLocalAgyToken(home, opts);
    if (!localAgy) return null;
    const cred = agyStoredToOAuthCred(localAgy.raw);
    if (!cred) return null;
    return {
      cred,
      path: localAgy.source === "file" ? localAgyTokenPath(home) : "keychain:gemini:antigravity",
      hasColabScope: true,
      vaultHome: null,
    };
  }
  const direct = join(login.dir, "token.json");
  const candidates = [direct, localColabTokenPath(home), localGeminiOAuthPath(home)];
  const seen = new Set<string>();
  for (const path of candidates) {
    if (seen.has(path)) continue;
    seen.add(path);
    const text = readSafeRegularFile(path);
    if (!text) continue;
    const cred = parseCredJson(text);
    if (!cred) continue;
    return { cred, path, hasColabScope: credHasColabScope(cred), vaultHome: null };
  }
  return null;
}

export function credHasColabScope(cred: GoogleOAuthCredential): boolean {
  const scopes = cred.scopes ?? [];
  return scopes.some((s) => s.includes("colaboratory"));
}

export function credExpiryMs(cred: GoogleOAuthCredential): number | null {
  if (typeof cred.expiry_date === "number" && Number.isFinite(cred.expiry_date)) return cred.expiry_date;
  if (cred.expiry) return toMs(cred.expiry);
  return null;
}

/** Reads local Google identity without making any network call. */
export function identifyGoogle(
  login: Login,
  home: string,
  walkieHome?: string,
  opts: { allowKeychain?: boolean } = {},
): Identity | null {
  const vault = inferredVaultHome("google", login.dir);
  if (login.vault || vault) {
    const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
    const vh = vault?.home ?? login.dir;
    const metaText = readVaultCredential(wh, "google", vh, "meta.json", 16 * 1024);
    if (metaText) {
      try {
        const m = MetaSchema.safeParse(JSON.parse(metaText));
        if (m.success) {
          return {
            provider: "google",
            id: accountId("google", m.data.sub),
            label: m.data.label,
            plan: m.data.plan && PLAN_RE.test(m.data.plan) ? m.data.plan : null,
          };
        }
      } catch { /* fall through */ }
    }
    const tokenText = readVaultCredential(wh, "google", vh, "token.json", MAX_CRED_BYTES);
    if (tokenText) {
      const cred = parseCredJson(tokenText);
      const email = cred?.account && cred.account.includes("@") ? cred.account : null;
      return {
        provider: "google",
        id: accountId("google", "login", vh),
        label: maskEmail(email) ?? "Google account",
        plan: null,
        pending: true,
      };
    }
    const agyText = readVaultCredential(wh, "google", vh, "agy-token.json", MAX_CRED_BYTES);
    if (!agyText) return null;
    const parsed = parseGoogleAgyToken(agyText);
    const email = parsed?.id_token_email && parsed.id_token_email.includes("@") ? parsed.id_token_email : null;
    return {
      provider: "google",
      id: accountId("google", "login", vh),
      label: maskEmail(email) ?? "Google account",
      plan: null,
      pending: true,
    };
  }

  if (resolve(login.dir) === resolve(localAgyLoginDir(home))) {
    const localAgy = readLocalAgyToken(home, opts);
    if (!localAgy) return null;
    const email = localAgy.stored.id_token_email && localAgy.stored.id_token_email.includes("@")
      ? localAgy.stored.id_token_email.trim()
      : null;
    return {
      provider: "google",
      id: accountId("google", "login", login.dir),
      label: maskEmail(email) ?? "Google account",
      plan: null,
      pending: true,
    };
  }

  let email: string | null = null;
  let sub: string | null = null;
  const accountsText = readSafeRegularFile(localGeminiAccountsPath(home), 16 * 1024);
  if (accountsText) {
    try {
      const parsed = JSON.parse(accountsText) as { active?: unknown };
      if (typeof parsed.active === "string" && parsed.active.includes("@")) email = parsed.active.trim();
    } catch { /* ignore */ }
  }
  const oauthText = readSafeRegularFile(localGeminiOAuthPath(home));
  if (oauthText) {
    const cred = parseCredJson(oauthText);
    const claims = decodeJwtPayload(cred?.id_token);
    if (typeof claims?.sub === "string" && claims.sub) sub = claims.sub;
    if (!email && typeof claims?.email === "string" && claims.email.includes("@")) email = claims.email;
  }
  const colabText = readSafeRegularFile(localColabTokenPath(home));
  if (colabText) {
    const cred = parseCredJson(colabText);
    if (!email && cred?.account && cred.account.includes("@")) email = cred.account;
  }
  if (!colabText && !accountsText && !oauthText) return null;

  if (sub && !colabText) {
    return { provider: "google", id: accountId("google", sub), label: maskEmail(email) ?? "Google account", plan: null };
  }
  // When colab-cli/token.json is present, mark provisional until /oauth2/v2/userinfo confirms the exact Google sub id.
  return {
    provider: "google",
    id: sub ? accountId("google", sub) : accountId("google", "login", login.dir),
    label: maskEmail(email) ?? "Google account",
    plan: null,
    ...(colabText ? { pending: true } : {}),
  };
}

function cacheKeyFor(path: string, cred: GoogleOAuthCredential): string {
  const h = createHash("sha256").update(`${path}\0${cred.refresh_token ?? ""}`).digest("hex").slice(0, 24);
  return h;
}

/**
 * Obtains a usable Google OAuth access token. Uses the stored token if still fresh, else the in-memory cache,
 * else refreshes via https://oauth2.googleapis.com/token (persisting only for vaulted credentials owned by Sqwakie).
 */
export async function resolveGoogleAccessToken(
  fetchFn: FetchLike,
  cred: GoogleOAuthCredential,
  opts: {
    path: string;
    now: number;
    vaultHome?: { walkieHome: string; home: string } | null;
    forceRefresh?: boolean;
  },
): Promise<{ accessToken: string; expiresAt: number | null }> {
  const rawToken = cred.token ?? cred.access_token ?? "";
  const rawExp = credExpiryMs(cred);
  if (!opts.forceRefresh && rawToken.length >= 8 && (rawExp === null || rawExp - opts.now > TOKEN_REFRESH_MARGIN_MS)) {
    return { accessToken: rawToken, expiresAt: rawExp };
  }

  const key = cacheKeyFor(opts.path, cred);
  const cached = !opts.forceRefresh ? accessCache.get(key) : undefined;
  if (cached && cached.expiresAt - opts.now > TOKEN_REFRESH_MARGIN_MS) {
    return cached;
  }

  if (cred.refresh_token && cred.client_id && cred.client_secret) {
    const refreshed = await refreshGoogleOAuthToken(fetchFn, cred, opts.now);
    accessCache.set(key, refreshed);
    if (opts.vaultHome) {
      try {
        writeGoogleVaultFiles(opts.vaultHome.walkieHome, opts.vaultHome.home, {
          ...cred,
          token: refreshed.accessToken,
          expiry: new Date(refreshed.expiresAt).toISOString(),
        });
      } catch { /* in-memory token still works for this poll/operation */ }
    }
    return refreshed;
  }

  if (rawToken.length >= 8 && !opts.forceRefresh) {
    return { accessToken: rawToken, expiresAt: rawExp };
  }
  throw new GoogleClientError("unauthorized", 401, "Google OAuth token expired and cannot be refreshed");
}

export function buildAccountCompute(ccu: ColabCcuInfo, assignments: readonly ColabAssignment[]): AccountCompute {
  const activeAccelerators = assignments.map((a) => a.accelerator);
  return {
    ccu_balance: Number(ccu.currentBalance.toFixed(2)),
    burn_per_hour: Number(ccu.consumptionRateHourly.toFixed(2)),
    active_vms: Math.max(ccu.assignmentsCount, assignments.length),
    eligible_gpus: ccu.eligibleGpus,
    eligible_tpus: ccu.eligibleTpus,
    ...(activeAccelerators.length ? { active_accelerators: activeAccelerators } : {}),
  };
}

export interface GooglePollOutcome {
  reading: Reading;
  compute?: AccountCompute;
  identity?: Identity;
  nextInMs: number;
  backoffMs: number;
  error?: string;
}

const POLL_IDLE_MS = 5 * 60_000;
const POLL_ACTIVE_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const RELOGIN_RETRY_MS = 15 * 60_000;

export async function pollGoogleAccount(
  login: Login,
  identity: Identity,
  prev: Reading | null,
  backoffMs: number,
  deps: { fetch: FetchLike; now: number; home: string; walkieHome?: string; allowKeychain?: boolean },
): Promise<GooglePollOutcome> {
  let refusal: string | undefined;
  const loaded = readGoogleCredential(login, deps.home, deps.walkieHome, (r) => { refusal = r; }, { allowKeychain: deps.allowKeychain });
  if (!loaded) {
    return {
      reading: unknownReading(deps.now, "no_token"),
      nextInMs: POLL_IDLE_MS,
      backoffMs: 0,
      ...(refusal ? { error: refusal } : {}),
    };
  }

  let token: { accessToken: string; expiresAt: number | null };
  const tryRenewAgyVault = async (): Promise<{ accessToken: string; expiresAt: number | null } | null> => {
    if (!loaded.agyVaultRaw || !loaded.vaultHome || !loaded.cred.refresh_token) return null;
    const renewed = await renewGoogleAgyToken(loaded.agyVaultRaw);
    if (!renewed.ok || !renewed.refreshed || !renewed.raw) return null;
    try {
      writeGoogleAgyVaultFiles(loaded.vaultHome.walkieHome, loaded.vaultHome.home, renewed.raw);
    } catch { /* in-memory token still works for this poll */ }
    return {
      accessToken: renewed.refreshed.token.access_token,
      expiresAt: renewed.refreshed.token.expiry ? toMs(renewed.refreshed.token.expiry) : null,
    };
  };
  try {
    token = await resolveGoogleAccessToken(deps.fetch, loaded.cred, {
      path: loaded.path,
      now: deps.now,
      vaultHome: loaded.vaultHome,
    });
  } catch (err) {
    const agyRefreshed = await tryRenewAgyVault();
    if (agyRefreshed) {
      token = agyRefreshed;
    } else if (err instanceof GoogleClientError && (err.code === "invalid_grant" || err.code === "unauthorized")) {
      return {
        reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
        nextInMs: RELOGIN_RETRY_MS,
        backoffMs: 0,
        error: err.message,
      };
    } else {
      const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
      return {
        reading: prev ?? unknownReading(deps.now, "http_error"),
        nextInMs: nextBackoff,
        backoffMs: nextBackoff,
        error: err instanceof Error ? err.message : "Google token refresh failed",
      };
    }
  }

  const runWithToken = async (accessToken: string) => {
    const user = await fetchGoogleUserInfo(deps.fetch, accessToken);
    const verifiedIdentity: Identity = {
      provider: "google",
      id: accountId("google", user.id),
      label: maskEmail(user.email) ?? identity.label,
      plan: identity.plan,
    };
    if (!loaded.hasColabScope) {
      return {
        reading: unknownReading(deps.now, "no_usage_api"),
        identity: verifiedIdentity,
        nextInMs: POLL_IDLE_MS,
        backoffMs: 0,
      };
    }
    const [ccu, assignments] = await Promise.all([
      fetchColabCcuInfo(deps.fetch, accessToken),
      listColabAssignments(deps.fetch, accessToken),
    ]);
    const compute = buildAccountCompute(ccu, assignments);
    const reading: Reading = {
      at: deps.now,
      state: "ok",
      reason: null,
      source: "api",
      windows: [],
      until: null,
    };
    return {
      reading,
      compute,
      identity: verifiedIdentity,
      nextInMs: compute.active_vms > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS,
      backoffMs: 0,
    };
  };

  try {
    return await runWithToken(token.accessToken);
  } catch (err) {
    if (err instanceof GoogleClientError && err.code === "unauthorized" && loaded.cred.refresh_token) {
      // Retry once with forced refresh in case access token was revoked/expired early.
      try {
        const fresh = loaded.agyVaultRaw
          ? await tryRenewAgyVault()
          : await resolveGoogleAccessToken(deps.fetch, loaded.cred, {
            path: loaded.path,
            now: deps.now,
            vaultHome: loaded.vaultHome,
            forceRefresh: true,
          });
        if (fresh) return await runWithToken(fresh.accessToken);
      } catch (retryErr) {
        if (retryErr instanceof GoogleClientError && (retryErr.code === "unauthorized" || retryErr.code === "invalid_grant")) {
          return {
            reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
            nextInMs: RELOGIN_RETRY_MS,
            backoffMs: 0,
            error: retryErr.message,
          };
        }
        err = retryErr;
      }
    }
    if (err instanceof GoogleClientError && (err.code === "unauthorized" || err.code === "invalid_grant")) {
      return {
        reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
        nextInMs: RELOGIN_RETRY_MS,
        backoffMs: 0,
        error: err.message,
      };
    }
    if (err instanceof GoogleClientError && err.code === "scope_denied") {
      return {
        reading: unknownReading(deps.now, "no_usage_api"),
        nextInMs: POLL_IDLE_MS,
        backoffMs: 0,
        error: err.message,
      };
    }
    const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
    const reason = err instanceof GoogleClientError && err.status === 429 ? "rate_limited" : "http_error";
    return {
      reading: prev ?? unknownReading(deps.now, reason),
      nextInMs: nextBackoff,
      backoffMs: nextBackoff,
      error: err instanceof Error ? err.message : "Google poll failed",
    };
  }
}

/** Helper to check if a file exists without throwing. */
export function localGoogleLoginDir(home: string): string {
  return existsSync(localColabTokenPath(home)) ? join(home, ".config", "colab-cli") : join(home, ".gemini");
}
