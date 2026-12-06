// Accounts on this machine (WALKIE-ACCOUNTS-1 phase 1, watch-only).
//   record: after each discovery pass, the account each running Claude Code / Codex / Kimi / Grok session uses is
//           identified from the CLI's own files and remembered in ~/.walkie/accounts.json (0600; ids, masked labels,
//           plan, the local login directory and the last reading — never a token) for 7 days after it was last seen.
//   poll:   each remembered account whose login is on this machine is polled (poll.ts): every 5 min, every 60 s
//           while a window is ≥ 80 % used, backing off on 429 / 5xx. Only while it is still the account AT that login
//           (ACCOUNTS-FIX-1, Codex 5): the login is re-identified before each poll and after it, so after a login change
//           the old account is left alone (its last reading goes stale) and a result that raced the change is dropped.
//           Kimi is verified by /me on every poll. A session on an environment token is recorded as "Token login"
//           (account unknown) and never polled; an explicit CLAUDE_CONFIG_DIR is never the default login.
//   share:  snapshot() is what the peer `vv` answer carries (`accounts`) and what the local views show.
// Tokens are read only inside poll.ts, for one request, and are never stored, logged or moved.
import { existsSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  AccountsSnapshot, MAX_ACCOUNT_AGENTS, MAX_ACCOUNTS_PER_NODE, type AccountCompute, type AccountSummary, type CloudUsage,
} from "../protocol/accounts.ts";
import { scrubMessage } from "../integrations/scrub.ts";
import type { Logger } from "../daemon/logger.ts";
import { blockClaudeKeychain, claudeFingerprint, claudeFingerprintFrom, guardedClaudeKeychain, identifyClaude, KEYCHAIN_SERVICE, readClaudeToken, systemKeychain, type KeychainReader } from "./adapters/claude.ts";
import { codexAuthSnapshot, identifyCodex } from "./adapters/codex.ts";
import { hasLocalAgyLogin, hasLocalGoogleLogin, identifyGoogle, localAgyLoginDir, localColabTokenPath, localGeminiAccountsPath, localGoogleLoginDir } from "./adapters/google.ts";
import { hasLocalKaggleLogin, identifyKaggle, localKaggleDir } from "./adapters/kaggle.ts";
import { discoverLocalModalDirs, identifyModal, type ModalRunner } from "./adapters/modal.ts";
import { ResetAttempts, type Attempt } from "./attempts.ts";
import {
  keepAside, leftoverCorrupt, LEDGER_FILE, markCorruptChecked, MAX_RECORDS, readAccountsFile, readLedgerFile, writeAccountsFile, writeLedgerFile,
  type HoldRow, type KimiAliases, type RecordRow, type Recovery,
} from "./store.ts";
import { identifyGrok } from "./adapters/grok.ts";
import { kimiCredentialsPath, provisionalKimiIdentity } from "./adapters/kimi.ts";
import type { FetchLike } from "./http.ts";
import { accountId } from "./mask.ts";
import { KEYCHAIN_BLOCK_MS, nextResetPollAt, pollAccount, POLL_MS, sharesCodexSessions, type PollResult } from "./poll.ts";
import { launchCodexAppServer, redeemCodexReset, renewCodexLogin, type AppServerLauncher, type ResetResult } from "./resets.ts";
import { freshRoomOf } from "./select.ts";
import { sweepLeaseHomes } from "./vault/codex-lease-home.ts";
import { sweepSharedCodexSessions } from "./vault/codex-home.ts";
import { GOOGLE_LEASE_MIN_LEFT_MS, GOOGLE_RENEW_AHEAD_MS, GOOGLE_RENEW_RETRY_MS, renewGoogleAgyToken, type GoogleAgyAccess } from "./vault/google-access.ts";
import { writeGoogleAgyVaultFiles } from "./vault/google-home.ts";
import { sweepGoogleLeaseHomes } from "./vault/google-lease-home.ts";
import { readVaultCredential } from "./vault/vault-path.ts";
import type { ResetAttemptView } from "../protocol/accounts.ts";
import { unknownReading, type Identity, type Login, type Reading } from "./types.ts";
import { activeLeases, clearSessionReading, markApplies, markExcludes, markLifted, readMarks, readSessionReadings, refusalMark, writeMark, writeSessionReading, type Lease } from "./leases.ts";
import { clockFromMark, clockFromReading, markGuessed, mergeClock, validClock } from "./clock.ts";
import type { VaultEntry } from "./vault/vault.ts";
import { CODEX_LEASE_MIN_LEFT_MS, type CodexAccess } from "./vault/codex-access.ts";
import { codexCredential, codexFingerprint, codexVaultSuperseded, importTracked, sweepPendingHomes, type CodexScheme, type RemoteFingerprint } from "./vault/import.ts";
import { Vault } from "./vault/vault.ts";
import { readFileSync } from "node:fs";
import { realCli } from "../switch/shims.ts";
import { sameObjects, trustedRecipient } from "../switch/trusted.ts";
import { writeDurable } from "./store.ts";
import { readRenewalFailures, writeRenewalFailures } from "./renewal-failures.ts";
import { type AccountLease, type AccountVault, type AccountUsage as UsageT, type ResetClock, type TeamPolicyAd } from "../protocol/accounts.ts";

export const RECORD_TTL_MS = 7 * 86_400_000;
/** Ephemeral environment-token sessions expire quickly once no live process holds them. */
export const TOKEN_LOGIN_TTL_MS = 5 * 60_000;
/** Maximum exponential backoff when an account repeatedly returns HTTP 401 (`relogin`). */
const MAX_RELOGIN_BACKOFF_MS = 6 * 60 * 60_000;
/** COMPANY POOL: a lent Codex login is renewed when its access token has less than this left, */
export const RENEW_AHEAD_MS = 48 * 3_600_000;
/** … at most once per this per login, */
export const RENEW_RETRY_MS = 60 * 60_000;
/** … and leased homes of ended sessions are swept this often. */
export const SWEEP_MS = 10 * 60_000;
export const TICK_MS = 15_000;
/** An IDLE Keychain-only Claude login's credential is re-read at most this often (round 6; a held one at every tick). */
export const KEYCHAIN_CHECK_MS = 60_000;

/** What discovery tells the service about one running session. */
export interface SessionRef {
  agent: string;
  runtime: "claude-code" | "codex" | "kimi" | "grok" | "gemini";
  /** CLAUDE_CONFIG_DIR, CODEX_HOME or KIMI_CODE_HOME from the session's environment, when set. */
  login_dir?: string;
  /** The session runs on an environment token (detected by variable name only): its account is unknown. */
  token_login?: boolean;
  /** ACCOUNTS-2: WALKIE_ACCOUNT of a session a Sqwakie wrapper launched on a vault account (an account id, not a secret). */
  account?: string;
}

/** ACCOUNTS-2: this machine's vault as the daemon sees it (no secrets except through claudeToken, for one poll). */
export interface VaultSource {
  list(): VaultEntry[];
  claudeToken(id: string): Promise<string>;
  /** COMPANY POOL: a Codex login's lease copy (never its refresh token or email); null when it must not be lent. */
  codexAccess?(id: string, now: number): CodexAccess | null;
  /** COMPANY POOL: when a vault Codex login's access token runs out (null: unreadable), for renewal. */
  codexExpiry?(id: string): number | null;
  /** COMPANY POOL: a Google Antigravity (`agy`) login's access-only lease copy (never refresh token or email). */
  googleAgyAccess?(id: string, now: number): GoogleAgyAccess | null;
  /** When a vaulted Google Antigravity access token runs out (null: unreadable), for renewal. */
  googleAgyExpiry?(id: string): number | null;
  /** Whether a vaulted Google entry holds an Antigravity (`agy`) login eligible for access-only leasing. */
  hasGoogleAgy?(id: string): boolean;
}

export interface AccountsOptions {
  /** The user's home, where the provider CLIs keep their logins (tests use a temp dir). */
  home?: string;
  fetch?: FetchLike;
  keychain?: KeychainReader;
  clock?: () => number;
  tickMs?: number;
  /** false: record accounts but never poll (tests of recording alone). */
  poll?: boolean;
  /** Starts the Codex CLI's app-server for a reset (tests pass a fake; RESET-1). */
  codexAppServer?: AppServerLauncher;
  /** ACCOUNTS-2: the vault (switchable accounts); none = watch-only as in phase 1. */
  vault?: VaultSource | null;
  /** COMPANY POOL: the team accounts policy this machine's person set (config.json), read at each tick. */
  teamPolicy?: () => TeamPolicyAd | null;
  /** COMPANY POOL: whether the team's pool is on as this machine knows it (fail closed: false when unknown). */
  poolOn?: () => boolean;
  /** Other machines' current fingerprints. */
  remoteFingerprints?: () => readonly RemoteFingerprint[];
  importNotice?: (text: string) => void;
  /** Injectable Modal CLI runner (for tests; defaults to local `modal` binary). */
  modalRunner?: ModalRunner;
}

/** Why a reset or refresh request was refused before anything happened (the route maps it to an HTTP status). */
export class AccountActionError extends Error {
  constructor(readonly code: "not_found" | "not_supported" | "not_signed_in" | "login_changed" | "unknown_attempt" | "request_reused" | "ledger_unreadable" | "ledger_unwritable", readonly detail?: string) { super(code); }
}

/** A person's "refresh" brings an account's next poll forward at most this often. */
export const REFRESH_MIN_MS = 30_000;
/**
 * An unconfirmed attempt may be retried only after a usage reading that STARTED at least this long after the try
 * (RESET-5): Codex's own count needs a moment to reflect a use that went through.
 */
export const REREAD_DELAY_MS = 30_000;

interface Rec {
  identity: Identity;
  login: Login;
  /** Stable across Codex access-token refreshes; changes on re-login. */
  fingerprint?: string;
  /** Round 7: which scheme built a Codex digest (sign-in claim or refresh token); a scheme change alone is not a re-login. */
  scheme?: CodexScheme;
  /** When the current fingerprint was last READ in this process (never set by loading a saved digest, round 8). */
  fingerprintAt?: number;
  /** Round 8: a vault Claude account that is also this machine's own login: that login (seen by discovery), for metering. */
  directLogin?: Login;
  /** The own login's retry state is separate from the vault credential's meter and marks. */
  directPoll?: { fingerprint?: string; nextAt: number; backoffMs: number };
  /** Discovery/sync found that a direct Codex login supersedes this ID's vault home. */
  vaultSuperseded?: boolean;
  agents: readonly string[];
  lastSeen: number;
  reading: Reading | null;
  /** Once shared, passive Codex files cannot be attributed to this login even after the link is removed. */
  passiveBlocked?: boolean;
  nextAt: number;
  backoffMs: number;
  /** Polls in a row skipped for an expiring token (poll.ts tokenGate). */
  skips: number;
  /** Its login now belongs to another account (logged once, when that is first seen). */
  unbound?: boolean;
  /** A provider's Retry-After, a backoff or a Keychain hold: no poll before this, even on a person's refresh. */
  notBefore?: number;
  /** A re-read due after an unconfirmed reset try (RESET-5): kept through other polls until one starts at or after it. */
  rereadAt?: number;
  /**
   * RESET-CLOCK-1: the last reset time reported per window (clock.ts). Kept when a reading goes stale or a poll fails
   * (a reading without windows never erases it), saved in accounts.json, shared on the snapshot.
   */
  resetClock: readonly ResetClock[];
  /** Bundled account compute summary (Google Colab CCUs & active VMs). */
  compute?: AccountCompute;
  /** Cloud GPU/compute usage summary (Kaggle weekly GPU/TPU hours, Modal billing & active jobs). */
  cloudUsage?: CloudUsage;
}


const AGENT_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
/** Never polled (token logins). */
const NEVER = Number.MAX_SAFE_INTEGER;
/** Round 11: a direct Claude result whose login changed under it; the tick ends with no vault request and no write. */
const DIRECT_STALE = "stale" as const;
/** A direct poll result plus whether its credential was read from the login's file (round 12: the final check's fence). */
type DirectResult = PollResult & { fileBacked: boolean };

/**
 * The login a session uses. Any set CLAUDE_CONFIG_DIR / CODEX_HOME is NOT the default login, even when it names the
 * default directory (Opus MED 2): Claude then reads <dir>/.claude.json and its own Keychain item, not ~/.claude.json.
 */
export function loginFor(s: { runtime: SessionRef["runtime"] | "google" | "kaggle" | "modal"; login_dir?: string }, home: string, allowAgyKeychain?: boolean): Login {
  const def = (name: string) => join(home, name);
  const pick = (name: string): Login => {
    const dir = s.login_dir ? resolve(s.login_dir) : def(name);
    return { provider: s.runtime === "claude-code" ? "claude" : "codex", dir, isDefault: !s.login_dir };
  };
  if (s.runtime === "claude-code") return pick(".claude");
  if (s.runtime === "codex") return pick(".codex");
  if (s.runtime === "kimi") return { provider: "kimi", dir: s.login_dir ? resolve(s.login_dir) : def(".kimi-code"), isDefault: !s.login_dir };
  if (s.runtime === "gemini") {
    const dir = s.login_dir ? resolve(s.login_dir) : (hasLocalAgyLogin(home, { allowKeychain: allowAgyKeychain }) ? localAgyLoginDir(home) : localGoogleLoginDir(home));
    return { provider: "google", dir, isDefault: !s.login_dir };
  }
  if (s.runtime === "google") return { provider: "google", dir: s.login_dir ? resolve(s.login_dir) : localGoogleLoginDir(home), isDefault: !s.login_dir };
  if (s.runtime === "kaggle") return { provider: "kaggle", dir: s.login_dir ? resolve(s.login_dir) : localKaggleDir(home), isDefault: !s.login_dir };
  if (s.runtime === "modal") return { provider: "modal", dir: s.login_dir ? resolve(s.login_dir) : (discoverLocalModalDirs(home)[0] ?? join(home, ".modal.toml")), isDefault: !s.login_dir };
  return { provider: "grok", dir: def(".grok"), isDefault: true };
}

export class AccountsService {
  private readonly records = new Map<string, Rec>();
  private kimiAliases: KimiAliases = {};
  /**
   * The reset ledger could not be read (the file kept aside, by name). Persisted: resets stay refused, across restarts,
   * until a person says they checked usage (resolveReset), since an unconfirmed attempt may be in what was lost.
   */
  private ledgerProblem: Recovery | null = null;
  /** Polling holds read from the ledger for accounts not recorded (again) yet: applied when discovery records them. */
  private pendingHolds = new Map<string, HoldRow>();
  private readonly walkieHome: string;
  private readonly ledgerFile: string;
  private readonly home: string;
  private readonly fetchFn: FetchLike;
  private readonly keychain: KeychainReader;
  private readonly keychainSource: KeychainReader;
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly polling: boolean;
  private readonly file: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private tickFinished: Promise<void> | null = null;
  private stopped = false;
  private sharedSessionsSwept = false;
  private keychainBlockedUntil = 0;
  private identityCache = new Map<string, { mtime: number; identity: Identity | null }>();
  private readonly launcher: AppServerLauncher;
  /** Reset attempts, minted and bound by this daemon (attempts.ts). */
  private readonly attempts = new ResetAttempts(() => this.clock());
  /** Attempts whose use is running now, by id: the same id gets the same promise, never a second use. */
  private readonly inflight = new Map<string, Promise<ResetResult>>();
  private readonly refreshedAt = new Map<string, number>();
  private readonly keychainFingerprintAt = new Map<string, number>();
  private readonly vault: VaultSource | null;
  /** Vault entries as of the last sync (by id). */
  private vaultEntries = new Map<string, VaultEntry>();
  /** Last readings of vault accounts from accounts.json (used when the vault record is first re-created). */
  private readonly savedVaultReadings = new Map<string, Reading>();
  private readonly savedVaultGenerations = new Map<string, string>();
  /** RESET-CLOCK-1: the remembered reset times of vault accounts from accounts.json (like savedVaultReadings). */
  private readonly savedVaultClocks = new Map<string, readonly ResetClock[]>();
  /** Saved bundled compute summaries of vault accounts from accounts.json. */
  private readonly savedVaultCompute = new Map<string, AccountCompute>();
  /** Saved cloud GPU/compute usage summaries of vault accounts from accounts.json. */
  private readonly savedVaultCloudUsage = new Map<string, CloudUsage>();
  private readonly modalRunner?: ModalRunner;
  private lastLeases = "";
  private readonly teamPolicy: () => TeamPolicyAd | null;
  private readonly poolOn: () => boolean;
  private lastTeamPolicy = "";
  /** COMPANY POOL: vault Codex logins' last renewal try (the home renews what it lends), and the one running. */
  private readonly renewTried = new Map<string, number>();
  private renewalFailures = new Map<string, string>();
  private renewing: Promise<void> | null = null;
  /** Single-flight on-demand + background renewal promises for vaulted Google Antigravity (`agy`) accounts. */
  private readonly googleRenewTried = new Map<string, number>();
  private readonly googleRenewInflight = new Map<string, Promise<boolean>>();
  private lastSweep = 0;
  private readonly remoteFingerprints: () => readonly RemoteFingerprint[];
  private readonly importNoted = new Set<string>();
  /** Staging copies already announced to the person (round 8), by path. */
  private readonly pendingNoted = new Set<string>();
  private readonly importNotice: (text: string) => void;

  constructor(walkieHome: string, private readonly log: Logger, private readonly onChange: (s: AccountsSnapshot) => void, opts: AccountsOptions = {}) {
    this.home = opts.home ?? homedir();
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.keychainSource = opts.keychain ?? systemKeychain;
    this.keychain = guardedClaudeKeychain(this.keychainSource, KEYCHAIN_BLOCK_MS);
    this.clock = opts.clock ?? Date.now;
    this.tickMs = opts.tickMs ?? TICK_MS;
    this.polling = opts.poll !== false;
    this.launcher = opts.codexAppServer ?? launchCodexAppServer;
    this.vault = opts.vault ?? null;
    this.teamPolicy = opts.teamPolicy ?? (() => null);
    this.poolOn = opts.poolOn ?? (() => false);
    this.remoteFingerprints = opts.remoteFingerprints ?? (() => []);
    this.importNotice = opts.importNotice ?? (() => undefined);
    this.modalRunner = opts.modalRunner;
    this.file = join(walkieHome, "accounts.json");
    this.walkieHome = walkieHome;
    this.renewalFailures = readRenewalFailures(walkieHome);
    this.ledgerFile = join(walkieHome, LEDGER_FILE);
    try {
      const ids = JSON.parse(readFileSync(join(walkieHome, "accounts-import-noted.json"), "utf8")) as unknown;
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string" && /^[0-9a-f]{24}$/.test(id)) this.importNoted.add(id);
    } catch { /* first run */ }
    this.load();
    if (this.keychainBlockedUntil > Date.now()) blockClaudeKeychain(this.keychainSource, this.keychainBlockedUntil);
  }

  start(): void {
    this.stopped = false;
    this.sweepSharedSessions();
    this.sweepPendingHomes();
    this.publish();
    if (!this.polling) return;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    (this.timer as { unref?: () => void }).unref?.();
    void this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Round 8: stale `pending-*` staging homes a failed import could not remove are retired (never a referenced one). */
  private sweepPendingHomes(): void {
    if (!this.vault) return;
    try {
      const swept = sweepPendingHomes(this.vault, this.walkieHome, this.clock(), (home, err) => {
        this.log.warn("codex_pending_home_sweep_failed", { home, error: scrubMessage(err instanceof Error ? err.message : String(err), [], 160) });
      });
      if (swept.length) this.log.info("codex_pending_homes_swept", { count: swept.length });
    } catch (err) { this.log.warn("codex_pending_home_sweep_failed", { error: scrubMessage((err as Error).message, [], 160) }); }
  }

  private sweepSharedSessions(): void {
    if (this.sharedSessionsSwept) return;
    let failed = false;
    sweepSharedCodexSessions(this.walkieHome, (home, err) => {
      failed = true;
      this.log.warn("codex_shared_sessions_sweep_failed", {
        home, error: err instanceof Error ? err.message : String(err),
      });
    });
    this.sharedSessionsSwept = !failed;
  }

  // ---- recording -----------------------------------------------------------------

  private get allowAgyKeychain(): boolean {
    return this.polling && this.keychainSource === systemKeychain;
  }

  private identify(login: Login, now: number): Identity | null {
    if (login.vault && login.provider === "claude") {
      const e = this.vaultEntries.get(login.dir.slice("vault:".length));
      return e ? { provider: "claude", id: e.id, label: e.label, plan: e.plan } : null;
    }
    if (login.provider === "google") {
      return identifyGoogle(login, this.home, this.walkieHome, { allowKeychain: this.allowAgyKeychain });
    }
    if (login.provider === "kaggle") {
      return identifyKaggle(login, this.home, this.walkieHome);
    }
    if (login.provider === "modal") {
      return identifyModal(login, this.home, this.walkieHome);
    }
    const file = login.provider === "claude" ? (login.isDefault ? join(this.home, ".claude.json") : join(login.dir, ".claude.json"))
      : login.provider === "codex" ? join(login.dir, "auth.json")
      : login.provider === "kimi" ? kimiCredentialsPath(login)
      : join(login.dir, "auth.json");
    let mtime = -1;
    if (!file) return null;
    try { mtime = statSync(file).mtimeMs; } catch { return null; }
    const key = `${login.provider}|${login.dir}`;
    const hit = this.identityCache.get(key);
    // Kimi's credentials file is rewritten every refresh; its provisional identity depends on the path only.
    if (hit && (hit.mtime === mtime || login.provider === "kimi")) return hit.identity;
    const identity = login.provider === "claude" ? identifyClaude(login, this.home)
      : login.provider === "codex" ? identifyCodex(login)
      : login.provider === "kimi" ? provisionalKimiIdentity(login)
      : identifyGrok(login, now);
    this.identityCache.set(key, { mtime, identity });
    return identity;
  }

  /** The alias-resolved identity for a Kimi or Google login once /me or /userinfo has answered. */
  private resolveKimi(ident: Identity): Identity {
    const real = ident.pending ? this.kimiAliases[ident.id] : undefined;
    return real ? { provider: ident.provider, id: real.id, label: real.label, plan: real.plan } : ident;
  }

  /** The account a login belongs to right now (from its files; Kimi/Google/Kaggle/Modal through the alias map). */
  private currentIdentity(login: Login, now: number): Identity | null {
    const raw = this.identify(login, now);
    return raw && (raw.provider === "kimi" || raw.provider === "google" || raw.provider === "kaggle" || raw.provider === "modal")
      ? this.resolveKimi(raw) : raw;
  }

  /** "Token login" for sessions on an environment token: one per provider on this machine, never polled. */
  private tokenLoginIdentity(login: Login): Identity {
    return { provider: login.provider, id: accountId(login.provider, "token-login", hostname(), this.home), label: "Token login", plan: null, tokenLogin: true };
  }

  /** Whether the record's login still belongs to its account (else it is not polled, and a raced result is dropped). */
  private bound(rec: Rec, now: number): boolean {
    if (rec.identity.tokenLogin) return false;
    if (rec.login.vault && (rec.identity.provider === "kimi" || rec.identity.provider === "google" || rec.identity.provider === "kaggle" || rec.identity.provider === "modal")) return true;
    if (rec.identity.provider === "kaggle") {
      return hasLocalKaggleLogin(this.home);
    }
    if (rec.identity.provider === "modal") {
      return discoverLocalModalDirs(this.home).includes(rec.login.dir);
    }
    if (rec.identity.pending) return true; // a provisional id is the login itself
    if (rec.identity.provider === "google") {
      return existsSync(localColabTokenPath(this.home)) || existsSync(localGeminiAccountsPath(this.home)) || hasLocalAgyLogin(this.home, { allowKeychain: this.allowAgyKeychain });
    }
    if (this.currentIdentity(rec.login, now)?.id !== rec.identity.id) return false;
    if (rec.identity.provider === "codex") return !rec.fingerprint || codexFingerprint(rec.login.dir, this.walkieHome) === rec.fingerprint;
    if (rec.identity.provider === "claude" && rec.fingerprint) {
      const current = claudeFingerprint(rec.login, rec.identity.id);
      return !current || current === rec.fingerprint;
    }
    return true;
  }

  private recordGeneration(rec: Rec): string | undefined {
    return rec.login.vault ? this.vaultEntries.get(rec.identity.id)?.gen : rec.fingerprint;
  }

  private superseded(rec: Rec): boolean {
    return !!rec.vaultSuperseded && this.vaultEntries.has(rec.identity.id);
  }

  /** Called after each discovery pass with every running session on this machine. */
  observe(sessions: readonly SessionRef[]): void {
    const now = this.clock();
    const agentsBy = new Map<string, string[]>();
    let changed = false;
    for (const s of sessions) {
      const wrapped = s.account ? this.records.get(s.account) : undefined;
      if (s.account && !wrapped) continue; // a vault account not synced yet: next pass
      const login = wrapped?.login ?? loginFor(s, this.home, this.allowAgyKeychain);
      const ident = wrapped ? wrapped.identity : s.token_login ? this.tokenLoginIdentity(login) : this.currentIdentity(login, now);
      if (!ident) continue;
      const list = agentsBy.get(ident.id) ?? [];
      if (AGENT_RE.test(s.agent) && !list.includes(s.agent)) list.push(s.agent);
      agentsBy.set(ident.id, list);
      const prev = this.records.get(ident.id);
      const codexCred = !login.vault && ident.provider === "codex" ? codexCredential(login.dir, this.walkieHome) : null;
      const fingerprint = codexCred ? codexCred.fingerprint : !login.vault && ident.provider === "claude" ? claudeFingerprint(login, ident.id) : null;
      const scheme = codexCred?.scheme;
      const vaultEntry = this.vaultEntries.get(ident.id);
      const superseded = !!vaultEntry && codexVaultSuperseded(vaultEntry, login, this.walkieHome);
      // The same credential is already represented by its vault record. Claude too (round 7, Kimi): a vault setup-token
      // and a direct login of the same account cannot be told apart by digest, so the vault record stands and only its
      // lastSeen moves; a direct record would otherwise flip with the vault one every discovery pass.
      if (vaultEntry && !login.vault && (vaultEntry.provider === "claude" || vaultEntry.provider === "google" || vaultEntry.provider === "kaggle" || vaultEntry.provider === "modal" || (vaultEntry.provider === "codex" && !superseded))) {
        if (prev?.login.vault) this.records.set(ident.id, { ...prev, lastSeen: now, ...(ident.provider === "claude" ? { directLogin: login } : {}) });
        continue;
      }
      const credentialChanged = !!prev && !!prev.fingerprint && !!fingerprint && prev.fingerprint !== fingerprint;
      // Round 6: a changed Claude credential may be a routine refresh (softReplace), never a hard replacement.
      // Round 7: so is a Codex digest built by a different SCHEME than the recorded one (claims gained or lost, or a
      // record saved before schemes existed): only a change within one scheme proves a new sign-in.
      const soft = credentialChanged && (ident.provider === "claude" || (!!codexCred && prev?.scheme !== codexCred.scheme));
      const replaced = !!prev && !soft && (credentialChanged || (prev.login.vault && superseded));
      if (replaced) {
        this.pendingHolds.delete(ident.id);
        this.refreshedAt.delete(ident.id);
        clearSessionReading(this.walkieHome, ident.id, now);
        writeMark(this.walkieHome, ident.id, null, now);
        changed = true;
      }
      const base = soft && prev ? this.softReplace(prev, fingerprint as string, now, scheme) : prev;
      if (soft) changed = true;
      for (const [oldId, old] of this.records) {
        if (oldId !== ident.id && !old.login.vault && old.login.dir === login.dir && old.identity.provider === ident.provider) {
          this.records.delete(oldId);
          writeMark(this.walkieHome, oldId, null, now);
          clearSessionReading(this.walkieHome, oldId, now);
          changed = true;
        }
      }
      const effectiveIdent = prev && ident.provider === "codex" && ident.label === "ChatGPT account" && prev.identity.label.includes("@")
        ? { ...ident, label: prev.identity.label } : ident;
      if (!prev) {
        this.log.info("account_recorded", { provider: ident.provider, account: ident.id });
        changed = true;
      } else if (prev.identity.label !== effectiveIdent.label || prev.identity.plan !== effectiveIdent.plan || prev.identity.expired !== effectiveIdent.expired || prev.login.dir !== login.dir) {
        changed = true;
      }
      // Everything the poller keeps (next poll, backoff, a provider's Retry-After hold) survives a discovery pass
      // (RESET-3): a rebuilt record would otherwise let the next tick poll through a hold every 15 s.
      // fingerprintAt is the time of a real read of the credential (round 8): a digest loaded from accounts.json has none
      // until the login is read again in this process.
      const stamped = fingerprint && (fingerprint !== base?.fingerprint || base?.fingerprintAt === undefined) ? { fingerprint, fingerprintAt: now, ...(scheme ? { scheme } : {}) }
        : fingerprint ? { fingerprint, ...(scheme ? { scheme } : {}) } : {};
      this.records.set(ident.id, base
        ? replaced ? { ...base, identity: effectiveIdent, login, vaultSuperseded: superseded, ...stamped, lastSeen: now,
          reading: unknownReading(now, "reading_now"), resetClock: [], nextAt: now, notBefore: 0, backoffMs: 0, skips: 0, unbound: false, passiveBlocked: false, rereadAt: 0 }
          : { ...base, identity: effectiveIdent, login, vaultSuperseded: superseded, ...stamped, lastSeen: now, ...(ident.tokenLogin ? { nextAt: NEVER } : {}) }
        : this.withHold({ identity: ident, login, vaultSuperseded: superseded, ...stamped, agents: [], lastSeen: now, reading: ident.tokenLogin ? null : unknownReading(now, ident.pending ? "identity_pending" : "reading_now"), nextAt: ident.tokenLogin ? NEVER : now, backoffMs: 0, skips: 0, resetClock: [] }, now));
    }
    for (const [id, rec] of this.records) {
      const agents = (agentsBy.get(id) ?? []).slice(0, MAX_ACCOUNT_AGENTS).sort();
      if (agents.join(",") !== rec.agents.join(",")) {
        this.records.set(id, { ...rec, agents });
        changed = true;
      }
      const ttl = rec.identity.tokenLogin && agents.length === 0 ? TOKEN_LOGIN_TTL_MS : RECORD_TTL_MS;
      if (now - rec.lastSeen > ttl) {
        this.records.delete(id);
        changed = true;
      }
    }
    if (this.capRecords()) changed = true;
    if (changed) {
      this.save();
      this.publish();
    }
  }

  /** At most MAX_RECORDS accounts, in memory as in the file: the least recently seen go first. */
  private capRecords(): boolean {
    const extra = this.records.size - MAX_RECORDS;
    if (extra <= 0) return false;
    [...this.records.values()].sort((a, b) => a.lastSeen - b.lastSeen).slice(0, extra).forEach((r) => this.records.delete(r.identity.id));
    return true;
  }

  // ---- polling -------------------------------------------------------------------

  /** Polls every account that is due, one at a time. Never throws. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    if (this.running) { await this.tickFinished; return; }
    this.running = true;
    let finish!: () => void;
    this.tickFinished = new Promise<void>((resolve) => { finish = resolve; });
    try {
      this.sweepSharedSessions();
      this.syncVault();
      this.syncLocalGoogle();
      this.syncLocalKaggle();
      this.syncLocalModal();
      await this.importNewLogins();
      this.syncLeases();
      this.syncTeamPolicy();
      this.learnPassive();
      this.sweepLeases();
      if (!this.polling) return;
      this.renewCodexLogins();
      this.renewGoogleLogins();
      await this.checkClaudeCredentials();
      const isDue = (r: Rec, at: number) => !r.identity.tokenLogin && r.nextAt <= at && (r.notBefore ?? 0) <= at;
      const now = this.clock();
      const due = [...this.records.values()].filter((r) => isDue(r, now)).sort((a, b) => a.nextAt - b.nextAt).map((r) => r.identity.id);
      for (const id of due) {
        if (this.stopped) return;
        // Re-checked right before it starts (Codex r3 LOW 3): an earlier poll in this batch may have taken a while, the
        // clock may have moved, and a refresh or reset may have changed the record.
        const rec = this.records.get(id);
        if (!rec || !isDue(rec, this.clock())) continue;
        await this.pollOne(rec);
      }
    } catch (err) {
      this.log.warn("accounts_tick_failed", { err: scrubMessage((err as Error).message, [], 200) });
    } finally {
      this.running = false;
      this.tickFinished = null;
      finish();
    }
  }

  /**
   * WALK-201 round 6 (lead ruling): a changed Claude credential is handled SOFTLY. Claude credentials carry no sign-in
   * claim, and Claude Code 2.1.303 stores the refresh token the server returns on a routine refresh (its refresh grant
   * reads `refresh_token: K = e`, the old one only when the server sends none), so a changed digest may be a refresh,
   * not a re-login. What is credential-bound goes: re-login marks and generic strikes, retry holds and backoff, and the
   * login is polled at once. What is account-bound stays: the last usage reading (usage is per account, not per
   * credential), limit marks (re-stamped to the new generation), reset clocks and session readings. It is not a
   * "reading now" reset; only a reading that itself said "needs re-login" is dropped, since that was about the credential.
   * Round 7: the same handling for a Codex digest whose SCHEME changed (sign-in claim gained or lost): not a proven re-login.
   */
  private softReplace(current: Rec, fingerprint: string, now: number, scheme?: CodexScheme): Rec {
    const id = current.identity.id;
    // Copy only the currently admitted account reading across this approved soft transition. This is a snapshot,
    // not a generation alias: unrelated generations and later writes from the old wrapper remain fenced.
    const session = readSessionReadings(this.walkieHome, now, { [id]: current.fingerprint })[id];
    if (session) writeSessionReading(this.walkieHome, id, session, now, fingerprint);
    this.pendingHolds.delete(id);
    this.refreshedAt.delete(id);
    try {
      const mark = readMarks(this.walkieHome, now)[id];
      if (mark?.state === "relogin") writeMark(this.walkieHome, id, null, now);
      else if (mark && mark.gen !== undefined && mark.gen === current.fingerprint) writeMark(this.walkieHome, id, { ...mark, gen: fingerprint }, now);
    } catch (err) { this.log.warn("account_relogin_mark_failed", { account: id, err: scrubMessage((err as Error).message, [], 160) }); }
    const reading = current.reading?.state === "relogin" ? unknownReading(now, "reading_now") : current.reading;
    const next: Rec = { ...current, fingerprint, fingerprintAt: now, ...(scheme ? { scheme } : {}), reading, nextAt: now, notBefore: 0, backoffMs: 0, skips: 0, unbound: false, rereadAt: 0 };
    this.records.set(id, next);
    this.log.info("account_credential_changed", { provider: current.identity.provider, account: id, ...(scheme ? { scheme } : {}) });
    return next;
  }

  /**
   * Round 6 (Codex d): every Claude login's credential generation is checked at each tick BEFORE deciding what to poll,
   * so a hold, mark or backoff that belongs to a replaced credential never outlives it by a check interval. A file-backed
   * login is read in place (one small private file). A default login that lives only in the Keychain is read off the
   * event loop: at every tick while something credential-bound is in force (a hold, a backoff, a re-login mark), else
   * at most every KEYCHAIN_CHECK_MS, since an idle login's next poll carries its own digest (PollResult.fingerprint).
   */
  private async checkClaudeCredentials(): Promise<void> {
    const now = this.clock();
    const marks = readMarks(this.walkieHome, now);
    for (const rec of this.records.values()) {
      if (rec.identity.provider !== "claude" || rec.login.vault || rec.identity.tokenLogin) continue;
      let fingerprint = claudeFingerprint(rec.login, rec.identity.id);
      if (!fingerprint) {
        if (!rec.login.isDefault) continue;
        const mark = marks[rec.identity.id];
        const held = (rec.notBefore ?? 0) > now || rec.backoffMs > 0 || (markApplies(mark, rec.fingerprint) && mark.state === "relogin");
        if (!held && (this.keychainFingerprintAt.get(rec.identity.id) ?? 0) > now - KEYCHAIN_CHECK_MS) continue;
        this.keychainFingerprintAt.set(rec.identity.id, now);
        const raw = await this.keychain(KEYCHAIN_SERVICE);
        if (typeof raw !== "string") continue;
        fingerprint = claudeFingerprintFrom(raw, rec.identity.id);
      }
      const current = this.records.get(rec.identity.id);
      if (!fingerprint || !current || current.login.dir !== rec.login.dir || current.login.vault) continue;
      if (current.fingerprint && current.fingerprint !== fingerprint) {
        this.softReplace(current, fingerprint, now);
        this.save(); this.publish();
      } else if (!current.fingerprint || current.fingerprintAt === undefined) {
        this.records.set(rec.identity.id, { ...current, fingerprint, fingerprintAt: now }); // a real read (round 8)
        this.save();
      }
    }
  }

  /** A local, opt-in import. The same importer validates tracked identity and vault insertion as the CLI. */
  private async importNewLogins(): Promise<void> {
    const candidates = [...this.records.values()].filter((r) =>
      (r.identity.provider === "claude" || r.identity.provider === "codex") && !r.identity.tokenLogin && !r.login.vault
      && (!this.vaultEntries.has(r.identity.id) || this.superseded(r)));
    if (!candidates.length) return;
    let enabled = false;
    try { enabled = (JSON.parse(readFileSync(join(this.walkieHome, "config.json"), "utf8")) as { accounts_auto_import?: unknown }).accounts_auto_import === true; }
    catch { /* off by default */ }
    const remote = this.remoteFingerprints();
    if (!enabled) {
      for (const r of candidates) if (!this.importNoted.has(r.identity.id)) {
        const copied = r.identity.provider === "codex" && remote.some((x) => x.id === r.identity.id && x.fingerprint === codexFingerprint(r.login.dir, this.walkieHome));
        this.noteImport(r.identity.id, copied
          ? `${r.identity.label}: this Codex session is a copy from another machine. Its shared refresh token can die when the source signs in again; sign in separately here.`
          : this.superseded(r) ? `A newer login for ${r.identity.label} is on this machine; run walkie accounts import to replace the vault copy.`
            : `${r.identity.label} can be added to this machine's vault: walkie accounts import`);
      }
      return;
    }
    const vault = Vault.open(this.walkieHome);
    try {
      const rows = candidates.map((r) => ({ id: r.identity.id, provider: r.identity.provider, label: r.identity.label,
        plan: r.identity.plan, dir: r.login.dir, is_default: r.login.isDefault }));
      const result = await importTracked({ rows, vault, walkieHome: this.walkieHome, home: this.home,
        remote, approve: async () => true, keychain: this.keychain,
        checkCodexCli: () => {
          const real = realCli("codex", this.walkieHome);
          if (!real) throw new Error("codex CLI unavailable for automatic import");
          const trust = trustedRecipient(this.walkieHome, "codex", real, { cwd: this.home, shimDir: join(this.walkieHome, "bin") });
          if (!trust.ok || !sameObjects(trust.ids)) throw new Error("codex CLI is not trusted for automatic import");
        } });
      for (const e of result.imported) this.log.info("account_auto_imported", { account: e.id, provider: e.provider });
      for (const w of result.warnings) this.log.warn("account_auto_import_cleanup_failed", { account: w.id, reason: scrubMessage(w.reason, [], 160) });
      // Round 8: a skipped row whose staging copy could not be removed is SURFACED (log + the person's notice), not only logged.
      for (const s of result.skipped) if (s.pending) {
        this.log.warn("account_auto_import_skipped_cleanup_failed", { account: s.id, reason: scrubMessage(s.reason, [], 240) });
        if (!this.pendingNoted.has(s.pending)) { this.pendingNoted.add(s.pending); this.importNotice(`${s.label}: automatic import failed and left a staging copy at ${s.pending}; it is retired once stale, or remove it by hand.`); }
      }
      if (result.swept.length) this.log.info("codex_pending_homes_swept", { count: result.swept.length });
      for (const s of result.skipped) if (s.reason === "copied session" && !this.importNoted.has(s.id)) {
        this.noteImport(s.id, `${s.label}: this Codex session is a copy from another machine. Its shared refresh token can die when the source signs in again; sign in separately here.`);
      }
      if (result.imported.length) this.syncVault();
    } finally { vault.close(); }
  }

  private noteImport(id: string, text: string): void {
    this.importNotice(text);
    this.importNoted.add(id);
    writeDurable(join(this.walkieHome, "accounts-import-noted.json"), JSON.stringify([...this.importNoted]) + "\n");
    this.log.info("account_import_note", { account: id });
  }

  /** Leaves a record whose login changed hands unpolled for now (re-checked every 5 min: the user may log back in). */
  private unbound(rec: Rec, now: number): void {
    this.records.set(rec.identity.id, { ...rec, nextAt: now + POLL_MS, backoffMs: 0, skips: 0, unbound: true });
    if (!rec.unbound) this.log.info("account_login_changed", { provider: rec.identity.provider, account: rec.identity.id });
  }

  /** The machine's own Claude login for a vault Claude account, when one identifies as that account (round 8). */
  private directClaudeLogin(rec: Rec): Login | null {
    if (rec.identity.provider !== "claude" || !rec.login.vault) return null;
    const candidates: Login[] = [...(rec.directLogin ? [rec.directLogin] : []), { provider: "claude", dir: join(this.home, ".claude"), isDefault: true }];
    return candidates.find((l) => !l.vault && identifyClaude(l, this.home)?.id === rec.identity.id) ?? null;
  }

  /**
   * The machine's own login for a vault Claude account, polled. `null`: the own login is absent, unreadable, unmetered
   * or in backoff BEFORE the poll starts, so the vault copy is polled (the round 8 fallback). `DIRECT_STALE` (round 11,
   * lead ruling on Codex R10): the login identified as another account, or none, or its credential changed, AFTER an
   * asynchronous read (Keychain or the provider request), so nothing from this tick can be applied and the tick ends.
   */
  private async pollDirectClaude(rec: Rec, login: Login, now: number): Promise<DirectResult | null | typeof DIRECT_STALE> {
    const vaultGeneration = this.recordGeneration(rec);
    // Sticky: a login once seen as another account (or none) after a read stays stale for this tick even if the
    // file flips back before a later check.
    let identityLost = false;
    const currentIdentity = () => {
      const ok = identifyClaude(login, this.home)?.id === rec.identity.id;
      if (!ok) identityLost = true;
      return ok;
    };
    let fingerprint = claudeFingerprint(login, rec.identity.id);
    const previous = rec.directPoll;
    if (previous && previous.nextAt > now && !fingerprint && login.isDefault && this.keychainBlockedUntil <= now) {
      const token = await readClaudeToken(login, this.keychain, undefined, 0, undefined,
        (raw) => { fingerprint = claudeFingerprintFrom(raw, rec.identity.id); });
      if (token === "keychain_unavailable") this.keychainBlockedUntil = now + KEYCHAIN_BLOCK_MS;
      if (!currentIdentity()) return DIRECT_STALE;
    }
    if (previous && previous.nextAt > now && (!fingerprint || fingerprint === previous.fingerprint)) return null;
    const own = await pollAccount("claude", login, rec.identity, rec.reading, previous?.backoffMs ?? 0, {
      fetch: this.fetchFn, keychain: this.keychain, now, keychainBlockedUntil: this.keychainBlockedUntil,
      tokenSkips: 0, claudeIdentityCurrent: currentIdentity, claudePreviousFingerprint: previous?.fingerprint,
    });
    if (own.keychainBlockedUntil) this.keychainBlockedUntil = own.keychainBlockedUntil;
    if (own.error) this.log.warn("account_direct_usage_failed", { account: rec.identity.id, err: scrubMessage(own.error, [], 320) });
    // Read the actual credential again after the provider answered. The vault's generation cannot fence this login.
    // A re-read that cannot answer (Keychain unavailable) leaves currentFingerprint null: stale, not a fallback, and
    // (round 12) parks the Keychain exactly as a first-read failure does, so later ticks take the vault fallback.
    // For a Keychain-backed login this re-read is the LAST fence: the final check in pollOne is synchronous and cannot
    // read the Keychain. For a file-backed login (its file fingerprints now), pollOne re-reads the file once more.
    let currentFingerprint: string | null = null;
    const fileBacked = !login.isDefault || claudeFingerprint(login, rec.identity.id) !== null;
    if (own.fingerprint && currentIdentity()) {
      const reread = await readClaudeToken(login, this.keychain, undefined, 0, undefined,
        (raw) => { currentFingerprint = claudeFingerprintFrom(raw, rec.identity.id); });
      if (reread === "keychain_unavailable") this.keychainBlockedUntil = now + KEYCHAIN_BLOCK_MS;
    }
    if (identityLost || !currentIdentity() || (own.fingerprint && currentFingerprint !== own.fingerprint)) return DIRECT_STALE;
    const found = this.records.get(rec.identity.id);
    if (found?.login.vault && this.recordGeneration(found) === vaultGeneration) this.records.set(rec.identity.id,
      { ...found, directPoll: { fingerprint: own.fingerprint, nextAt: own.measured ? 0 : this.clock() + own.nextInMs, backoffMs: own.backoffMs } });
    // A measured result with no fingerprint (a credential with neither a refresh token nor a long-lived setup token)
    // showed no change but cannot be fenced, so it is never used to meter (round 12 ruling): it is discarded and the
    // vault copy, fenced by its generation, meters; if that cannot meter either, the last reading ages honestly.
    return own.fingerprint || !own.measured ? { ...own, fileBacked } : null;
  }

  private async pollOne(rec: Rec): Promise<void> {
    const now = this.clock();
    if (!this.bound(rec, now)) { this.unbound(rec, now); return; }
    const startedGeneration = rec.login.vault ? this.vaultEntries.get(rec.identity.id)?.gen : rec.fingerprint;
    const vaultId = rec.login.vault && rec.login.provider === "claude" ? rec.identity.id : null;
    const entry = vaultId ? this.vaultEntries.get(vaultId) : undefined;
    // Round 8 (lead ruling), narrowed in round 12: a vault Claude account that is also this machine's own login is
    // METERED with that login when it is present, readable and fingerprintable (usage is per account); the vault copy
    // is polled only when the own login is absent, unreadable, unfingerprintable or unmetered. The own login's result
    // carries no login state: its refusals never mark the vault entry and its successes never clear a vault mark
    // (`directRead` skips the mark branches below).
    const direct = vaultId ? this.directClaudeLogin(rec) : null;
    const own = direct ? await this.pollDirectClaude(rec, direct, now) : null;
    if (own === DIRECT_STALE) {
      // Round 11 (lead ruling): the own login changed under its poll. The tick ends here: no vault request, no reading,
      // no mark, no save. The next tick decides afresh between the own login and the vault copy.
      this.log.info("account_poll_dropped_stale_credential", { provider: rec.identity.provider, account: rec.identity.id, cause: "direct_credential_changed" });
      return;
    }
    const directRead = !!own?.measured && !!own.reading && (own.reading.state === "ok" || own.reading.state === "exhausted");
    const polled = directRead ? own as PollResult : await pollAccount(rec.identity.provider, rec.login, rec.identity, rec.reading, rec.backoffMs, {
      fetch: this.fetchFn, keychain: this.keychain, now, keychainBlockedUntil: this.keychainBlockedUntil, tokenSkips: rec.skips,
      home: this.home, walkieHome: this.walkieHome, allowAgyKeychain: this.allowAgyKeychain,
      ...(this.modalRunner ? { modalRunner: this.modalRunner } : {}),
      ...(rec.identity.provider === "codex" ? { codexVaultRoot: join(this.walkieHome, "vault", "codex") } : {}),
      ...(rec.passiveBlocked ? { passiveBlocked: true } : {}),
      ...(vaultId && this.vault ? { vaultToken: { read: () => (this.vault as VaultSource).claudeToken(vaultId), expiresAt: entry?.expires_at ?? null } } : {}),
    });
    const res: PollResult = vaultId && polled.measured && polled.reading?.source === "api" ? { ...polled, reading: { ...polled.reading, via: directRead ? "direct" : "vault" } } : polled;
    // No asynchronous work separates this final file/identity check from applying a direct measurement. Round 12: for
    // a file-backed login a null fingerprint here contradicts the fingerprinted credential the poll read (the file was
    // removed or replaced by one that cannot be fingerprinted): stale. For a Keychain-backed login the file never
    // fingerprints and the post-reply re-read in pollDirectClaude was the last fence.
    const directFingerprint = directRead && direct ? claudeFingerprint(direct, rec.identity.id) : null;
    if (directRead && direct && own && (identifyClaude(direct, this.home)?.id !== rec.identity.id
      || (directFingerprint !== own.fingerprint && (directFingerprint !== null || own.fileBacked)))) {
      this.log.info("account_poll_dropped_stale_credential", { provider: rec.identity.provider, account: rec.identity.id, cause: "direct_credential_changed" });
      return;
    }
    const found = this.records.get(rec.identity.id);
    if (!found) return; // forgotten meanwhile
    // Round 6: a Claude poll names the credential it read. A result from a credential that changed between the tick's
    // check and the read belongs to that newer credential (the record follows it, softly); a result from a credential
    // the record has since moved past is dropped. Codex and vault logins keep the generation the poll started with.
    const polledGeneration = found.identity.provider === "claude" && !found.login.vault && res.fingerprint ? res.fingerprint : startedGeneration;
    const current = polledGeneration !== startedGeneration && found.fingerprint === startedGeneration
      ? found.fingerprint ? this.softReplace(found, polledGeneration as string, this.clock()) : { ...found, fingerprint: polledGeneration, fingerprintAt: this.clock() }
      : found;
    if (current !== found) this.records.set(rec.identity.id, current);
    const currentGeneration = current.login.vault ? this.vaultEntries.get(rec.identity.id)?.gen : current.fingerprint;
    if (polledGeneration !== currentGeneration || rec.login.dir !== current.login.dir || rec.login.vault !== current.login.vault
      || rec.identity.provider !== current.identity.provider) {
      this.log.info("account_poll_dropped_stale_credential", { provider: rec.identity.provider, account: rec.identity.id, cause: "generation_changed" });
      return;
    }
    if (res.keychainBlockedUntil) {
      this.keychainBlockedUntil = res.keychainBlockedUntil;
      this.log.warn("accounts_keychain_unavailable", { note: "Keychain did not answer without a prompt; Claude usage unknown for 6 h" });
    }
    if (res.error) this.log.warn("account_usage_failed", { provider: rec.identity.provider, account: rec.identity.id, err: scrubMessage(res.error, [], 320) });
    const after = this.clock();
    const credentialGen = this.recordGeneration(current);
    let appliedReading = res.reading;
    // An own-login reading carries usage only, no login state (round 8): the mark branches are the vault copy's.
    if (!directRead) {
    // Rounds 6–7: one shared strike rule (leases.ts refusalMark) for the meter, the watcher and the session log. A named
    // refusal already on this credential is never touched (it survives generic 401s and successes until the credential
    // generation changes or the vault entry is removed); a first strike counts for GENERIC_STRIKE_MS (readMarks drops
    // an expired one); a second strike inside that window, or a confirmed refusal, marks "needs re-login".
    const refused = res.refusal === "generic" ? { reason: "generic_401" as const, confirmed: false }
      : res.reading?.state === "relogin" ? { reason: res.refusal === "named" ? "named_refusal" as const : "token_refused" as const, confirmed: true } : null;
    if (refused && this.bound(current, after)) {
      const mark = refusalMark(readMarks(this.walkieHome, after)[rec.identity.id], credentialGen, { at: after, ...refused });
      if (mark) {
        try { writeMark(this.walkieHome, rec.identity.id, mark, after); }
        catch (err) { this.log.warn("account_relogin_mark_failed", { account: rec.identity.id, err: scrubMessage((err as Error).message, [], 160) }); }
        if (refused.reason === "generic_401" && (mark.strikes ?? 2) >= 2) appliedReading = { ...unknownReading(after, "login_expired"), state: "relogin" };
      }
    } else if (!res.error && !res.reading?.check_reason && res.reading && res.reading.source === "api" && (res.reading.state === "ok" || res.reading.state === "exhausted")) {
      const mark = readMarks(this.walkieHome, after)[rec.identity.id];
      // Round 8 (Codex): a working meter clears a confirmed UNNAMED mark (two generic 401s, two unnamed session refusals,
      // an expired-refresh guess) on this generation, or an unversioned one older than the reading; a named refusal
      // stays until the credential changes. Named provenance now reaches every path (meter, session log, watcher).
      if (mark?.state === "relogin" && mark.reason !== "named_refusal"
        && ((mark.gen ?? null) === (credentialGen ?? null) || (!mark.gen && !current.login.vault && res.reading.at > mark.at))) {
        writeMark(this.walkieHome, rec.identity.id, null, after);
      }
    } else if (res.refusal !== "generic") {
      const mark = readMarks(this.walkieHome, after)[rec.identity.id];
      if (mark?.reason === "generic_401" && mark.strikes === 1) writeMark(this.walkieHome, rec.identity.id, null, after);
    }
    }
    const skips = res.skipped ? current.skips + 1 : 0;
    const held = !!res.error || res.backoffMs > 0 || !!res.keychainBlockedUntil || !!appliedReading?.check_reason || ["no_usage_api", "api_key_login", "token_login", "keychain_unavailable", "rate_limited"].includes(appliedReading?.reason ?? "");
    // Anchored to when the answer ARRIVED (RESET-4): a Retry-After counts from its receipt, not from the request's start.
    const reread = (current.rereadAt ?? 0) > now ? current.rereadAt as number : 0; // not yet satisfied by this poll
    const repeatedRelogin = current.reading?.state === "relogin" && res.reading?.state === "relogin";
    const reloginBackoff = repeatedRelogin
      ? Math.min(MAX_RELOGIN_BACKOFF_MS, Math.max(res.nextInMs, (current.backoffMs || res.nextInMs) * 2))
      : 0;
    const effectiveNextMs = repeatedRelogin ? reloginBackoff : res.nextInMs;
    const cadenceAt = after + effectiveNextMs;
    const passiveBlocked = current.passiveBlocked || (current.identity.provider === "codex" && !current.login.vault && !!res.passiveShared);
    const droppedPassive = passiveBlocked && current.reading?.source === "session";
    const resetClock = mergeClock(droppedPassive ? [] : current.resetClock, clockFromReading(appliedReading), after);
    const resetPoll = nextResetPollAt(resetClock, appliedReading ?? current.reading, after);
    const clearCloud = appliedReading?.state === "relogin" || appliedReading?.reason === "no_token";
    const nextCloudUsage = clearCloud ? undefined : (res.cloudUsage ?? current.cloudUsage);
    const next: Rec = {
      ...current, reading: appliedReading ?? (droppedPassive ? null : current.reading),
      ...(res.compute ? { compute: res.compute } : current.compute ? { compute: current.compute } : {}),
      cloudUsage: nextCloudUsage,
      ...(passiveBlocked ? { passiveBlocked: true } : {}), backoffMs: repeatedRelogin ? reloginBackoff : res.backoffMs, skips, unbound: false,
      resetClock,
      nextAt: held ? cadenceAt : Math.min(cadenceAt, reread || Infinity, resetPoll ?? Infinity), notBefore: held ? cadenceAt : 0, rereadAt: reread,
    };
    if (res.identity?.provider === "kimi" || res.identity?.provider === "google" || res.identity?.provider === "kaggle" || res.identity?.provider === "modal") this.kimiAnswered(current, next, res.identity);
    else if (res.identity?.provider === "codex" && res.identity.id === current.identity.id && !this.bound(current, after)) this.unbound(current, after);
    else if (res.identity?.provider === "codex" && res.identity.id === current.identity.id) this.records.set(rec.identity.id, { ...next, identity: { ...current.identity, label: res.identity.label } });
    else if (!this.bound(current, after)) this.unbound(current, after); // the login changed during the request: dropped
    else this.records.set(rec.identity.id, next);
    this.save();
    this.publish();
  }

  /**
   * Kimi / Google: /me or /userinfo named the account the polled token belongs to. The same account: the reading is its own. Another one
   * (the provisional record identified, or the user logged in to a different account): the reading, the login and its
   * agents go to that account, the alias follows, and the old real record keeps its last reading, unpolled.
   */
  private kimiAnswered(current: Rec, next: Rec, real: Identity): void {
    const oldId = current.identity.id;
    const keepLabel = (base: string, incoming: string) => (base.includes("@") && !incoming.includes("@") ? base : incoming);
    if (current.login.vault) {
      this.records.set(oldId, { ...next, identity: { ...real, id: oldId, label: keepLabel(current.identity.label, real.label), plan: current.identity.plan ?? real.plan } });
      return;
    }
    if (real.id === oldId) {
      this.records.set(oldId, { ...next, identity: { ...real, label: keepLabel(current.identity.label, real.label), plan: current.identity.plan ?? real.plan } });
      return;
    }
    const provisional = this.identify(current.login, this.clock());
    if (provisional?.pending) this.kimiAliases = { ...this.kimiAliases, [provisional.id]: { id: real.id, label: real.label, plan: real.plan } };
    const target = this.records.get(real.id);
    if (current.identity.pending) this.records.delete(oldId);
    else this.records.set(oldId, { ...current, agents: [], nextAt: this.clock() + POLL_MS, unbound: true });
    this.records.set(real.id, {
      ...next,
      identity: { ...real, label: keepLabel(target?.identity.label ?? current.identity.label, real.label), plan: target?.identity.plan ?? real.plan },
      reading: next.reading,
      login: target?.login.vault ? target.login : current.login,
      agents: [...new Set([...(target?.agents ?? []), ...current.agents])].sort(),
      lastSeen: Math.max(next.lastSeen, target?.lastSeen ?? 0),
      resetClock: mergeClock(target?.resetClock ?? [], next.resetClock, this.clock()),
      ...(next.compute ? { compute: next.compute } : target?.compute ? { compute: target.compute } : {}),
      ...(next.cloudUsage ? { cloudUsage: next.cloudUsage } : target?.cloudUsage ? { cloudUsage: target.cloudUsage } : {}),
    });
    this.identityCache.clear();
    this.log.info(current.identity.pending ? "account_identified" : "account_login_changed", { provider: real.provider, account: real.id });
  }

  /**
   * Records a machine's default local Google login(s) (~/.config/colab-cli/token.json, ~/.gemini/google_accounts.json,
   * and ~/.gemini/antigravity-cli / Keychain agy login) even when no `agy`/`gemini` session is currently open, so
   * Sqwakie sees Google accounts and their bundled Colab CCUs accurately.
   */
  private syncLocalGoogle(): void {
    if (!hasLocalGoogleLogin(this.home, { allowKeychain: this.allowAgyKeychain })) return;
    const now = this.clock();
    const dirs: string[] = [];
    if (existsSync(localColabTokenPath(this.home)) || existsSync(localGeminiAccountsPath(this.home))) {
      dirs.push(localGoogleLoginDir(this.home));
    }
    if (hasLocalAgyLogin(this.home, { allowKeychain: this.allowAgyKeychain })) {
      const agyDir = localAgyLoginDir(this.home);
      if (!dirs.includes(agyDir)) dirs.push(agyDir);
    }
    let changed = false;
    for (const dir of dirs) {
      const login: Login = { provider: "google", dir, isDefault: true };
      const ident = this.currentIdentity(login, now);
      if (!ident) continue;
      const prev = this.records.get(ident.id);
      if (prev) {
        if (prev.login.vault) continue; // vaulted copy already manages polling for this Google account
        if (prev.identity.label !== ident.label || prev.login.dir !== login.dir) {
          this.records.set(ident.id, { ...prev, identity: ident, login, lastSeen: now });
          changed = true;
        }
        continue;
      }
      this.records.set(ident.id, this.withHold({
        identity: ident,
        login,
        agents: [],
        lastSeen: now,
        reading: null,
        nextAt: now,
        backoffMs: 0,
        skips: 0,
        resetClock: [],
      }, now));
      this.log.info("account_recorded", { provider: "google", account: ident.id });
      changed = true;
    }
    if (changed) {
      this.save();
      this.publish();
    }
  }

  /** Records a machine's local Kaggle login (~/.kaggle/access_token or ~/.kaggle/kaggle.json). */
  private syncLocalKaggle(): void {
    if (!hasLocalKaggleLogin(this.home)) return;
    const now = this.clock();
    const login: Login = { provider: "kaggle", dir: localKaggleDir(this.home), isDefault: true };
    const ident = this.currentIdentity(login, now);
    if (!ident) return;
    const prev = this.records.get(ident.id);
    if (prev) {
      if (prev.login.vault) return;
      if (prev.identity.label !== ident.label || prev.login.dir !== login.dir) {
        this.records.set(ident.id, { ...prev, identity: ident, login, lastSeen: now });
        this.save();
        this.publish();
      }
      return;
    }
    this.records.set(ident.id, this.withHold({
      identity: ident,
      login,
      agents: [],
      lastSeen: now,
      reading: null,
      nextAt: now,
      backoffMs: 0,
      skips: 0,
      resetClock: [],
    }, now));
    this.log.info("account_recorded", { provider: "kaggle", account: ident.id });
    this.save();
    this.publish();
  }

  /** Records a machine's local Modal login(s) (~/.modal.toml profiles and ~/keys/modal-token.env). */
  private syncLocalModal(): void {
    const dirs = discoverLocalModalDirs(this.home);
    if (!dirs.length) return;
    const dirSet = new Set(dirs);
    const seenIds = new Set<string>();
    const now = this.clock();
    let changed = false;
    for (const dir of dirs) {
      const login: Login = { provider: "modal", dir, isDefault: true };
      const ident = this.currentIdentity(login, now);
      if (!ident || seenIds.has(ident.id)) continue;
      seenIds.add(ident.id);
      const prev = this.records.get(ident.id);
      if (prev) {
        if (prev.login.vault) continue;
        // If two local profiles resolve to the same workspace, keep the existing active dir instead of thrashing.
        const keepDir = dirSet.has(prev.login.dir) ? prev.login.dir : login.dir;
        if (prev.identity.label !== ident.label || prev.login.dir !== keepDir) {
          this.records.set(ident.id, { ...prev, identity: ident, login: { ...login, dir: keepDir }, lastSeen: now });
          changed = true;
        }
        continue;
      }
      this.records.set(ident.id, this.withHold({
        identity: ident,
        login,
        agents: [],
        lastSeen: now,
        reading: null,
        nextAt: now,
        backoffMs: 0,
        skips: 0,
        resetClock: [],
      }, now));
      this.log.info("account_recorded", { provider: "modal", account: ident.id });
      changed = true;
    }
    if (changed) {
      this.save();
      this.publish();
    }
  }

  /** Pushes fresh Colab compute telemetry immediately after GoogleComputeService starts/stops/adopts a VM. */
  recordGoogleCompute(id: string, compute: AccountCompute): void {
    const rec = this.records.get(id);
    if (!rec || rec.identity.provider !== "google") return;
    const now = this.clock();
    this.records.set(id, {
      ...rec,
      compute,
      lastSeen: now,
      reading: { at: now, state: "ok", reason: null, source: "api", windows: [], until: null },
      nextAt: now + (compute.active_vms > 0 ? 60_000 : POLL_MS),
    });
    this.save();
    this.publish();
  }

  // ---- limit resets (RESET-1/2) ---------------------------------------------------

  /** A Codex account held here, with its login's identity read ONCE (the snapshot every check compares against). */
  private resetTarget(account: string): { rec: Rec; snap: NonNullable<ReturnType<typeof codexAuthSnapshot>> } {
    if (this.ledgerProblem !== null) throw new AccountActionError("ledger_unreadable", this.ledgerProblem.kept);
    const rec = this.records.get(account);
    if (!rec) throw new AccountActionError("not_found");
    if (rec.identity.provider !== "codex" || rec.identity.tokenLogin) throw new AccountActionError("not_supported");
    const snap = codexAuthSnapshot(rec.login);
    if (!snap) throw new AccountActionError("not_signed_in");
    if (snap.identityId !== account) throw new AccountActionError("login_changed");
    return { rec, snap };
  }

  /** Usage was read from the provider after `at` (an unconfirmed try's result can then be checked by a person). */
  private rereadSince(account: string, at: number): boolean {
    const r = this.records.get(account)?.reading;
    return !!r && r.source === "api" && r.at >= at + REREAD_DELAY_MS; // `at` is when the reading's poll STARTED
  }

  /**
   * The attempt the confirmation sheet confirms (RESET-2). While this account has an attempt that is not final, that
   * attempt comes back (never a new id): above all an unconfirmed one, which a new id could double-spend. A new one is
   * bound to the account (Sqwakie and ChatGPT account ids) and its login directory, from one read of the login.
   */
  prepareReset(account: string): ResetAttemptView {
    const { rec, snap } = this.resetTarget(account);
    this.attempts.sweep();
    const pending = this.attempts.pendingFor(account);
    if (pending && pending.state === "open" && (pending.chatgptAccount !== snap.chatgptAccount || pending.loginDir !== rec.login.dir)) this.attempts.drop(pending.id);
    else if (pending) return this.attempts.view(pending, pending.triedAt !== null && this.rereadSince(account, pending.triedAt));
    const a = this.attempts.mint({ account, loginDir: rec.login.dir, chatgptAccount: snap.chatgptAccount });
    if (!this.save()) { this.attempts.drop(a.id); throw new AccountActionError("ledger_unwritable"); }
    return this.attempts.view(a, false);
  }

  /**
   * Uses the reset an attempt (from prepareReset) stands for. The same id while it runs gets the same promise; a final
   * attempt's answer is replayed; an id is never used for another account. An unconfirmed attempt is retried only
   * after usage was read again, with the same idempotency key and credit, so Codex reconciles it.
   */
  useReset(account: string, id: string): Promise<ResetResult> {
    this.attempts.sweep();
    const a = this.attempts.get(id);
    if (!a) return Promise.reject(new AccountActionError("unknown_attempt"));
    if (a.account !== account) return Promise.reject(new AccountActionError("request_reused"));
    if (a.state === "final" && a.result) return Promise.resolve(a.result);
    const running = this.inflight.get(id);
    if (running) return running;
    const other = this.attempts.pendingFor(account);
    if (other && other.id !== id) return Promise.resolve({ outcome: "busy", left: null });
    if (a.state === "unconfirmed" && !(a.triedAt !== null && this.rereadSince(account, a.triedAt))) return Promise.resolve({ outcome: "check_usage", left: null });
    let target: ReturnType<AccountsService["resetTarget"]>;
    try { target = this.resetTarget(account); } catch (err) {
      if (err instanceof AccountActionError && err.code === "login_changed") return Promise.resolve(this.finish(a, { outcome: "login_changed", left: null }));
      return Promise.reject(err);
    }
    const promise = this.runAttempt(target.rec, a).finally(() => this.inflight.delete(id));
    this.inflight.set(id, promise);
    return promise;
  }

  /**
   * Records an attempt's answer: final, open again (nothing was sent), or unconfirmed (it may have been). An attempt
   * that was unconfirmed stays so unless Codex itself answered for it: a failure, a login switch or an unverified
   * app-server says nothing about whether the earlier try went through, so it is handed back when the login returns.
   */
  private finish(a: Attempt, result: ResetResult, wasUnconfirmed = a.state === "unconfirmed"): ResetResult {
    const silent = result.outcome === "failed" || result.outcome === "login_changed" || result.outcome === "unverified";
    const state = result.outcome === "unconfirmed" || (wasUnconfirmed && silent) ? "unconfirmed"
      : result.outcome === "failed" ? "open"
      : "final";
    this.attempts.update(a.id, { state, result: state === "final" ? result : null, ...(result.outcome === "unconfirmed" ? { triedAt: this.clock() } : {}) });
    this.save();
    return result;
  }

  private async runAttempt(rec: Rec, a: Attempt): Promise<ResetResult> {
    // A sent attempt is reconciled on every retry (same key, same credit), whatever state it is in (RESET-4).
    const wasUnconfirmed = a.state === "unconfirmed" || a.sent;
    const account = a.account;
    const stillBound = (): boolean => {
      const now = codexAuthSnapshot(rec.login);
      return !!now && now.identityId === account && now.chatgptAccount === a.chatgptAccount && rec.login.dir === a.loginDir;
    };
    if (!stillBound() || !this.bound(rec, this.clock())) return this.finish(a, { outcome: "login_changed", left: null }, wasUnconfirmed);
    // Marked running (and persisted) before anything is sent: a daemon that stops mid-use reloads it as unconfirmed.
    this.attempts.update(a.id, { state: "running", interrupted: false, triedAt: wasUnconfirmed ? a.triedAt : this.clock() });
    if (!this.save()) {
      this.attempts.update(a.id, { state: a.state, triedAt: a.triedAt });
      return { outcome: "failed", left: null, failure: "not_saved" };
    }
    this.log.info("account_reset_requested", { provider: "codex", account, retry: wasUnconfirmed });
    let result: ResetResult;
    try {
      result = await redeemCodexReset(this.launcher, rec.login, {
        chatgptAccount: a.chatgptAccount, key: a.id, afterUnconfirmed: wasUnconfirmed, creditId: a.creditId, stillBound,
        // Recorded (and persisted) BEFORE the use goes out: only a sent attempt can be unconfirmed after a restart.
        // Persistence must succeed first (RESET-4): a use that could not be written down is never sent.
        onCredit: (creditId) => {
          const before = this.attempts.get(a.id);
          this.attempts.update(a.id, { creditId, sent: true, triedAt: this.clock() });
          if (this.save()) return true;
          if (before) this.attempts.update(a.id, { creditId: before.creditId, sent: before.sent, triedAt: before.triedAt });
          return false;
        },
      }, this.clock());
    } catch (err) {
      this.log.warn("account_reset_failed", { account, err: scrubMessage((err as Error).message, [], 200) });
      result = this.attempts.get(a.id)?.sent ? { outcome: "unconfirmed", left: null } : { outcome: "failed", left: null, failure: "unreachable" };
    }
    this.log.info("account_reset_result", { provider: "codex", account, outcome: result.outcome, ...(result.failure ? { failure: result.failure } : {}) });
    this.finish(a, result, wasUnconfirmed);
    if (result.outcome === "reset" && result.left !== null) this.noteResetsLeft(account, result.left);
    if (result.outcome === "unconfirmed") this.pollAt(account, this.clock() + REREAD_DELAY_MS);
    else if (result.outcome !== "failed" && result.outcome !== "login_changed" && result.outcome !== "unverified") await this.pollNow(account);
    return result;
  }

  /**
   * A person checked usage and says so (RESET-4): the account's unconfirmed attempt is released as "dismissed" (never
   * retried), and a ledger that could not be read stops blocking resets. The only way besides Codex's own answer to a
   * retry; nothing expires on a clock.
   */
  resolveReset(account: string): { attempt: string | null; ledger: boolean } {
    if (!this.records.has(account)) throw new AccountActionError("not_found");
    const pending = this.attempts.pendingFor(account);
    if (pending && this.inflight.has(pending.id)) return { attempt: null, ledger: false };
    const release = pending && pending.state !== "open" ? pending : null;
    const ledger = this.ledgerProblem;
    if (release) this.attempts.update(release.id, { state: "final", result: { outcome: "dismissed", left: null } });
    this.ledgerProblem = null;
    let ok = true;
    if (ledger) {
      // Confirmed for EVERY account on this machine: the leftover copies stop blocking (renamed `.checked`, kept).
      try { markCorruptChecked(this.walkieHome); } catch { ok = false; }
    }
    if (ok && (release || ledger)) ok = this.save();
    if (!ok) {
      if (release) this.attempts.update(release.id, { state: release.state, result: release.result });
      this.ledgerProblem = ledger;
      throw new AccountActionError("ledger_unwritable");
    }
    this.log.info("account_reset_resolved", { account, attempt: release !== null, ledger: ledger !== null });
    return { attempt: release?.id ?? null, ledger: ledger !== null };
  }

  /** After a use, until the re-poll lands: the count the provider just gave. */
  private noteResetsLeft(id: string, left: number): void {
    const rec = this.records.get(id);
    if (!rec?.reading?.resets) return;
    this.records.set(id, { ...rec, reading: { ...rec.reading, resets: { ...rec.reading.resets, available: left, applicable: null } } });
    this.save();
    this.publish();
  }

  /**
   * Polls one account now (the meter after a reset), unless a provider's Retry-After, a backoff or a Keychain hold is
   * active (then it waits for that, RESET-2). Returns whether a poll was brought forward.
   */
  private async pollNow(id: string): Promise<boolean> {
    const rec = this.records.get(id);
    if (!rec || rec.identity.tokenLogin) return false;
    const now = this.clock();
    if ((rec.notBefore ?? 0) > now) return false;
    this.records.set(id, { ...rec, nextAt: now });
    await this.tick();
    return true;
  }

  /** Brings an account's next poll to `at` (never earlier than its hold). */
  private pollAt(id: string, at: number): void {
    const rec = this.records.get(id);
    if (!rec || rec.identity.tokenLogin) return;
    this.records.set(id, { ...rec, rereadAt: at, nextAt: Math.max(Math.min(rec.nextAt, at), rec.notBefore ?? 0) });
  }

  /** A new record with the ledger's hold for it, if one is pending (a Retry-After survives a dropped account row). */
  private withHold(rec: Rec, now: number): Rec {
    const h = this.pendingHolds.get(rec.identity.id);
    this.pendingHolds.delete(rec.identity.id);
    if (!h || h.not_before <= now || rec.identity.tokenLogin) return rec;
    return { ...rec, nextAt: Math.max(rec.nextAt, h.not_before), notBefore: h.not_before, backoffMs: h.backoff_ms };
  }

  /**
   * A person used a reset on the provider's own page (Claude on claude.ai): bring the account's next poll forward, at
   * most every REFRESH_MIN_MS, and never ahead of a provider's Retry-After or a backoff ("held").
   */
  refresh(id: string): "scheduled" | "throttled" | "held" {
    const rec = this.records.get(id);
    if (!rec) throw new AccountActionError("not_found");
    const now = this.clock();
    if (rec.identity.tokenLogin || now - (this.refreshedAt.get(id) ?? 0) < REFRESH_MIN_MS) return "throttled";
    if ((rec.notBefore ?? 0) > now) return "held";
    this.refreshedAt.set(id, now);
    void this.pollNow(id);
    return "scheduled";
  }

  // ---- vault + leases (ACCOUNTS-2) --------------------------------------------------

  /**
   * Vault accounts become records (so they are polled, shared and pickable) unless a real login of the same account
   * is already recorded here (a linked setup-token): then that login's record stands for it and only carries the
   * vault badge. Removed vault accounts are forgotten. In accounts.json a vault record is flagged `vault` and only its
   * last reading is used again (the record itself is re-created from the vault).
   */
  syncVault(): void {
    if (!this.vault) return;
    let list: VaultEntry[] = [];
    try { list = this.vault.list(); } catch (err) { this.log.warn("vault_unreadable", { err: scrubMessage((err as Error).message, [], 200) }); return; }
    const now = this.clock();
    // The credential generation is part of what changed (round 3, Codex 6): a replaced credential is published at once.
    const prevEntries = this.vaultEntries;
    const before = JSON.stringify([...prevEntries.values()].map((e) => [e.id, e.policy, e.share_with, e.label, e.plan, e.gen, e.home_at]));
    this.vaultEntries = new Map(list.map((e) => [e.id, e]));
    let changed = before !== JSON.stringify(list.map((e) => [e.id, e.policy, e.share_with, e.label, e.plan, e.gen, e.home_at]));
    for (const id of prevEntries.keys()) if (!this.vaultEntries.has(id)) writeMark(this.walkieHome, id, null, now);
    for (const [id, rec] of this.records) {
      if (rec.login.vault && !this.vaultEntries.has(id)) {
        this.records.delete(id);
        changed = true;
      }
    }
    for (const e of list) {
      const prev = this.records.get(e.id);
      // An unreadable vault home is neither evidence of a new direct login nor a replacement credential.
      // Keep its last record and mark; offline picks independently reject the unreadable home.
      if (prev && e.provider === "codex" && e.home && !codexFingerprint(e.home, this.walkieHome)) continue;
      const shadowedDeadCodex = !!prev && !prev.login.vault && e.provider === "codex"
        && (prev.identity.expired || prev.reading?.state === "relogin" || prev.unbound)
        && ((this.vault?.codexExpiry?.(e.id) ?? 0) > now + CODEX_LEASE_MIN_LEFT_MS);
      if (prev && !prev.login.vault && !shadowedDeadCodex && codexVaultSuperseded(e, prev.login, this.walkieHome)) {
        const cred = codexCredential(prev.login.dir, this.walkieHome);
        const fingerprint = cred?.fingerprint;
        if (prev.fingerprint !== fingerprint) {
          this.pendingHolds.delete(e.id);
          this.refreshedAt.delete(e.id);
          clearSessionReading(this.walkieHome, e.id, now);
          writeMark(this.walkieHome, e.id, null, now);
          this.records.set(e.id, { ...prev, fingerprint, fingerprintAt: now, ...(cred ? { scheme: cred.scheme } : {}), vaultSuperseded: true, reading: unknownReading(now, "reading_now"),
            resetClock: [], nextAt: now, notBefore: 0, backoffMs: 0, skips: 0, unbound: false, passiveBlocked: false, rereadAt: 0 });
          changed = true;
        } else if (!prev.vaultSuperseded) { this.records.set(e.id, { ...prev, vaultSuperseded: true }); changed = true; }
        continue;
      }
      // The newly imported vault credential supersedes a tracker row of the same account.
      // A new credential under the same id: its old reading and polling deadline are about the old one.
      const priorGen = prevEntries.get(e.id)?.gen ?? this.savedVaultGenerations.get(e.id);
      const replaced = priorGen !== undefined ? priorGen !== e.gen
        : (!!prev && !prev.login.vault) || (!prev && (this.savedVaultReadings.has(e.id) || this.savedVaultClocks.has(e.id) || this.pendingHolds.has(e.id)));
      if (replaced) {
        this.pendingHolds.delete(e.id);
        this.refreshedAt.delete(e.id);
        this.savedVaultReadings.delete(e.id);
        this.savedVaultClocks.delete(e.id);
        this.savedVaultCloudUsage.delete(e.id);
        clearSessionReading(this.walkieHome, e.id, now);
        writeMark(this.walkieHome, e.id, null, now);
        changed = true;
      }
      if (e.provider !== "claude" && !e.home) continue;
      const login: Login = e.provider === "claude"
        ? { provider: "claude", dir: `vault:${e.id}`, isDefault: false, vault: true }
        : { provider: e.provider, dir: e.home as string, isDefault: false, vault: true };
      const record: Rec = {
        identity: e.provider === "kimi" && prev?.identity.provider === "kimi" && !prev.identity.pending
          ? prev.identity : { provider: e.provider, id: e.id, label: e.label, plan: e.plan, ...(e.provider === "kimi" ? { pending: true } : {}) }, login,
        agents: prev?.agents ?? [], lastSeen: now,
        ...(e.provider === "claude" && prev ? { directLogin: prev.login.vault ? prev.directLogin : prev.login, directPoll: prev.directPoll } : {}),
        reading: replaced ? unknownReading(now, e.provider === "kimi" ? "identity_pending" : "reading_now") : prev?.reading ?? this.savedVaultReadings.get(e.id) ?? unknownReading(now, e.provider === "kimi" ? "identity_pending" : "reading_now"), nextAt: replaced ? now : prev?.nextAt ?? now,
        backoffMs: replaced ? 0 : prev?.backoffMs ?? 0, skips: replaced ? 0 : prev?.skips ?? 0,
        ...(!replaced && prev ? { notBefore: prev.notBefore, rereadAt: prev.rereadAt, passiveBlocked: prev.passiveBlocked } : {}),
        // A changed credential starts without the old reset clocks.
        resetClock: replaced ? [] : prev?.resetClock ?? this.savedVaultClocks.get(e.id) ?? clockFromReading(this.savedVaultReadings.get(e.id)),
        ...(prev?.compute ? { compute: prev.compute } : this.savedVaultCompute.has(e.id) ? { compute: this.savedVaultCompute.get(e.id) } : {}),
        ...(!replaced && prev?.cloudUsage ? { cloudUsage: prev.cloudUsage } : !replaced && this.savedVaultCloudUsage.has(e.id) ? { cloudUsage: this.savedVaultCloudUsage.get(e.id) } : {}),
      };
      this.records.set(e.id, prev ? record : this.withHold(record, now));
      if (!prev) { this.log.info("vault_account_recorded", { provider: e.provider, account: e.id }); changed = true; }
    }
    if (changed) { this.save(); this.publish(); }
  }

  private leaseSummaries(): AccountLease[] {
    let leases: Lease[] = [];
    try { leases = activeLeases(this.walkieHome); } catch { return []; }
    return leases.map((l) => ({
      account: l.account, provider: l.provider, since: l.since,
      ...(l.agent ? { agent: l.agent } : {}), ...(l.owner ? { owner: l.owner } : {}), ...(l.grant ? { grant: l.grant } : {}),
    }));
  }

  /** Publishes when the wrapped sessions on this machine changed. */
  syncLeases(): void {
    const now = JSON.stringify(this.leaseSummaries());
    if (now === this.lastLeases) return;
    this.lastLeases = now;
    this.publish();
  }

  private poolOnNow(): boolean {
    try { return this.poolOn(); } catch { return false; }
  }

  /** Publishes when this machine's team pool setting, or the team's pool as this machine knows it, changed. */
  syncTeamPolicy(): void {
    const now = JSON.stringify([this.currentTeamPolicy(), this.poolOnNow()]);
    if (now === this.lastTeamPolicy) return;
    this.lastTeamPolicy = now;
    this.publish();
  }

  private currentTeamPolicy(): TeamPolicyAd | null {
    try { return this.teamPolicy(); } catch { return null; }
  }

  // ---- company pool: what the home machine does for its lent logins ------------------

  /**
   * The least room (%) left on a vault login right now, from this machine's own readings (the poll, or a wrapped
   * session's own): the lender's check of the 10 % personal reserve. Null when no reading under an hour old says —
   * the caller fails closed.
   */
  roomLeft(id: string, now = this.clock()): number | null {
    const rec = this.records.get(id);
    if (!rec) return null;
    if (this.superseded(rec)) return null;
    const mark = readMarks(this.walkieHome, now)[id];
    if (markApplies(mark, this.recordGeneration(rec)) && mark.state === "relogin" && markExcludes(mark, null)) return null;
    const u = newer(rec.reading, readSessionReadings(this.walkieHome, now, { [id]: this.recordGeneration(rec) })[id]);
    return freshRoomOf(u, null, now);
  }

  /**
   * The home machine is its Codex logins' one refresher (COMPANY POOL): a lent login whose access token runs out
   * within RENEW_AHEAD_MS (or whose expiry cannot be read) is renewed by the user's own Codex CLI (renewCodexLogin),
   * one login at a time, at most once per RENEW_RETRY_MS each — so an idle home keeps serving the pool.
   */
  private renewCodexLogins(): void {
    const due = [...this.vaultEntries.values()].find((e) => this.poolOnNow() && !e.personal && this.renewalEligible(e.id));
    if (due) this.renewCodex(due.id);
  }

  /** Authorized demand and scheduled renewal share expiry, serialization and retry limits. */
  private renewalEligible(id: string): boolean {
    const e = this.vaultEntries.get(id);
    if (this.renewing || !this.vault?.codexExpiry || !e || e.provider !== "codex" || !e.home || (this.records.get(id) && this.superseded(this.records.get(id) as Rec))) return false;
    const now = this.clock();
    const mark = readMarks(this.walkieHome, now)[id];
    // A retained reading need not identify the current vault credential after an unreadable replacement.
    // Durable marks carry that identity explicitly; an old or unversioned mark must not block a new import.
    if (markApplies(mark, e.gen) && mark.state === "relogin" && markExcludes(mark, null)) return false;
    const tried = this.renewTried.get(id);
    if (tried !== undefined && now - tried < RENEW_RETRY_MS) return false;
    const expiry = this.vault.codexExpiry(id);
    return expiry === null || expiry - now < RENEW_AHEAD_MS;
  }

  /** Renews one eligible vault Codex login (also asked for by a refused lease). */
  renewCodex(id: string): void {
    if (!this.renewalEligible(id)) return;
    const e = this.vaultEntries.get(id);
    if (!e?.home) return;
    this.renewTried.set(id, this.clock());
    const before = this.vault?.codexExpiry?.(id) ?? null;
    this.renewing = renewCodexLogin(this.launcher, { provider: "codex", dir: e.home, isDefault: false, vault: true })
      .then((ok) => {
        let after: number | null = null;
        try { after = this.vault?.codexExpiry?.(id) ?? null; } catch { /* unreadable remains unavailable */ }
        this.log.info("vault_codex_renew", { account: id, ok, before, after });
        if (this.vaultEntries.get(id)?.gen !== e.gen) return;
        const nowAfter = this.clock();
        if (ok && after !== null && before !== null && after <= before && after - nowAfter >= 6 * RENEW_RETRY_MS) {
          // codex app-server declined to refresh a token that still has hours left: back off 4h instead of looping every hour.
          this.renewTried.set(id, nowAfter + 3 * RENEW_RETRY_MS);
        }
        const next = new Map(this.renewalFailures);
        if (ok && after !== null && after - nowAfter >= CODEX_LEASE_MIN_LEFT_MS) next.delete(id); else next.set(id, e.gen);
        this.renewalFailures = next;
        try { writeRenewalFailures(this.walkieHome, next); } catch { this.log.warn("vault_codex_renew_state_write_failed", { account: id }); }
        this.publish();
      })
      .catch(() => undefined)
      .finally(() => { this.renewing = null; });
  }

  /** Proactive background renewal of vaulted Google Antigravity (`agy`) logins that are lent (own/shared/company pool). */
  private renewGoogleLogins(): void {
    const due = [...this.vaultEntries.values()].find((e) =>
      e.provider === "google"
      && (e.policy !== "local" || (this.poolOnNow() && !e.personal))
      && this.googleRenewalEligible(e.id),
    );
    if (due) void this.renewGoogleAgy(due.id);
  }

  private googleRenewalEligible(id: string, force = false): boolean {
    const e = this.vaultEntries.get(id);
    if (!e || e.provider !== "google" || !e.home || !this.vault?.hasGoogleAgy?.(id)) return false;
    const now = this.clock();
    const mark = readMarks(this.walkieHome, now)[id];
    if (markApplies(mark, e.gen) && mark.state === "relogin" && markExcludes(mark, null)) return false;
    if (!force) {
      const tried = this.googleRenewTried.get(id);
      if (tried !== undefined && now - tried < GOOGLE_RENEW_RETRY_MS) return false;
      const expiry = this.vault.googleAgyExpiry?.(id) ?? null;
      return expiry === null || expiry - now < GOOGLE_RENEW_AHEAD_MS;
    }
    return true;
  }

  /**
   * Renews one vaulted Google Antigravity (`agy`) login in-place (single-flight). Called both proactively on tick
   * and on-demand synchronously when a peer requests a lease whose access token is near expiry. Never throws.
   */
  renewGoogleAgy(id: string, force = false): Promise<boolean> {
    const existing = this.googleRenewInflight.get(id);
    if (existing) return existing;
    if (!this.googleRenewalEligible(id, force)) return Promise.resolve(false);
    const e = this.vaultEntries.get(id);
    if (!e?.home) return Promise.resolve(false);
    const raw = readVaultCredential(this.walkieHome, "google", e.home, "agy-token.json");
    if (!raw) return Promise.resolve(false);
    this.googleRenewTried.set(id, this.clock());
    const before = this.vault?.googleAgyExpiry?.(id) ?? null;
    const home = e.home;
    const gen = e.gen;
    const p = renewGoogleAgyToken(raw)
      .then((res) => {
        if (this.vaultEntries.get(id)?.gen !== gen) return false;
        let ok = false;
        let after: number | null = null;
        if (res.ok && res.raw) {
          try {
            writeGoogleAgyVaultFiles(this.walkieHome, home, res.raw);
            after = this.vault?.googleAgyExpiry?.(id) ?? null;
            ok = after !== null && after - this.clock() >= GOOGLE_LEASE_MIN_LEFT_MS;
          } catch {
            ok = false;
          }
        }
        this.log.info("vault_google_renew", { account: id, ok, before, after, ...(res.error ? { error: scrubMessage(res.error, [], 160) } : {}) });
        const next = new Map(this.renewalFailures);
        if (ok) next.delete(id); else next.set(id, gen);
        this.renewalFailures = next;
        try { writeRenewalFailures(this.walkieHome, next); } catch { /* best effort */ }
        this.publish();
        return ok;
      })
      .catch(() => false)
      .finally(() => { this.googleRenewInflight.delete(id); });
    this.googleRenewInflight.set(id, p);
    return p;
  }

  /** Leased Codex & Google Antigravity homes whose session process is gone are removed (also swept on next use). */
  private sweepLeases(): void {
    const now = this.clock();
    if (now - this.lastSweep < SWEEP_MS) return;
    this.lastSweep = now;
    try {
      const n = sweepLeaseHomes(this.walkieHome) + sweepGoogleLeaseHomes(this.home);
      if (n) this.log.info("lease_homes_swept", { count: n });
    } catch (err) {
      this.log.warn("lease_homes_sweep_failed", { err: scrubMessage((err as Error).message, [], 200) });
    }
  }

  // ---- reset clock (RESET-CLOCK-1) --------------------------------------------------

  /**
   * Learns reset times from what sessions on this machine already wrote down, at no cost (local files only): the
   * switcher's limit marks ("limit reached, resets 4:10am") and wrapped sessions' own readings. Also drops long-passed
   * times. Saves and publishes only when something changed.
   */
  private learnPassive(): void {
    const now = this.clock();
    const marks = readMarks(this.walkieHome, now);
    const sessions = readSessionReadings(this.walkieHome, now, Object.fromEntries([...this.records].map(([id, rec]) => [id, this.recordGeneration(rec)])));
    let changed = false;
    for (const [id, rec] of this.records) {
      if (rec.identity.tokenLogin) continue;
      const mark = marks[id];
      // Round 7 (Kimi): an unversioned named refusal was written while the login could not be read; once the login reads
      // with a digest newer than the mark, the mark cannot be tied to any credential and is dropped (readMarks bounds it
      // by MARK_MAX_MS meanwhile). A real refusal on the readable credential re-marks it, versioned.
      if (mark?.state === "relogin" && !mark.gen && mark.reason === "named_refusal" && rec.fingerprint && rec.fingerprintAt !== undefined && rec.fingerprintAt > mark.at) {
        writeMark(this.walkieHome, id, null, now);
        changed = true;
        continue;
      }
      // A named (provider-authored) refusal is never cleared by a reading (round 6): only a credential change lifts it.
      if (mark?.state === "relogin" && !mark.gen && mark.reason !== "named_refusal" && rec.identity.provider !== "codex" && !rec.login.vault && sessions[id]
        && sessions[id].at > mark.at && (sessions[id].state === "ok" || sessions[id].state === "exhausted")) {
        writeMark(this.walkieHome, id, null, now);
        changed = true;
      }
      const learned = [...clockFromMark(markApplies(mark, this.recordGeneration(rec)) ? mark : undefined), ...clockFromReading(sessions[id])];
      const resetClock = mergeClock(rec.resetClock, learned, now);
      if (resetClock === rec.resetClock) continue;
      this.records.set(id, { ...rec, resetClock });
      changed = true;
    }
    if (!changed) return;
    this.save();
    this.publish();
  }

  // ---- views ---------------------------------------------------------------------

  /** A saved local session reading cannot survive detection of a shared Codex sessions folder. */
  private fenceSharedCodexReadings(): Set<string> {
    let changed = false;
    const uncertain = new Set<string>();
    for (const [id, rec] of this.records) {
      if (rec.identity.provider !== "codex" || rec.login.vault) continue;
      const sharing = rec.passiveBlocked ? "shared" : sharesCodexSessions(rec.login, join(this.walkieHome, "vault", "codex"));
      if (sharing === "unknown") uncertain.add(id);
      const shared = sharing === "shared";
      if (!shared) continue;
      const reading = rec.reading?.source === "session" ? null : rec.reading;
      const resetClock = rec.resetClock.filter((clock) => clock.source !== "session");
      if (rec.passiveBlocked && reading === rec.reading && resetClock.length === rec.resetClock.length) continue;
      this.records.set(id, { ...rec, passiveBlocked: true, reading, resetClock });
      changed = true;
    }
    if (changed) this.save();
    return uncertain;
  }

  /** This machine's accounts as the team sees them (validated; only numbers, enums and masked labels). */
  snapshot(): AccountsSnapshot {
    const uncertain = this.fenceSharedCodexReadings();
    const now = this.clock();
    const marks = readMarks(this.walkieHome, now);
    const sessions = readSessionReadings(this.walkieHome, now, Object.fromEntries([...this.records].map(([id, rec]) => [id, this.recordGeneration(rec)])));
    const priority = (r: Rec): number =>
      (this.vaultEntries.has(r.identity.id) ? 4 : 0)
      + (r.agents.length > 0 ? 2 : 0)
      + (r.identity.tokenLogin ? 0 : 1);
    const accounts: AccountSummary[] = [...this.records.values()]
      .sort((a, b) => priority(b) - priority(a) || b.lastSeen - a.lastSeen)
      .slice(0, MAX_ACCOUNTS_PER_NODE)
      .map((r) => {
        const reading = uncertain.has(r.identity.id) && r.reading?.source === "session" ? null : r.reading;
        const resetClock = uncertain.has(r.identity.id) ? r.resetClock.filter((clock) => clock.source !== "session") : r.resetClock;
        return {
          id: r.identity.id, provider: r.identity.provider, label: r.identity.label, plan: r.identity.plan,
          agents: r.agents.filter((a) => AGENT_RE.test(a)).slice(0, MAX_ACCOUNT_AGENTS),
          usage: r.identity.tokenLogin ? { at: this.clock(), state: "unknown", reason: "token_login", source: "none", windows: [], until: null }
            : withMark(newer(reading, sessions[r.identity.id]) ?? (r.identity.pending ? { at: this.clock(), state: "unknown", reason: "identity_pending", source: "none", windows: [], until: null } : null), marks[r.identity.id], now, this.recordGeneration(r)),
          last_seen: r.lastSeen,
          ...(r.login.vault && this.vaultEntries.has(r.identity.id) ? { vault: { ...vaultOf(
            this.vaultEntries.get(r.identity.id) as VaultEntry,
            this.poolOnNow(),
            r.identity.provider === "google" ? (this.vault?.hasGoogleAgy?.(r.identity.id) ?? false) : false,
          ),
            ...(this.renewalFailures.get(r.identity.id) === this.vaultEntries.get(r.identity.id)?.gen ? { renew_failed: true as const } : {}) } } : {}),
          ...(this.superseded(r) ? { vault_needs_import: true as const } : {}),
          ...(r.identity.provider === "codex" && !r.login.vault && codexFingerprint(r.login.dir, this.walkieHome) ? { fingerprint: codexFingerprint(r.login.dir, this.walkieHome) as string } : {}),
          ...(!r.identity.tokenLogin && resetClock.length ? { clock: [...resetClock] } : {}),
          ...(r.compute ? { compute: r.compute } : {}),
          ...(r.cloudUsage ? { cloud_usage: r.cloudUsage } : {}),
        };
      });
    const leases = this.leaseSummaries();
    const team = this.currentTeamPolicy();
    const snap = { at: this.clock(), accounts, ...(leases.length ? { leases } : {}), ...(team ? { team_policy: team } : {}) };
    const ok = AccountsSnapshot.safeParse(snap);
    if (ok.success) return ok.data;
    // A malformed entry (never expected) is dropped rather than published.
    const valid = accounts.filter((a) => AccountsSnapshot.shape.accounts.element.safeParse(a).success);
    this.log.warn("accounts_snapshot_invalid", { dropped: accounts.length - valid.length });
    return { at: snap.at, accounts: valid, ...(leases.length ? { leases } : {}), ...(team ? { team_policy: team } : {}) };
  }

  private publish(): void {
    try { this.onChange(this.snapshot()); } catch (err) { this.log.warn("accounts_publish_failed", { err: (err as Error).message }); }
  }

  // ---- persistence (local file; no tokens) ---------------------------------------

  /**
   * Loads accounts.json (rebuildable) and the reset ledger, reset-attempts.json (store.ts). Polling holds come from the
   * ledger, so a dropped account row keeps its Retry-After. The ledger blocks resets (until a person confirms) when it
   * cannot be read (the original stays in place, a copy is kept aside), when an attempt row cannot be read, when a
   * recovery marker says so, or when an unconfirmed `reset-attempts.json.corrupt-*` copy is left over.
   */
  private load(): void {
    const now = this.clock();
    let problem: Recovery | null = null;
    let rewrite = false;
    const lr = readLedgerFile(this.ledgerFile, now);
    if (lr.kind === "unreadable") {
      problem = { kept: lr.kept ?? LEDGER_FILE, at: now };
      rewrite = true; // the marker is written OVER the unreadable original; if that fails it is read again next start
      this.log.warn("accounts_reset_ledger_unreadable", { kept: lr.kept });
    } else if (lr.kind === "ok") {
      this.pendingHolds = new Map([...lr.ledger.holds].filter(([, h]) => h.not_before > now));
      this.keychainBlockedUntil = lr.ledger.keychainBlockedUntil > now ? lr.ledger.keychainBlockedUntil : 0;
      problem = lr.ledger.recovery;
      const bad = this.attempts.load(lr.ledger.attemptRows);
      if (bad) {
        problem = { kept: keepAside(this.ledgerFile, now) ?? LEDGER_FILE, at: now };
        this.log.warn("accounts_reset_ledger_rows_unreadable", { rows: bad, kept: problem.kept });
      }
    }
    const af = readAccountsFile(this.file, now);
    if (af) {
      if (af.badRecords) this.log.warn("accounts_file_rows_dropped", { rows: af.badRecords });
      this.kimiAliases = af.kimiAliases;
      if (lr.kind === "none" && af.legacyAttempts?.length) {
        // A RESET-2..4 build kept the ledger inside accounts.json: move it into its own file.
        rewrite = true;
        if (this.attempts.load(af.legacyAttempts)) problem = { kept: keepAside(this.file, now) ?? "accounts.json", at: now };
      }
      for (const row of af.records) {
        if (row.token_login && now - row.last_seen > TOKEN_LOGIN_TTL_MS) { rewrite = true; continue; }
        if (!row.vault && row.provider === "codex" && (row.dir.includes("/run/codex-lease") || row.dir.includes("\\run\\codex-lease"))) { rewrite = true; continue; }
        if (now - row.last_seen > RECORD_TTL_MS) continue;
        // A vault account's record is re-created from the vault (syncVault); only its last reading is kept (ACCOUNTS-2).
        // RESET-CLOCK-1: a file from before the clock (pre.5) seeds it from the saved reading's windows.
        const resetClock = row.clock !== undefined ? validClock(row.clock) : clockFromReading(row.reading);
        if (row.vault) {
          if (row.reading) this.savedVaultReadings.set(row.id, row.reading);
          if (row.gen !== undefined) this.savedVaultGenerations.set(row.id, row.gen);
          this.savedVaultClocks.set(row.id, resetClock);
          if (row.compute) this.savedVaultCompute.set(row.id, row.compute);
          if (row.cloud_usage) this.savedVaultCloudUsage.set(row.id, row.cloud_usage);
          continue;
        }
        this.records.set(row.id, this.withHold({
          identity: { provider: row.provider, id: row.id, label: row.label, plan: row.plan, ...(row.pending ? { pending: true } : {}), ...(row.token_login ? { tokenLogin: true } : {}) },
          login: { provider: row.provider, dir: row.dir, isDefault: row.is_default },
          agents: [], lastSeen: row.last_seen, reading: row.reading, ...(row.fingerprint ? { fingerprint: row.fingerprint } : {}), ...(row.fingerprint_scheme ? { scheme: row.fingerprint_scheme } : {}), ...(row.passive_blocked ? { passiveBlocked: true } : {}), nextAt: row.token_login ? NEVER : now, backoffMs: 0, skips: 0, resetClock,
          ...(row.compute ? { compute: row.compute } : {}),
          ...(row.cloud_usage ? { cloudUsage: row.cloud_usage } : {}),
        }, now));
      }
    } else if (existsSync(this.file)) {
      this.log.warn("accounts_file_unreadable", {});
    }
    const left = leftoverCorrupt(this.walkieHome);
    if (!problem && left.length) problem = { kept: left[left.length - 1] as string, at: now };
    this.ledgerProblem = problem;
    if (rewrite) this.save();
  }

  /**
   * Writes both files. accounts.json failing is logged; the returned value is whether the reset ledger was written
   * (a reset is refused before anything is sent when it was not).
   */
  private save(): boolean {
    const records: RecordRow[] = [...this.records.values()].map((r) => ({
      id: r.identity.id, provider: r.identity.provider, label: r.identity.label, plan: r.identity.plan,
      ...(r.identity.pending ? { pending: true } : {}), ...(r.identity.tokenLogin ? { token_login: true } : {}),
      ...(r.fingerprint && !r.login.vault ? { fingerprint: r.fingerprint, ...(r.scheme ? { fingerprint_scheme: r.scheme } : {}) } : {}),
      ...(r.login.vault && this.vaultEntries.get(r.identity.id) ? { gen: this.vaultEntries.get(r.identity.id)?.gen } : {}),
      dir: r.login.dir, is_default: r.login.isDefault, last_seen: r.lastSeen, reading: r.reading, ...(r.login.vault ? { vault: true } : {}),
      ...(r.passiveBlocked ? { passive_blocked: true } : {}),
      clock: [...r.resetClock],
      ...(r.compute ? { compute: r.compute } : {}),
      ...(r.cloudUsage ? { cloud_usage: r.cloudUsage } : {}),
    }));
    try {
      writeAccountsFile(this.file, records, this.kimiAliases);
    } catch (err) {
      this.log.warn("accounts_file_write_failed", { err: (err as Error).message });
    }
    const now = this.clock();
    const holds = new Map<string, HoldRow>([...this.pendingHolds].filter(([, h]) => h.not_before > now));
    for (const r of this.records.values()) {
      if ((r.notBefore ?? 0) > now) holds.set(r.identity.id, { not_before: r.notBefore as number, backoff_ms: r.backoffMs });
    }
    try {
      writeLedgerFile(this.ledgerFile, { attemptRows: this.attempts.toJSON(), holds, keychainBlockedUntil: this.keychainBlockedUntil, recovery: this.ledgerProblem });
      return true;
    } catch (err) {
      this.log.warn("accounts_reset_ledger_write_failed", { err: (err as Error).message });
      return false;
    }
  }
}

/**
 * The vault badge on the wire. COMPANY POOL: `company: true` while the team's pool is on and its person has not marked
 * it personal (this machine then lends it to every member's machines); `home_at` says which holder lends.
 */
export function vaultOf(e: VaultEntry, poolOn = false, googleAgyLeaseable = false): AccountVault {
  const poolEligible = e.provider === "claude" || e.provider === "codex" || (e.provider === "google" && googleAgyLeaseable);
  return {
    policy: e.policy, ...(e.policy === "shared" && e.share_with.length ? { share_with: e.share_with.slice(0, 16) } : {}),
    ...(/^[0-9a-f]{1,32}$/.test(e.gen) ? { gen: e.gen } : {}),
    ...(Number.isSafeInteger(e.created_at) && e.created_at > 0 ? { credential_at: e.created_at } : {}),
    ...(poolOn && !e.personal && poolEligible ? { company: true as const } : {}),
    ...(e.personal ? { personal: true as const } : {}),
    ...(Number.isSafeInteger(e.home_at) && e.home_at > 0 ? { home_at: e.home_at } : {}),
  };
}

/**
 * A session's mark (a limit it hit, a refused token) wins over a reading taken before it: the account shows exhausted
 * until the reset the provider named (or needs re-login). A newer reading replaces it.
 */
function withMark(u: UsageT | null, mark: ReturnType<typeof readMarks>[string] | undefined, now: number, gen?: string): UsageT | null {
  // As the selector sees it (round 1, Codex 9): a mark about another credential generation does not apply; a limit
  // mark yields to a newer reading; a refused-token mark only to a new credential.
  if (!markApplies(mark, gen)) return u;
  // Round 5: a model-scoped limit or a single (unconfirmed) refusal does not make the whole account look out; a limit
  // mark yields only to a reading taken well after it with room (hysteresis).
  if (!markExcludes(mark, null) || mark.model) return u;
  if (mark.state === "exhausted" && markLifted(mark, u)) return u;
  // RESET-CLOCK-1: a guessed reset (the provider named none) is not published as one: the account shows exhausted,
  // reset time not reported, while the mark lasts.
  const until = mark.until !== null && mark.until > now && !markGuessed(mark) ? mark.until : null;
  if (mark.state === "relogin") return { at: mark.at, state: "relogin", reason: "login_expired", source: "session", windows: u?.windows ?? [], until: null };
  return { at: mark.at, state: "exhausted", reason: "limit_reached", source: "session", windows: u?.windows ?? [], until, ...(until !== null ? { until_reported: true as const } : {}) };
}

/** A wrapped session's own reading when it is newer than the poller's (vault Codex homes have no passive reading). */
function newer(polled: UsageT | null, session: UsageT | undefined): UsageT | null {
  if (!session) return polled;
  if (!polled || polled.state === "unknown" || session.at > polled.at) return session;
  return polled;
}
