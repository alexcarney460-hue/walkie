// AGENT-ADMIN-1: `walkie accounts add claude` without a pasted token imports this machine's existing Claude login, so
// no browser is needed: a setup-token already in the environment (CLAUDE_CODE_OAUTH_TOKEN), else Claude Code's own
// login (<config dir>/.credentials.json, or the macOS Keychain item for the default config dir) when it is a
// long-lived token. A `claude auth login` session token lives hours, not a year: storing it would leave a vault entry
// that stops working the same day, so it is refused with what to do instead.
import { homedir } from "node:os";
import { join } from "node:path";
import { copyFileSync, lstatSync, readFileSync, chmodSync } from "node:fs";
import { createHash } from "node:crypto";
import { readClaudeToken, systemKeychain, type KeychainReader } from "../adapters/claude.ts";
import { identifyClaude } from "../adapters/claude.ts";
import { identifyCodex, jwtClaims } from "../adapters/codex.ts";
import { abandonPendingCodexHome, pendingCodexHome, finalCodexHome, removeCodexHome, replaceCodexHome, sweepStalePendingHomes } from "./codex-home.ts";
import { clearSessionReading, writeMark } from "../leases.ts";
import { discardFailedVaultHome, inferredVaultHome, readCodexAuthFromHome, readVaultCredential, vaultCodexHomePath } from "./vault-path.ts";
import { SETUP_TOKEN_RE, type Vault, type VaultEntry } from "./vault.ts";
import type { Login } from "../types.ts";

/** A login token counts as long-lived when it has no expiry, or one at least this far away. */
export const LONG_LIVED_MS = 30 * 86_400_000;

export type ClaudeImport = { token: string; source: string } | { why: string };

export async function importClaudeLogin(
  o: { env?: NodeJS.ProcessEnv; home?: string; keychain?: KeychainReader; now?: number } = {},
): Promise<ClaudeImport> {
  const env = o.env ?? process.env;
  const fromEnv = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (fromEnv && SETUP_TOKEN_RE.test(fromEnv)) return { token: fromEnv, source: "CLAUDE_CODE_OAUTH_TOKEN" };
  const custom = env.CLAUDE_CONFIG_DIR?.trim();
  const dir = custom || join(o.home ?? homedir(), ".claude");
  const t = await readClaudeToken({ provider: "claude", dir, isDefault: !custom }, o.keychain ?? systemKeychain);
  if (t === "keychain_unavailable") return { why: "this machine's Claude login is in its Keychain, which didn't answer (locked, or it asked for permission)" };
  if (t === "none") return { why: "no Claude login on this machine (claude auth login / claude setup-token first)" };
  if (!SETUP_TOKEN_RE.test(t.value)) return { why: "this machine's Claude login is not an OAuth token Sqwakie can store" };
  const now = o.now ?? Date.now();
  if (t.expiresAt !== null && t.expiresAt - now < LONG_LIVED_MS) {
    const hours = Math.max(0, Math.round((t.expiresAt - now) / 3_600_000));
    return { why: `this machine's Claude login is a session token that expires in about ${hours} h, not a long-lived one` };
  }
  return { token: t.value, source: custom ? `${dir}/.credentials.json` : "this machine's Claude login" };
}

/** How a Codex digest was built: from the sign-in claim, or from the refresh token when the claim is missing. */
export type CodexScheme = "signin" | "token";
export interface CodexCredential { fingerprint: string; scheme: CodexScheme }

/**
 * A Codex login's credential generation: only a comparison value is shared; nothing from auth.json leaves this machine.
 * WALK-201 rounds 6–7 (lead ruling): the generation is the SIGN-IN, not the token. Codex rotates the access and refresh
 * tokens on a routine refresh, but the id_token's `auth_time` names the sign-in and survives refreshes (shown on three
 * vault logins: a new id_token ten days after sign-in kept its auth_time; `sid` was not shown stable and is not used),
 * so a refresh is never mistaken for a re-login (which would blank the reading, wipe marks and churn fleet generations).
 * Only when the id_token or its `auth_time` is missing does the digest fall back to the refresh token, and the result
 * says which SCHEME built it: a change of scheme alone (claims gained or lost) is not a proven re-login (round 7, item 4).
 * The claim is parsed locally, never verified against a provider, and never stored or logged (only the digest is).
 */
export function codexCredential(dir: string, walkieHome?: string): CodexCredential | null {
  const file = join(dir, "auth.json");
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 64 * 1024 || (st.mode & 0o077) !== 0) return null;
    const vault = inferredVaultHome("codex", dir);
    const text = walkieHome ? readCodexAuthFromHome(walkieHome, dir)
      : vault ? readVaultCredential(vault.walkieHome, "codex", vault.home, "auth.json") : readFileSync(file, "utf8");
    if (text === null) return null;
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== "object") return null;
    const tokens = (raw as { tokens?: unknown }).tokens;
    if (!tokens || typeof tokens !== "object") return null;
    const { account_id, refresh_token, id_token } = tokens as Record<string, unknown>;
    if (typeof account_id !== "string" || !account_id || typeof refresh_token !== "string" || !refresh_token) return null;
    const authTime = codexAuthTime(id_token);
    const digest = (s: string) => createHash("sha256").update(s).digest("hex");
    return authTime !== null
      ? { fingerprint: digest(`signin:v2:${account_id.length}:${account_id}:${authTime}`), scheme: "signin" }
      : { fingerprint: digest(`${account_id.length}:${account_id}:${refresh_token}`), scheme: "token" };
  } catch { return null; }
}

/** The digest alone (every comparison site); `codexCredential` also says which scheme built it. */
export function codexFingerprint(dir: string, walkieHome?: string): string | null {
  return codexCredential(dir, walkieHome)?.fingerprint ?? null;
}

/** The sign-in time an id_token names (`auth_time`), when present and well-formed. */
function codexAuthTime(idToken: unknown): number | null {
  const authTime = jwtClaims(idToken)?.auth_time;
  return typeof authTime === "number" && Number.isFinite(authTime) ? authTime : null;
}

/** The caller has bound this local tracker row to the entry ID; a mismatch keeps the vault copy unavailable. */
export function codexVaultSuperseded(entry: Pick<VaultEntry, "id" | "provider" | "home">, login: Login, walkieHome: string): boolean {
  if (entry.provider !== "codex" || login.provider !== "codex" || login.vault) return false;
  if (!entry.home) return false;
  const local = codexCredential(login.dir, walkieHome);
  const vaulted = codexCredential(entry.home, walkieHome);
  // Two digests built by different schemes cannot be compared (round 7): that proves nothing about the sign-in.
  return !!local && !!vaulted && local.scheme === vaulted.scheme && local.fingerprint !== vaulted.fingerprint;
}

export interface TrackedLogin { id: string; provider: string; label: string; plan: string | null; dir: string; is_default: boolean; token_login?: boolean; vault?: boolean }
export interface RemoteFingerprint { id: string; fingerprint: string }
export interface ImportResult {
  imported: VaultEntry[];
  /** A skipped row names its reason; when a staging copy was left behind, `pending` is its path (round 8). */
  skipped: { id: string; label: string; reason: string; pending?: string }[];
  /** Rows that WERE imported but whose post-commit cleanup (old marks, session readings) failed: the entry is in the vault. */
  warnings: { id: string; label: string; reason: string }[];
  /** Stale staging homes removed by the sweep that follows every import (round 8). */
  swept: string[];
}

/** Staging homes of imports running in this process: never swept while they are in flight. */
const inFlightPending = new Set<string>();

/**
 * After a row's credential is in the vault, what sessions learned about the OLD credential stops applying. This runs
 * inside the row's handler (round 6, Codex): a failure here is reported as a warning on an imported row, never as a
 * skipped row, and never stops the rows after it.
 */
function clearOldCredentialState(o: { walkieHome: string }, row: TrackedLogin, warnings: ImportResult["warnings"]): void {
  try {
    writeMark(o.walkieHome, row.id, null);
    clearSessionReading(o.walkieHome, row.id);
  } catch (err) {
    warnings.push({ id: row.id, label: row.label, reason: `imported, but its old marks could not be cleared (${err instanceof Error ? err.constructor.name : "error"})` });
  }
}

/** Imports tracker-confirmed local logins through the vault's existing add methods. No credential leaves this process. */
export async function importTracked(o: {
  rows: readonly TrackedLogin[]; vault: Vault; walkieHome: string; home: string;
  remote: readonly RemoteFingerprint[]; provider?: "claude" | "codex";
  approve: (label: string, provider: "claude" | "codex", replacing?: boolean) => Promise<boolean>;
  checkCodexCli?: () => void;
  keychain?: KeychainReader;
}): Promise<ImportResult> {
  const imported: VaultEntry[] = [];
  const skipped: ImportResult["skipped"] = [];
  const warnings: ImportResult["warnings"] = [];
  for (const row of o.rows) {
    if (row.provider !== "claude" && row.provider !== "codex") continue;
    if (o.provider && row.provider !== o.provider) continue;
    const existing = o.vault.get(row.id);
    if (row.token_login || row.vault || (row.provider === "codex" && vaultCodexHomePath(o.walkieHome, row.dir)) || (existing && existing.provider !== row.provider)) {
      skipped.push({ id: row.id, label: row.label, reason: "already vaulted or not a file login" }); continue;
    }
    const login: Login = { provider: row.provider, dir: row.dir, isDefault: row.is_default };
    const ident = row.provider === "claude" ? identifyClaude(login, o.home) : identifyCodex(login);
    if (!ident || ident.id !== row.id) { skipped.push({ id: row.id, label: row.label, reason: "login changed" }); continue; }
    if (row.provider === "codex") {
      const fp = codexFingerprint(row.dir, o.walkieHome);
      if (!fp) { skipped.push({ id: row.id, label: row.label, reason: "unreadable refresh token" }); continue; }
      if (existing?.home && codexFingerprint(existing.home, o.walkieHome) === fp) {
        skipped.push({ id: row.id, label: row.label, reason: "same credential" }); continue;
      }
      if (o.remote.some((r) => r.id === row.id && r.fingerprint === fp)) { skipped.push({ id: row.id, label: row.label, reason: "copied session" }); continue; }
      try { o.checkCodexCli?.(); }
      catch { skipped.push({ id: row.id, label: row.label, reason: "Codex CLI unavailable or untrusted" }); continue; }
      if (!(await o.approve(ident.label, "codex", !!existing))) { skipped.push({ id: row.id, label: row.label, reason: "declined" }); continue; }
      let pending: string | null = null;
      let done = false;
      let failure: string | null = null;
      let importedEntry: VaultEntry | undefined;
      try {
        pending = pendingCodexHome(o.walkieHome, row.dir);
        inFlightPending.add(pending);
        copyFileSync(join(row.dir, "auth.json"), join(pending, "auth.json"));
        chmodSync(join(pending, "auth.json"), 0o600);
        if (codexFingerprint(pending, o.walkieHome) !== fp || identifyCodex({ provider: "codex", dir: pending, isDefault: false, vault: true })?.id !== row.id || codexFingerprint(row.dir, o.walkieHome) !== fp) {
          throw new Error("Codex login changed during import");
        }
        if (existing) {
          importedEntry = replaceCodexHome(pending, o.walkieHome, row.id, (final) => o.vault.replaceCodex({
            id: ident.id, expectedGen: existing.gen, label: ident.label, plan: ident.plan, home: final,
          }));
        } else {
          const final = finalCodexHome(pending, o.walkieHome, row.id);
          try { importedEntry = o.vault.addCodex({ id: ident.id, label: ident.label, plan: ident.plan, home: final }); }
          catch (err) { removeCodexHome(final, o.walkieHome); throw err; }
        }
        done = true;
      } catch {
        failure = existing ? "replacement failed" : "import failed";
      }
      // Staging cleanup is contained in the row (rounds 7–8). A committed row has already moved its staging copy, so
      // only a FAILED row can have one to remove; when both the removal and its discard fallback fail, the row is
      // skipped with its reason AND the copy's path (the sweep below retires it once stale), and the next row runs.
      let cleanup: string | null = null;
      if (!done && pending) {
        try {
          try { removeCodexHome(pending, o.walkieHome); } catch { discardFailedVaultHome(o.walkieHome, "codex", pending); }
        } catch (err) { cleanup = `staging copy left at ${pending} (${err instanceof Error ? err.constructor.name : "error"})`; }
      }
      if (pending) { abandonPendingCodexHome(pending, o.walkieHome); inFlightPending.delete(pending); }
      if (failure) { skipped.push({ id: row.id, label: row.label, reason: cleanup ? `${failure}; ${cleanup}` : failure, ...(cleanup && pending ? { pending } : {}) }); continue; }
      if (!importedEntry) continue;
      imported.push(importedEntry);
      clearOldCredentialState(o, row, warnings);
      continue;
    }
    const env = row.is_default ? { CLAUDE_CONFIG_DIR: "" } : { CLAUDE_CONFIG_DIR: row.dir };
    const source = await importClaudeLogin({ env, home: o.home, keychain: o.keychain });
    if ("why" in source) { skipped.push({ id: row.id, label: row.label, reason: source.why }); continue; }
    if (existing && await o.vault.claudeToken(row.id) === source.token) {
      skipped.push({ id: row.id, label: row.label, reason: "same credential" }); continue;
    }
    if (!(await o.approve(ident.label, "claude", !!existing))) { skipped.push({ id: row.id, label: row.label, reason: "declined" }); continue; }
    if (identifyClaude(login, o.home)?.id !== row.id) { skipped.push({ id: row.id, label: row.label, reason: "login changed" }); continue; }
    const current = await importClaudeLogin({ env, home: o.home, keychain: o.keychain });
    if ("why" in current || current.token !== source.token) { skipped.push({ id: row.id, label: row.label, reason: "login changed" }); continue; }
    let importedEntry: VaultEntry;
    try {
      importedEntry = existing
        ? await o.vault.replaceClaude({ id: ident.id, expectedGen: existing.gen, label: ident.label, plan: ident.plan, token: source.token })
        : await o.vault.addClaude({ id: ident.id, label: ident.label, plan: ident.plan, token: source.token, linked: true });
    } catch {
      skipped.push({ id: row.id, label: row.label, reason: existing ? "replacement failed" : "import failed" });
      continue;
    }
    imported.push(importedEntry);
    clearOldCredentialState(o, row, warnings);
  }
  return { imported, skipped, warnings, swept: sweepPendingHomes(o.vault, o.walkieHome) };
}

/** Retires stale staging homes (round 8): never one a vault entry references or an import in this process is using. */
export function sweepPendingHomes(vault: Pick<Vault, "list">, walkieHome: string, now = Date.now(), onError?: (home: string, err: unknown) => void): string[] {
  let referenced: string[] = [];
  try { referenced = vault.list().flatMap((e) => (e.home ? [e.home] : [])); } catch { /* an unreadable vault references nothing we can know: sweep nothing */ return []; }
  return sweepStalePendingHomes(walkieHome, referenced, inFlightPending, now, onError);
}
