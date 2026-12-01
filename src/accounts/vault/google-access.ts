// Access-only lease copies, local credential reading, and owner-side renewal for Google Antigravity (`agy`) logins.
// Exact security mirror of codex-access.ts:
//   - The vault holder machine keeps the OAuth2 refresh_token in ~/.walkie/vault/google/<id>/agy-token.json (0600)
//     and is the login's SOLE refresher.
//   - Borrowing machines receive ONLY an access-only antigravity-oauth-token JSON (`refresh_token: ""`,
//     `id_token_email: ""`) sealed to their ephemeral X25519 key for one session.
//   - Never prints, logs, or transmits any refresh token or email address.
import { closeSync, constants, existsSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { z } from "zod";
import { toMs } from "../windows.ts";

/** Minimum remaining access-token lifetime required to hand out a Google Antigravity lease. */
export const GOOGLE_LEASE_MIN_LEFT_MS = 10 * 60_000;
/** Proactive background renewal threshold on the vault holder (Google OAuth2 access tokens live ~60 min). */
export const GOOGLE_RENEW_AHEAD_MS = 20 * 60_000;
/** Minimum gap between background renewal retries for the same Google account. */
export const GOOGLE_RENEW_RETRY_MS = 5 * 60_000;

const MAX_AGY_TOKEN_BYTES = 32 * 1024;
const GO_KEYRING_B64_PREFIX = "go-keyring-base64:";

export const GoogleAgyStoredTokenSchema = z.object({
  token: z.object({
    access_token: z.string().min(8).max(8192),
    token_type: z.string().max(64).optional(),
    refresh_token: z.string().max(4096).optional(),
    expiry: z.string().max(128).optional(),
    expires_in: z.number().optional(),
  }).passthrough(),
  auth_method: z.string().max(64).optional(),
  id_token_email: z.string().max(320).optional(),
}).passthrough();

export type GoogleAgyStoredToken = z.infer<typeof GoogleAgyStoredTokenSchema>;

export interface GoogleAgyAccess {
  /** The antigravity-oauth-token JSON text to write for the borrower (empty refresh_token, empty email). */
  json: string;
  /** When the access token runs out (ms), when readable. */
  expiresAt: number | null;
}

/** Parses a raw `antigravity-oauth-token` JSON string. */
export function parseGoogleAgyToken(text: string): GoogleAgyStoredToken | null {
  if (!text || text.length > MAX_AGY_TOKEN_BYTES) return null;
  try {
    const parsed = GoogleAgyStoredTokenSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** When an Antigravity OAuth access token runs out (ms), or null when unreadable. */
export function googleAgyExpiry(text: string): number | null {
  const parsed = parseGoogleAgyToken(text);
  if (!parsed?.token.expiry) return null;
  return toMs(parsed.token.expiry);
}

/**
 * Produces an access-only `antigravity-oauth-token` copy for leasing to another machine or running an isolated
 * local session: strips `refresh_token` (`""`) and `id_token_email` (`""`) so neither refresh credentials nor
 * personal email addresses ever cross the wire or sit in a lease directory.
 * Returns null when the access token is missing, its expiry is unreadable, or it runs out within `minLeftMs`.
 */
export function googleAgyLeaseCopy(
  text: string,
  now = Date.now(),
  minLeftMs = GOOGLE_LEASE_MIN_LEFT_MS,
): GoogleAgyAccess | null {
  const parsed = parseGoogleAgyToken(text);
  if (!parsed) return null;
  const expiresAt = parsed.token.expiry ? toMs(parsed.token.expiry) : null;
  if (expiresAt === null || expiresAt < now + minLeftMs) return null;
  const remainingSec = Math.max(1, Math.floor((expiresAt - now) / 1000));
  const payload = {
    token: {
      access_token: parsed.token.access_token,
      token_type: parsed.token.token_type || "Bearer",
      refresh_token: "",
      expiry: parsed.token.expiry,
      expires_in: remainingSec,
    },
    auth_method: parsed.auth_method || "consumer",
    id_token_email: "",
  };
  return { json: JSON.stringify(payload), expiresAt };
}

/** Checks on the borrower side that a leased Antigravity token JSON is strictly access-only (no refresh token, no email). */
export function isGoogleAgyAccessOnly(json: string): boolean {
  if (!json || json.length > 16_384) return false;
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const tok = raw.token as Record<string, unknown> | undefined;
    if (!tok || typeof tok !== "object" || Array.isArray(tok)) return false;
    if (typeof tok.access_token !== "string" || tok.access_token.length < 8 || tok.access_token.length > 8192) return false;
    if (tok.refresh_token !== "") return false;
    if (raw.id_token_email !== undefined && raw.id_token_email !== "") return false;
    return true;
  } catch {
    return false;
  }
}

/** Decodes macOS Keychain value written by zalando/go-keyring (`go-keyring-base64:<b64>` or raw JSON). */
export function decodeGoKeyringSecret(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(GO_KEYRING_B64_PREFIX)) {
    try {
      return Buffer.from(trimmed.slice(GO_KEYRING_B64_PREFIX.length), "base64").toString("utf8");
    } catch {
      return null;
    }
  }
  return trimmed;
}

export const localAgyTokenPath = (home: string): string =>
  join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");

function readOwnedFile(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > MAX_AGY_TOKEN_BYTES) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export type AgyKeychainReader = () => string | null;

/** Reads the `agy` OAuth payload from macOS login Keychain (`service="gemini"`, `account="antigravity"`). */
export function defaultAgyKeychainReader(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const r = Bun.spawnSync(
      ["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
      { stdout: "pipe", stderr: "pipe", timeout: 3_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } },
    );
    if (r.exitCode !== 0) return null;
    return decodeGoKeyringSecret(r.stdout.toString("utf8"));
  } catch {
    return null;
  }
}

/**
 * Reads the machine's active local Antigravity (`agy`) login: checks `~/.gemini/antigravity-cli/antigravity-oauth-token`
 * first (Linux / file-storage mode), then macOS Keychain (`gemini`/`antigravity`) when `home` is the real user home.
 * Returns null if no signed-in `agy` credential exists. Never logs or leaks the token.
 */
export function readLocalAgyToken(
  home: string,
  opts: { keychain?: AgyKeychainReader; allowKeychain?: boolean } = {},
): { stored: GoogleAgyStoredToken; raw: string; source: "file" | "keychain" } | null {
  const fileText = readOwnedFile(localAgyTokenPath(home));
  if (fileText) {
    const stored = parseGoogleAgyToken(fileText);
    if (stored) return { stored, raw: fileText, source: "file" };
  }
  const useKeychain = (opts.allowKeychain ?? true) && (opts.keychain !== undefined || home === homedir());
  if (useKeychain) {
    const kcText = (opts.keychain ?? defaultAgyKeychainReader)();
    if (kcText) {
      const stored = parseGoogleAgyToken(kcText);
      if (stored) return { stored, raw: kcText, source: "keychain" };
    }
  }
  return null;
}

/** Locates the native `agy` binary on PATH (and `~/.local/bin/agy`). */
export function findAgyBinary(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  const candidates: string[] = [];
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir) candidates.push(join(dir, "agy"));
  }
  candidates.push(join(home, ".local", "bin", "agy"));
  const seen = new Set<string>();
  for (const p of candidates) {
    if (seen.has(p)) continue;
    seen.add(p);
    try {
      const st = statSync(p);
      if (!st.isFile()) continue;
      if ((st.mode & 0o111) !== 0) return p;
    } catch { /* next */ }
  }
  return null;
}

export interface RenewAgyResult {
  ok: boolean;
  refreshed?: GoogleAgyStoredToken;
  raw?: string;
  error?: string;
}

/**
 * Renews a vaulted Antigravity (`agy`) OAuth token using the user's own `agy` binary in a 0700 isolated HOME
 * with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. Sqwakie never embeds any Google OAuth client secret: `agy models`
 * refreshes the access token using its own OAuth client and writes the updated JSON back to the isolated file.
 * Never throws; never logs any token.
 */
export async function renewGoogleAgyToken(
  currentRaw: string,
  opts: { agyBin?: string | null; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<RenewAgyResult> {
  const parsed = parseGoogleAgyToken(currentRaw);
  if (!parsed) return { ok: false, error: "stored Antigravity token is invalid" };
  if (!parsed.token.refresh_token) return { ok: false, error: "stored Antigravity token has no refresh_token" };
  const bin = opts.agyBin === undefined ? findAgyBinary(opts.env) : opts.agyBin;
  if (!bin) return { ok: false, error: "agy binary not found on PATH" };

  const stage = mkdtempSync(join(tmpdir(), "walkie-agy-renew-"));
  try {
    const appDir = join(stage, ".gemini", "antigravity-cli");
    mkdirSync(appDir, { recursive: true, mode: 0o700 });
    const tokenFile = join(appDir, "antigravity-oauth-token");
    // Force agy to treat the access token as expired so `agy models` performs a refresh immediately.
    const forceExpired: GoogleAgyStoredToken = {
      ...parsed,
      token: {
        ...parsed.token,
        expiry: "2020-01-01T00:00:00Z",
        expires_in: 0,
      },
    };
    writeFileSync(tokenFile, JSON.stringify(forceExpired), { mode: 0o600 });

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.env ?? process.env)) {
      if (v === undefined) continue;
      if (k === "GEMINI_API_KEY" || k === "GOOGLE_API_KEY" || k === "AGY_ADC_AUTH" || k === "GOOGLE_GEMINI_BASE_URL") continue;
      cleanEnv[k] = v;
    }
    cleanEnv.HOME = stage;
    cleanEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    cleanEnv.WALKIE_NO_SWITCH = "1";

    const timeoutMs = opts.timeoutMs ?? 25_000;
    const proc = Bun.spawn([bin, "models"], {
      env: cleanEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGKILL"); } catch { /* gone */ }
    }, timeoutMs);
    const exitCode = await proc.exited;
    clearTimeout(timer);

    if (timedOut) return { ok: false, error: "agy token refresh timed out" };
    if (!existsSync(tokenFile)) return { ok: false, error: "agy did not keep token file after refresh" };
    const updatedRaw = readFileSync(tokenFile, "utf8");
    const updated = parseGoogleAgyToken(updatedRaw);
    if (!updated) return { ok: false, error: "agy wrote unreadable token after refresh" };
    const nextExp = updated.token.expiry ? toMs(updated.token.expiry) : null;
    if (exitCode !== 0 || nextExp === null || nextExp <= Date.now() + 60_000) {
      return { ok: false, error: `agy models failed to refresh token (exit ${exitCode})` };
    }
    // Preserve refresh_token & email if agy omitted them on save.
    const merged: GoogleAgyStoredToken = {
      ...parsed,
      ...updated,
      token: {
        ...parsed.token,
        ...updated.token,
        refresh_token: updated.token.refresh_token || parsed.token.refresh_token,
      },
      id_token_email: updated.id_token_email || parsed.id_token_email,
    };
    const mergedRaw = JSON.stringify(merged, null, 2) + "\n";
    return { ok: true, refreshed: merged, raw: mergedRaw };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "agy renewal error" };
  } finally {
    try { rmSync(stage, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
