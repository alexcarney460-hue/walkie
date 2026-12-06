// Model-provider accounts (WALKIE-ACCOUNTS-1 phase 1, watch-only). Each daemon records which Claude / Codex / Kimi /
// Grok account its running agent sessions use and how much of each usage window is left, and shares a summary with
// the team as an optional `accounts` field on the peer `vv` answer (PROTOCOL §3 "Accounts"), the same way machine
// stats ride there: no event kind is added (v0.1.3 peers would reject one), nothing is written to the event log, and
// daemons without accounts neither send the field nor read it (zod objects strip unknown keys).
//
// Only numbers, enums and controlled labels travel: never a token, a full email, a path or a raw provider string.
import { z } from "zod";
import type { TeamPolicy } from "./pool-rules.ts";

export const LEGACY_PROVIDERS = ["claude", "codex", "kimi", "grok"] as const;
export const CLOUD_PROVIDERS = ["kaggle", "modal"] as const;
export const PROVIDERS = ["claude", "codex", "kimi", "grok", "google", "kaggle", "modal"] as const;
export const AccountProvider = z.enum(PROVIDERS);
export type AccountProvider = z.infer<typeof AccountProvider>;

export const GOOGLE_ACCELERATORS = ["NONE", "T4", "L4", "G4", "A100", "H100", "V5E1", "V6E1"] as const;
export const GoogleAccelerator = z.enum(GOOGLE_ACCELERATORS);
export type GoogleAccelerator = z.infer<typeof GoogleAccelerator>;

export const CLOUD_ACCELERATORS = [
  "CPU", "GPU", "T4", "P100", "L4", "A10G", "L40S", "A100", "H100", "H200", "B200", "TPU",
] as const;
export const CloudAccelerator = z.enum(CLOUD_ACCELERATORS);
export type CloudAccelerator = z.infer<typeof CloudAccelerator>;

/**
 * Compute bundled with a provider account (Google Colab CCUs & GPU/TPU VMs). Strictly numbers and enums:
 * never a token, endpoint ID, proxy URL or raw provider string. Additive on AccountSummary / PeerVv.google_accounts.
 */
export const AccountCompute = z.object({
  ccu_balance: z.number().min(0).max(10_000_000),
  burn_per_hour: z.number().min(0).max(100_000),
  active_vms: z.number().int().min(0).max(64),
  eligible_gpus: z.array(GoogleAccelerator).max(16),
  eligible_tpus: z.array(GoogleAccelerator).max(16),
  active_accelerators: z.array(GoogleAccelerator).max(64).optional().catch(undefined),
});
export type AccountCompute = z.infer<typeof AccountCompute>;

/**
 * Cloud GPU/compute usage for Kaggle and Modal accounts. Strictly numbers and accelerator enums:
 * never a token, workspace ID, kernel slug, app name, or raw provider string. Additive on
 * AccountSummary / PeerVv.cloud_accounts (never sent inside legacy `accounts` or `google_accounts`).
 */
export const CloudUsage = z.object({
  /** Running Kaggle kernel sessions or live Modal containers right now. */
  active_jobs: z.number().int().min(0).max(512),
  /** Normalized active/recent accelerator types (e.g. ["H200"], ["T4"]). */
  accelerators: z.array(CloudAccelerator).max(16).optional().catch(undefined),
  /** Kaggle weekly GPU hours used / allowed. */
  gpu_used_h: z.number().min(0).max(10_000).optional().catch(undefined),
  gpu_limit_h: z.number().min(0).max(10_000).optional().catch(undefined),
  /** Kaggle weekly TPU hours used / allowed. */
  tpu_used_h: z.number().min(0).max(10_000).optional().catch(undefined),
  tpu_limit_h: z.number().min(0).max(10_000).optional().catch(undefined),
  /** Modal current billing-cycle metered spend, credits applied, net billed USD, and optional credit cap. */
  metered_usd: z.number().min(0).max(10_000_000).optional().catch(undefined),
  credits_used_usd: z.number().min(0).max(10_000_000).optional().catch(undefined),
  billed_usd: z.number().min(0).max(10_000_000).optional().catch(undefined),
  credit_limit_usd: z.number().min(0).max(10_000_000).optional().catch(undefined),
});
export type CloudUsage = z.infer<typeof CloudUsage>;

/** session = the rolling 5-hour window; weekly = the 7-day window; weekly_model = a 7-day window for one model. */
export const WindowKind = z.enum(["session", "weekly", "weekly_model", "other"]);
export type WindowKind = z.infer<typeof WindowKind>;

/** ok = a reading; unknown = no reading (see reason); exhausted = a limit is hit; relogin = the login must be renewed. */
export const UsageState = z.enum(["ok", "unknown", "exhausted", "relogin"]);
export type UsageState = z.infer<typeof UsageState>;

export const UsageReason = z.enum([
  "no_usage_api", "token_expiring", "no_token", "keychain_unavailable", "api_key_login", "http_error", "rate_limited",
  "login_expired", "limit_reached", "identity_pending", "not_polled", "token_login", "reading_now",
]);
export type UsageReason = z.infer<typeof UsageReason>;

export const UsageSource = z.enum(["api", "session", "log", "none"]);
export type UsageSource = z.infer<typeof UsageSource>;

export const MAX_ACCOUNTS_PER_NODE = 64;
/** Wire limit for pre-upgrade peers (`v0.2.0-pre.16`..`pre.21`) whose PeerVv.accounts enforces max 16. */
export const MAX_PEER_ACCOUNTS_PER_NODE = 16;
export const MAX_WINDOWS = 6;
export const MAX_ACCOUNT_AGENTS = 32;
/** Unix ms far beyond any real reset (year ~3084); keeps a peer from sending absurd numbers. */
const MAX_TS = 2 ** 45;

// Labels are CONTROLLED, not free text (ACCOUNTS-FIX-1, Codex 6 / Codex 1): an account label is a masked email or
// one of the fixed provider labels, a plan is a known plan word, a model scope is a capitalised model name with an
// optional version. So a full email, a secret or an instruction cannot be published, and a peer cannot send one.
/** maskEmail's output: at most two characters of the local part and of the domain, then the TLD. */
export const MASKED_EMAIL_RE = /^[A-Za-z0-9]{1,2}\*\*\*@[A-Za-z0-9]{1,2}\*\*\*(?:\.[A-Za-z]{1,6})?$/;
/** maskHandle's output for providers that expose a username/workspace instead of email (e.g. "ma***99"). */
export const MASKED_HANDLE_RE = /^[A-Za-z0-9]{1,2}\*\*\*(?:[A-Za-z0-9]{1,2})?$/;
/** The labels used when there is no email (Token login: a session on an environment token, account unknown). */
export const PROVIDER_LABELS = [
  "Claude account", "ChatGPT account", "Kimi account", "Grok account", "Google account",
  "Kaggle account", "Modal account", "Token login",
] as const;
export const PLAN_RE = /^(?:Free|Starter|Go|Plus|Pro|Pro\+|Ultra|AI Pro|AI Ultra|Max|Max [0-9]{1,3}x|Team|Business|Enterprise|Edu)$/;
export const MODEL_SCOPE_RE = /^[A-Z][A-Za-z]{1,15}(?: [0-9]{1,2}(?:\.[0-9]{1,2})?)?$/;
const FIXED_LABELS: ReadonlySet<string> = new Set(PROVIDER_LABELS);

export function isAccountLabel(v: string): boolean {
  return v.length <= 48 && (MASKED_EMAIL_RE.test(v) || MASKED_HANDLE_RE.test(v) || FIXED_LABELS.has(v));
}

const AccountLabel = z.string().max(48).refine(isAccountLabel, "masked email, masked handle, or provider label");
const PlanLabel = z.string().max(24).regex(PLAN_RE);
const ModelScope = z.string().max(24).regex(MODEL_SCOPE_RE);
const Ts = z.number().int().nonnegative().max(MAX_TS);

export const AccountId = z.string().regex(/^[0-9a-f]{24}$/);
/** The agent names that use an account on that machine (same rule as schemas.ts AgentName). */
const AgentRef = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/);

export const AccountWindow = z.object({
  kind: WindowKind,
  /** Share of the window used, 0–100. The dashboard shows what is LEFT (100 − used). */
  used_pct: z.number().min(0).max(100),
  resets_at: Ts.nullable(),
  /** The window's length in seconds when the provider says it (Codex, Kimi); null otherwise. */
  window_s: z.number().int().positive().max(90 * 86_400).nullable(),
  /** weekly_model: the model's display name ("Opus"); null for the others. */
  scope: ModelScope.nullable(),
});
export type AccountWindow = z.infer<typeof AccountWindow>;

/**
 * Limit resets the provider says the account holds (ACCOUNTS-RESET-1). Absent: the provider does not report resets
 * to Sqwakie (Claude serves its count to claude.ai only; Kimi and Grok have none). Only two small integers travel.
 */
export const AccountResets = z.object({
  /** Resets available to use. */
  available: z.number().int().min(0).max(99),
  /** Of those, how many the provider says would apply right now (Codex); null when it does not say. */
  applicable: z.number().int().min(0).max(99).nullable(),
});
export type AccountResets = z.infer<typeof AccountResets>;

export const AccountUsage = z.object({
  /** When this reading was taken (the reporting node's clock; on views, the viewer's). */
  at: Ts,
  state: UsageState,
  reason: UsageReason.nullable(),
  /** A failed check after this successful reading; its original time and windows remain intact. */
  check_reason: UsageReason.optional().catch(undefined),
  /** The service returned a non-JSON page; additive so older peers still accept this reading. */
  error_page: z.literal(true).optional().catch(undefined),
  source: UsageSource,
  windows: z.array(AccountWindow).max(MAX_WINDOWS),
  /** exhausted: when the limit lifts, if known. */
  until: Ts.nullable(),
  /**
   * RESET-CLOCK-1 (additive; pre.7 RC): `until` is a time the provider named (true). Absent on readings from older
   * peers, whose CLI-log `until` of exactly its time + 60 min was a placeholder (accounts-format usageUntil).
   */
  until_reported: z.literal(true).optional().catch(undefined),
  /** Limit resets on the account, when the provider reports them (optional: pre-RESET-1 peers omit it). */
  resets: AccountResets.optional(),
  /**
   * WALK-201 round 8: for an account that is both this machine's own login and a vault entry, which credential the
   * meter was read with ("direct": the machine's own login, "vault": the vault copy). Additive; older peers omit it.
   */
  via: z.enum(["direct", "vault"]).optional().catch(undefined),
});
export type AccountUsage = z.infer<typeof AccountUsage>;

/**
 * RESET-CLOCK-1: where a remembered reset time came from. api = a usage-meter read; session = a CLI's session file or
 * a wrapped session's own reading; log = a CLI log; message = a provider's "limit reached, resets …" message.
 */
export const ClockSource = z.enum(["api", "session", "log", "message"]);
export type ClockSource = z.infer<typeof ClockSource>;

/**
 * RESET-CLOCK-1: the last reset time a provider reported for one window of an account, kept after the reading that
 * carried it goes stale or fails, across restarts, so the countdown runs without asking again. resets_at null = the
 * provider did not say (shown as unknown, never guessed). Only numbers and enums; never a token.
 */
export const ResetClock = z.object({
  kind: WindowKind,
  scope: ModelScope.nullable(),
  window_s: z.number().int().positive().max(90 * 86_400).nullable(),
  resets_at: Ts.nullable(),
  /** When it was reported (the reading's time, or the limit message's). */
  observed_at: Ts,
  /** The window was used up (or a limit named it) when observed: its reset should make the account usable again. */
  exhausted: z.boolean(),
  source: ClockSource,
});
export type ResetClock = z.infer<typeof ResetClock>;
/** Remembered windows per account (the session, weekly and a few model windows). */
export const MAX_CLOCK = 8;

/**
 * ACCOUNTS-2: the account is in this machine's vault, so `walkie claude` / `walkie codex` can switch to it. `policy`
 * says who else may have it handed out (local = nobody; own = the owner's other machines; shared = also the listed
 * teammates). Old peers strip the field.
 */
export const VAULT_POLICIES = ["local", "own", "shared"] as const;
const HandleRef = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/);
export const AccountVault = z.object({
  policy: z.enum(VAULT_POLICIES),
  share_with: z.array(HandleRef).max(16).optional(),
  /**
   * An opaque credential generation (random, new on every add): a mark a borrower learned about this credential is
   * dropped once the owner replaces it (round 2, Codex 8). Not a secret.
   */
  gen: z.string().regex(/^[0-9a-f]{1,32}$/).optional(),
  /** When this vault credential was added; orders different generations across machines. Older peers omit it. */
  credential_at: Ts.optional().catch(undefined),
  /**
   * COMPANY POOL (additive): this machine lends the login to every member's machines right now (the team's pool is on
   * and its person has not marked it personal). Its `policy` is unchanged (released peers read that).
   */
  company: z.literal(true).optional().catch(undefined),
  /** COMPANY POOL (additive): its person keeps it out of the pool (`walkie accounts personal`). */
  personal: z.literal(true).optional().catch(undefined),
  /** The holder's most recent renewal of this credential failed. */
  renew_failed: z.literal(true).optional().catch(undefined),
  /**
   * COMPANY POOL (additive): since when this machine is the account's home (the machine borrowers lease it from):
   * when it was added, or when its person promoted this machine's own login of it. The newest online one lends.
   */
  home_at: Ts.optional().catch(undefined),
});
export type AccountVault = z.infer<typeof AccountVault>;


/**
 * COMPANY POOL: the team's pool setting, set by an owner (`walkie accounts pool on|off`): company = on (every vault
 * login not marked personal is lent to every member's machines); per-account = off (the default, and when unknown).
 */
export const TEAM_POLICIES = ["company", "per-account"] as const satisfies readonly TeamPolicy[];
export { DEFAULT_TEAM_POLICY, type TeamPolicy } from "./pool-rules.ts";
export const TeamPolicyAd = z.object({ policy: z.enum(TEAM_POLICIES), at: Ts });
export type TeamPolicyAd = z.infer<typeof TeamPolicyAd>;

export const AccountSummary = z.object({
  /** sha256(provider | stable provider ids), first 24 hex: the same account on two machines has the same id. */
  id: AccountId,
  provider: AccountProvider,
  /** Masked email ("al***@gm***.com") or a provider label (PROVIDER_LABELS). */
  label: AccountLabel,
  plan: PlanLabel.nullable(),
  /** Agents on that machine using the account right now. */
  agents: z.array(AgentRef).max(MAX_ACCOUNT_AGENTS),
  usage: AccountUsage.nullable(),
  /** Last time a session was seen using it (reporting node's clock). */
  last_seen: Ts,
  vault: AccountVault.optional(),
  /** A newer direct login of this account supersedes the stored Codex vault copy. */
  vault_needs_import: z.boolean().optional(),
  /** Digest of the Codex refresh token, for detecting copied logins on another machine; never the token. */
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /**
   * RESET-CLOCK-1: the remembered reset times (reporting node's clock). Optional and additive: pre-RESET-CLOCK peers
   * strip it (zod objects drop unknown keys); a malformed list is dropped on its own, never the snapshot.
   */
  clock: z.array(ResetClock).max(MAX_CLOCK).optional().catch(undefined),
  /** Bundled account compute summary (Google Colab CCUs & active VMs). Numbers and enums only. */
  compute: AccountCompute.optional().catch(undefined),
  /** Cloud GPU/compute usage summary (Kaggle weekly GPU/TPU hours, Modal spend/credits & active jobs). */
  cloud_usage: CloudUsage.optional().catch(undefined),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

export const MAX_LEASES_PER_NODE = 64;

/**
 * ACCOUNTS-2: one wrapped session (`walkie claude` / `walkie codex`, or `walkie accounts exec`) on the reporting
 * machine and the account it runs on. `owner` is set when the account is another member's (a hand-out).
 */
export const AccountLease = z.object({
  account: AccountId,
  provider: z.enum(["claude", "codex", "kimi", "google"]),
  agent: AgentRef.optional(),
  since: Ts,
  owner: HandleRef.optional(),
  /** The owner-issued hand-out this session runs on (round 2, Codex 7): only a lease naming a live grant counts. */
  grant: z.string().regex(/^[0-9a-f]{16}$/).optional(),
});
export type AccountLease = z.infer<typeof AccountLease>;

export const AccountsSnapshot = z.object({
  at: Ts,
  accounts: z.array(AccountSummary).max(MAX_ACCOUNTS_PER_NODE),
  /** Old daemons neither send nor read it; a malformed list is dropped on its own. */
  leases: z.array(AccountLease).max(MAX_LEASES_PER_NODE).optional().catch(undefined),
  /**
   * COMPANY POOL (additive): the team accounts policy this machine's person set (only an owner's setting counts; the
   * newest wins). Absent = never set here.
   */
  team_policy: TeamPolicyAd.optional().catch(undefined),
});
export type AccountsSnapshot = z.infer<typeof AccountsSnapshot>;

const LEGACY_SET: ReadonlySet<string> = new Set(LEGACY_PROVIDERS);
const CLOUD_SET: ReadonlySet<string> = new Set(CLOUD_PROVIDERS);
/** Pre-cloud (`v0.2.0-pre.25` and earlier) validators for `PeerVv.accounts` and `PeerVv.google_accounts`. */
const PRE_CLOUD_PLAN_RE = /^(?:Free|Go|Plus|Pro|Pro\+|Ultra|AI Pro|AI Ultra|Max|Max [0-9]{1,3}x|Team|Business|Enterprise|Edu)$/;
const PRE_CLOUD_SCOPE_RE = /^[A-Z][a-z]{1,15}(?: [0-9]{1,2}(?:\.[0-9]{1,2})?)?$/;
const PRE_CLOUD_FIXED_LABELS: ReadonlySet<string> = new Set([
  "Claude account", "ChatGPT account", "Kimi account", "Grok account", "Google account", "Token login",
]);

function preCloudLabel(provider: AccountProvider, label: string): string {
  if (MASKED_EMAIL_RE.test(label) || PRE_CLOUD_FIXED_LABELS.has(label)) return label;
  if (provider === "claude") return "Claude account";
  if (provider === "codex") return "ChatGPT account";
  if (provider === "kimi") return "Kimi account";
  if (provider === "grok") return "Grok account";
  return "Google account";
}

function sanitizePreCloudSummary(a: AccountSummary): AccountSummary {
  const plan = a.plan && PRE_CLOUD_PLAN_RE.test(a.plan) ? a.plan : null;
  const label = preCloudLabel(a.provider, a.label);
  const usage = a.usage
    ? {
        ...a.usage,
        windows: a.usage.windows.map((w) => ({
          ...w,
          scope: w.scope && PRE_CLOUD_SCOPE_RE.test(w.scope) ? w.scope : null,
        })),
      }
    : null;
  const clock = a.clock?.map((c) => ({
    ...c,
    scope: c.scope && PRE_CLOUD_SCOPE_RE.test(c.scope) ? c.scope : null,
  }));
  return { ...a, label, plan, usage, ...(clock ? { clock } : {}) };
}

/**
 * Splits a machine's AccountsSnapshot for `/peer/v1/vv` so pre-Google peers (`v0.2.0-pre.19`..`pre.21`) keep
 * accepting `accounts`, pre-cloud peers (`v0.2.0-pre.22`..`pre.25`) keep accepting `accounts` + `google_accounts`,
 * and upgraded peers merge the additive `cloud_accounts` (Kaggle / Modal) snapshot too.
 */
export function splitAccountsSnapshotForPeer(snap: AccountsSnapshot | null): {
  accounts?: AccountsSnapshot;
  google_accounts?: AccountsSnapshot;
  cloud_accounts?: AccountsSnapshot;
} {
  if (!snap) return {};
  const legacyAccounts = snap.accounts
    .filter((a) => LEGACY_SET.has(a.provider))
    .slice(0, MAX_PEER_ACCOUNTS_PER_NODE)
    .map(({ compute: _compute, cloud_usage: _cloud, ...rest }) => sanitizePreCloudSummary(rest));
  const googleAccounts = snap.accounts
    .filter((a) => a.provider === "google")
    .slice(0, MAX_PEER_ACCOUNTS_PER_NODE)
    .map(({ cloud_usage: _cloud, ...rest }) => sanitizePreCloudSummary(rest));
  const cloudAccounts = snap.accounts
    .filter((a) => CLOUD_SET.has(a.provider))
    .slice(0, MAX_PEER_ACCOUNTS_PER_NODE)
    .map(({ compute: _compute, ...rest }) => rest);
  const legacyLeases = (snap.leases ?? []).filter((l) => l.provider !== "google");
  const googleLeases = (snap.leases ?? []).filter((l) => l.provider === "google");
  const hasLegacyPayload = legacyAccounts.length > 0 || legacyLeases.length > 0 || !!snap.team_policy
    || (googleAccounts.length === 0 && googleLeases.length === 0 && cloudAccounts.length === 0);
  return {
    ...(hasLegacyPayload ? {
      accounts: {
        at: snap.at,
        accounts: legacyAccounts,
        ...(legacyLeases.length ? { leases: legacyLeases } : {}),
        ...(snap.team_policy ? { team_policy: snap.team_policy } : {}),
      },
    } : {}),
    ...(googleAccounts.length > 0 || googleLeases.length > 0 ? {
      google_accounts: {
        at: snap.at,
        accounts: googleAccounts,
        ...(googleLeases.length ? { leases: googleLeases } : {}),
      },
    } : {}),
    ...(cloudAccounts.length > 0 ? {
      cloud_accounts: {
        at: snap.at,
        accounts: cloudAccounts,
      },
    } : {}),
  };
}

/** One machine that has an account (an account can be logged in on several of its owner's machines). */
export interface AccountMachineView {
  node_id: string; hostname: string; handle: string; online: boolean; self: boolean; agents: string[];
  /** Last contact when this machine is offline, on the viewer's clock. */
  offline_since?: number;
  /** The reading THIS machine reported (on this node's clock), or null. An agent's chip uses it unless the same owner's machine has a newer measurement and this reading is measured or rate-limited. */
  usage: AccountUsage | null;
  /** ACCOUNTS-2: this machine holds the account in its vault. */
  vault?: AccountVault;
  vault_needs_import?: boolean;
  fingerprint?: string;
  /** RESET-CLOCK-1: the reset times this machine remembers (on this node's clock). */
  clock?: ResetClock[];
  /** Bundled account compute summary reported by this machine (Google Colab CCUs & active VMs). */
  compute?: AccountCompute;
  /** Cloud GPU/compute usage reported by this machine (Kaggle / Modal). */
  cloud_usage?: CloudUsage;
}

/** ACCOUNTS-2: a wrapped session on some machine running on this account. */
export interface AccountLeaseView {
  handle: string; hostname: string; node_id: string; agent: string | null; since: number;
  /**
   * Backed by something checkable (round 1, Codex 7): the account owner's own machine, or a hand-out this daemon (the
   * owner's) granted to that machine. Anything else is a member's claim: shown, never used for scheduling.
   */
  verified?: boolean;
}

/**
 * GET /v1/accounts: one entry per (owner, account id). Readings are kept per reporting machine and never cross
 * members (ACCOUNTS-FIX-1, Codex 3 / Opus 1): another member's daemon reporting the same id is an unverified claim,
 * listed as its own entry and named in `claimed_by`, never allowed to overwrite the owner's reading.
 */
export interface AccountView {
  /** Unique per entry: "<owner handle>:<account id>". */
  key: string;
  id: string;
  provider: AccountProvider;
  label: string;
  plan: string | null;
  /** The member whose machines report this entry (one handle). */
  owners: string[];
  /** Other members whose machines report the same account id (unverified; each is its own entry). */
  claimed_by: string[];
  machines: AccountMachineView[];
  /** The freshest reading among the owner's machines, `at` and reset times on this node's clock. */
  usage: AccountUsage | null;
  /** The machine that took that reading. */
  usage_host: string | null;
  /** Stable machine identity for the reading (hostnames may collide across members). */
  usage_node_id?: string | null;
  last_seen: number;
  /** ACCOUNTS-2: the owner's machines that hold it in a vault (switchable), with their policy. */
  vault?: AccountVault | null;
  /** ACCOUNTS-2: wrapped sessions running on it, team-wide (on any member's machine). */
  leases?: AccountLeaseView[];
  /**
   * RESET-CLOCK-1: the newest remembered reset time per window across the owner's machines, on this node's clock. The
   * dashboard and `walkie accounts` count down from it on their own.
   */
  clock?: ResetClock[];
  /** Bundled account compute summary from the freshest reporting machine (Google Colab CCUs & active VMs). */
  compute?: AccountCompute;
  /** Cloud GPU/compute usage from the freshest reporting machine (Kaggle / Modal). */
  cloud_usage?: CloudUsage;
}

/** What a reset attempt came to. Only "reset" spent one for sure; "unconfirmed" may have. */
export type ResetOutcome =
  | "reset" // a reset was used; the limits are refilled
  | "already_used" // this attempt's reset had gone through earlier (a retry after an unconfirmed try): nothing MORE used
  | "not_needed" // Codex: the usage does not need a reset right now; nothing was used
  | "none" // no reset is available; nothing was used
  | "login_changed" // the login on this machine is not the confirmed account any more; nothing was used
  | "unverified" // Codex did not say which account it is signed in as; nothing was used (fail closed)
  | "busy" // another attempt on this account is running; nothing more was used
  | "check_usage" // an earlier try may have gone through: usage must be re-read before trying again; nothing sent
  | "dismissed" // a person marked an unconfirmed attempt as checked (RESET-4); nothing was sent
  | "unconfirmed" // the use was sent but its answer did not arrive: it may have gone through
  | "failed"; // the attempt failed before anything was sent; nothing was used

/** Why a "failed" attempt failed (nothing was sent in any of these). */
export type ResetFailure = "codex_missing" | "not_signed_in" | "unreachable" | "refused" | "not_saved";

/** POST /v1/accounts/reset's answer (ACCOUNTS-RESET-1/2). */
export interface ResetResult {
  outcome: ResetOutcome;
  /** Resets left afterwards, when known. */
  left: number | null;
  failure?: ResetFailure;
}

/**
 * POST /v1/accounts/reset/prepare's answer: the attempt the confirmation sheet is about to confirm, minted and bound
 * by the daemon (RESET-2). `earlier` is set while an earlier try on this account is unconfirmed: the same id comes back
 * (never a new one) and `reread` says whether usage was read again after that try.
 */
export interface ResetAttemptView {
  id: string;
  account: string;
  earlier: { tried_at: number; reread: boolean } | null;
  /** The daemon stopped during this attempt's last try before anything was sent to Codex: nothing was used. */
  interrupted?: boolean;
}
