// walkie accounts add|remove|policy|vault|pick|exec|shims (ACCOUNTS-2): the vault of logins the switcher moves
// sessions between. Adding, removing and changing who may use a login are for a person at a terminal (agents are
// refused); picking and running a command on the picked account (`exec`) are for scripts and agents too.
import { remoteRunToken } from "../../client/remote-run.ts";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { z } from "zod";
import { identifyCodex } from "../../accounts/adapters/codex.ts";
import { kimiCredentialsPath } from "../../accounts/adapters/kimi.ts";
import { credHasColabScope, localColabTokenPath, resolveGoogleAccessToken } from "../../accounts/adapters/google.ts";
import { introspectKaggleToken, localKaggleAccessTokenPath, localKaggleJsonPath, parseKaggleTokenInput } from "../../accounts/adapters/kaggle.ts";
import { defaultModalRunner, fetchModalTokenInfo, localModalEnvPath, localModalTomlPath, parseModalCredentialInput, readModalVaultMeta, type ModalRunner } from "../../accounts/adapters/modal.ts";
import { activeLeases, clearSessionReading, markKey, releaseLease, writeLease, writeMark } from "../../accounts/leases.ts";
import { accountId, maskEmail, maskHandle } from "../../accounts/mask.ts";
import { nextFreeOf, selectOwnFirst, type Candidate, type Ranked, type SelectableProvider, type SelectOptions } from "../../accounts/select.ts";
import { abandonPendingCodexHome, codexBaseHome, finalCodexHome, pendingCodexHome, removeCodexHome, replaceCodexHome } from "../../accounts/vault/codex-home.ts";
import { finalKimiHome, kimiBaseHome, pendingKimiHome, removeKimiHome } from "../../accounts/vault/kimi-home.ts";
import { finalGoogleHome, findColabOAuthClientConfig, pendingGoogleHome, removeGoogleHome, writeGoogleAgyVaultFiles, writeGoogleVaultFiles } from "../../accounts/vault/google-home.ts";
import { finalCloudHome, pendingCloudHome, removeCloudHome, writeCloudVaultFiles } from "../../accounts/vault/cloud-home.ts";
import { postUsageJson, USAGE_URLS, type FetchLike } from "../../accounts/http.ts";
import { googleAgyExpiry, parseGoogleAgyToken, readLocalAgyToken, renewGoogleAgyToken } from "../../accounts/vault/google-access.ts";
import { buildColabOAuthUrl, exchangeColabOAuthCode, fetchColabCcuInfo, fetchGoogleUserInfo, type GoogleOAuthCredential } from "../../daemon/compute/google-client.ts";
import { formatCcu } from "../../protocol/google-compute.ts";
import { homedir } from "node:os";
import { discardFailedVaultHome, secureVaultHomeAfterLogin, verifyPrivateVaultHome } from "../../accounts/vault/vault-path.ts";
import { POLICIES, Vault, walkieHomeDir, type Policy, type VaultEntry, type VaultProvider } from "../../accounts/vault/vault.ts";
import { PLAN_RE } from "../../protocol/accounts.ts";
import { unswitchedSessions, type UnswitchedSession } from "../../protocol/accounts-format.ts";
import { WalkieClient } from "../../client/index.ts";
import { defaultSource } from "../../switch/accounts.ts";
import { installShims, profileFile, realCli, shimsFirst, uninstallShims } from "../../switch/shims.ts";
import { recordTrusted, sameObjects, trustedRecipient } from "../../switch/trusted.ts";
import { credentialEnv, EXIT_ALL_EXHAUSTED, exhaustedLine, proxyAllowed } from "../../switch/wrapper.ts";
import { personalCommand, poolCommand, promoteCommand, splitCommand } from "./accounts-pool.ts";
import { leaseLimit } from "./lease-limit.ts";
import { absTime } from "../../protocol/accounts-format.ts";
import { planCodexArgv, routingOverride } from "../../switch/codex-routing.ts";
import { agentSignals, type ProcRow } from "../agent-detect.ts";
import { agentAdminOn, auditLocal } from "../admin-gate.ts";
import { AGENT_ADMIN_OFF } from "../../daemon/admin/gate.ts";
import { codexFingerprint, importClaudeLogin, type ClaudeImport } from "../../accounts/vault/import.ts";
import { importTracked, type RemoteFingerprint } from "../../accounts/vault/import.ts";
import { readAccountsFile } from "../../accounts/store.ts";
import { saveConfigField } from "../../daemon/config.ts";
import { bool, need, str, UsageError } from "../args.ts";
import { EXIT, readStdin, type Ctx } from "../context.ts";
import { c, pad, safeTerm } from "../format.ts";
import { openTty, type Tty } from "../tty.ts";

function provider(s: string | undefined): SelectableProvider {
  if (s === "claude" || s === "codex" || s === "google") return s;
  if (s === "agy" || s === "gemini") return "google";
  throw new UsageError("provider must be claude, codex, or google (alias: agy)");
}

function addProvider(s: string | undefined): { prov: VaultProvider; forceAgy: boolean } {
  if (s === "agy") return { prov: "google", forceAgy: true };
  if (s === "kimi" || s === "google" || s === "kaggle" || s === "modal") return { prov: s, forceAgy: false };
  if (s === "claude" || s === "codex") return { prov: s, forceAgy: false };
  throw new UsageError("provider must be claude, codex, kimi, google, agy, kaggle, or modal");
}

/**
 * Who confirms a vault change (AGENT-ADMIN-1). A person at a terminal answers the command's own questions there. An
 * agent (`--for-agent`, an agent runtime's environment marker, or an agent runtime among the ancestor processes:
 * agent-detect.ts), or anything without a terminal, is this machine's person's agent: while agent admin is on it goes
 * ahead with what it gave (a token on stdin, --account/--email, the policy) and every yes/no is yes; with agent admin
 * off it is refused. `o` is for tests (an environment and a process table instead of this process's).
 */
export function person(
  ctx: Pick<Ctx, "args"> & Partial<Pick<Ctx, "agentSignals">>, what: string,
  o: { env?: NodeJS.ProcessEnv; table?: () => ReadonlyMap<number, ProcRow> | null; home?: string } = {},
): Tty {
  // CODEX_HOME alone is a person's own setting (a shell export), not an agent session's marker.
  const { CODEX_HOME: _home, ...env } = o.env ?? process.env;
  const signals = !o.env && !o.table && ctx.agentSignals ? ctx.agentSignals()
    : agentSignals({ forAgentFlag: ctx.args.flags.get("for-agent") === true, env, ...(o.table ? { table: o.table } : {}) });
  const tty = signals.marker ? null : openTty();
  if (tty) return tty;
  if (!agentAdminOn(o.home)) {
    throw new UsageError(`${what}: agents can't change the vault here, ${AGENT_ADMIN_OFF}`);
  }
  return AGENT_TTY;
}

/** The answers an agent gives: yes to every confirmation, the default (Enter) to every other question. */
export const AGENT_TTY: Tty = {
  ask: async (q) => (/\[y\/N\]\s*$/.test(q) ? "y" : ""),
  secret: async () => { throw new UsageError("no terminal to type a token in: pipe it on stdin, or leave stdin empty to import this machine's Claude login"); },
  close: () => undefined,
};

/** person() plus the audit line of an agent's change (the vault never reaches the daemon otherwise). */
async function admitted(ctx: Ctx, what: string): Promise<Tty> {
  const tty = person(ctx, what);
  if (tty === AGENT_TTY) await auditLocal(ctx, `${what}${ctx.args.pos.length > 1 ? ` ${ctx.args.pos.slice(1).join(" ")}` : ""}`.slice(0, 300));
  return tty;
}

async function confirm(tty: Tty, q: string): Promise<boolean> {
  return /^y(es)?$/i.test((await tty.ask(`${q} [y/N] `)).trim());
}

const Recorded = z.object({ records: z.array(z.object({ id: z.string(), provider: z.string(), label: z.string(), plan: z.string().nullable(), token_login: z.boolean().optional(), vault: z.boolean().optional() }).passthrough()) }).passthrough();

/** Claude accounts phase 1 recorded on this machine (a setup-token can be linked to one of them). */
function recordedClaude(walkieHome: string): { id: string; label: string; plan: string | null }[] {
  try {
    const p = Recorded.safeParse(JSON.parse(readFileSync(join(walkieHome, "accounts.json"), "utf8")));
    return p.success ? p.data.records.filter((r) => r.provider === "claude" && !r.token_login && !r.vault).map((r) => ({ id: r.id, label: r.label, plan: r.plan })) : [];
  } catch {
    return [];
  }
}

function findEntry(vault: Vault, ref: string): VaultEntry {
  const list = vault.list();
  const hits = list.filter((e) => e.id === ref || (ref.length >= 6 && e.id.startsWith(ref)) || e.label === ref);
  if (hits.length === 1) return hits[0] as VaultEntry;
  if (!hits.length) throw new UsageError(`no vault account matches "${ref}" (see: walkie accounts vault)`);
  throw new UsageError(`"${ref}" matches ${hits.length} accounts; use more of the id`);
}

// ---- add ---------------------------------------------------------------------------------

/** The token: typed (hidden) at the terminal, or piped on stdin (`… | walkie accounts add claude`). */
/**
 * Piped stdin, or "" when nothing arrives within `ms` (an agent's tool runner may leave stdin open and silent: the
 * import then runs instead of waiting forever) or stdin is a terminal.
 */
export async function stdinWithin(ms = 2_000): Promise<string> {
  if (process.stdin.isTTY) return "";
  return Promise.race([readStdin(), Bun.sleep(ms).then(() => "")]);
}

export function tokenReader(
  tty: Tty, importer: () => Promise<ClaudeImport> = importClaudeLogin, note: (s: string) => void = () => undefined,
  piped: () => Promise<string> = stdinWithin,
): () => Promise<string> {
  return async () => {
    // A person's pipe is waited for (`claude setup-token | walkie accounts add claude` takes a browser sign-in first);
    // an agent's stdin only briefly.
    const typed = (tty === AGENT_TTY ? await piped()
      : process.stdin.isTTY ? await tty.secret("Paste the token `claude setup-token` printed (input hidden, Enter imports this machine's login): ")
      : await readStdin()).trim();
    if (typed) return typed;
    // Nothing pasted or piped: this machine's existing Claude login, when it is a long-lived token (AGENT-ADMIN-1).
    const imported = await importer();
    if ("why" in imported) throw new UsageError(`no token given, and ${imported.why}. Pipe a setup-token on stdin: claude setup-token, then … | walkie accounts add claude`);
    note(`imported ${imported.source}`);
    return imported.token;
  };
}

export async function addClaude(ctx: Ctx, vault: Vault, tty: Tty, walkieHome: string, readToken = tokenReader(tty, importClaudeLogin, (l) => ctx.err(l))): Promise<VaultEntry> {
  const token = await readToken();
  const known = recordedClaude(walkieHome);
  let linked: { id: string; label: string; plan: string | null } | null = null;
  const want = str(ctx.args, "account");
  if (want) {
    linked = known.find((k) => k.id === want || k.id.startsWith(want) || k.label === want) ?? null;
    if (!linked) throw new UsageError(`no recorded Claude account matches "${want}"`);
  } else if (known.length && !str(ctx.args, "email")) {
    ctx.err("Which account is this token for? (its usage meter is then shared with this entry)");
    known.forEach((k, i) => ctx.err(`  ${i + 1}) ${safeTerm(k.label)}${k.plan ? ` · ${safeTerm(k.plan)}` : ""}`));
    ctx.err("  0) another account (not listed)");
    const n = Number((await tty.ask("Number: ")).trim() || "0");
    linked = Number.isInteger(n) && n >= 1 && n <= known.length ? known[n - 1] as (typeof known)[number] : null;
  }
  const email = str(ctx.args, "email");
  const label = linked?.label ?? maskEmail(email) ?? "Claude account";
  const plan = linked?.plan ?? (str(ctx.args, "plan") && PLAN_RE.test(str(ctx.args, "plan") as string) ? str(ctx.args, "plan") as string : null);
  const id = linked?.id ?? accountId("claude", "setup-token", createHash("sha256").update(token).digest("hex").slice(0, 32));
  if (!(await confirm(tty, `Store this setup-token for ${label} in the vault (encrypted, this machine only)?`))) throw new UsageError("not stored");
  return vault.addClaude({ id, label, plan, token, linked: !!linked });
}

/**
 * The environment `codex login` runs in (round 4, Codex 2): the person's, with start-up, loader, endpoint, CA/TLS and
 * (unless allowed) proxy settings removed — the same cleaning a credentialed session gets — and no API key.
 */
export function codexLoginEnv(env: NodeJS.ProcessEnv, walkieHome: string, home: string): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) raw[k] = v;
  const clean = credentialEnv(raw, proxyAllowed(walkieHome));
  for (const k of ["CODEX_API_KEY", "OPENAI_API_KEY", "WALKIE_REAL_CODEX", "WALKIE_REAL_CLAUDE"]) delete clean[k];
  return { ...clean, CODEX_HOME: home, WALKIE_NO_SWITCH: "1" };
}

async function addCodex(ctx: Ctx, vault: Vault, tty: Tty, walkieHome: string): Promise<VaultEntry> {
  const real = realCli("codex", walkieHome);
  if (!real) throw new UsageError("codex is not on PATH");
  // Only the native codex that passes the trust checks sees the new login (never a script found first on PATH).
  const trust = trustedRecipient(walkieHome, "codex", real, { cwd: process.cwd(), shimDir: join(walkieHome, "bin") });
  if (!trust.ok) throw new UsageError(`not running ${real} for the login: ${safeTerm(trust.why)}`);
  const home = pendingCodexHome(walkieHome, codexBaseHome(walkieHome));
  let currentHome = home;
  let done = false;
  try {
    ctx.err(`Log in to the ChatGPT account to add (codex login, into its own CODEX_HOME):`);
    const extra = ctx.args.pos.slice(2);
    if (routingOverride(extra)) throw new UsageError("a -c override of the provider or its endpoints is not allowed for the login");
    const plan = planCodexArgv(["login", ...extra]);
    if (!plan.ok) throw new UsageError(`the login's arguments could not be read with certainty (${plan.why})`);
    if (!sameObjects(trust.ids)) throw new UsageError("codex changed between its check and the login; nothing was added");
    // Round 5: the login's own endpoints are pinned too (the pending home's config is already a cleaned copy).
    const p = Bun.spawn([...trust.argv, ...plan.argv], { stdio: ["inherit", "inherit", "inherit"], env: codexLoginEnv(process.env, walkieHome, home) });
    if ((await p.exited) !== 0) throw new UsageError("codex login did not finish; nothing was added");
    secureVaultHomeAfterLogin(walkieHome, "codex", home);
    let credentialIssue: string | null = null;
    const ident = identifyCodex({ provider: "codex", dir: home, isDefault: false, vault: true }, (reason) => { credentialIssue = reason; });
    if (!ident) throw new UsageError(credentialIssue ?? "that login is not a ChatGPT plan login (an API-key login has no usage to switch on); nothing was added");
    const existing = vault.get(ident.id);
    if (existing && (existing.provider !== "codex" || !existing.home)) throw new UsageError("that account ID belongs to another vault credential");
    if (existing?.home && codexFingerprint(existing.home, walkieHome) === codexFingerprint(home, walkieHome)) {
      throw new UsageError(`${ident.label} already has this credential in the vault`);
    }
    if (!(await confirm(tty, `${existing ? "Replace the credential for" : "Add"} ${ident.label}${ident.plan ? ` (${ident.plan})` : ""}${existing ? " and clear its prior usage and holds" : " to the vault"}?`))) throw new UsageError("not added");
    const entry = existing
      ? replaceCodexHome(home, walkieHome, ident.id, (final) => vault.replaceCodex({ id: ident.id, expectedGen: existing.gen, label: ident.label, plan: ident.plan, home: final }))
      : (() => { const final = finalCodexHome(home, walkieHome, ident.id); currentHome = final;
        return vault.addCodex({ id: ident.id, label: ident.label, plan: ident.plan, home: final }); })();
    currentHome = entry.home as string;
    done = true;
    return entry;
  } finally {
    if (!done) {
      try { discardFailedVaultHome(walkieHome, "codex", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place: ${(err as Error).message}`)); }
      finally { abandonPendingCodexHome(home, walkieHome); }
    }
  }
}

function kimiCli(env: NodeJS.ProcessEnv = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const path = join(dir, "kimi");
    try { if (statSync(path).isFile()) { accessSync(path, constants.X_OK); return path; } } catch { /* next PATH entry */ }
  }
  return null;
}

export async function addKimi(ctx: Ctx, vault: Vault, tty: Tty, walkieHome: string, binary = kimiCli()): Promise<VaultEntry> {
  if (tty === AGENT_TTY || remoteRunToken()) throw new UsageError("Kimi login requires this machine's person at a terminal");
  if (!binary) throw new UsageError("kimi is not on PATH");
  if (ctx.args.pos.length !== 2) throw new UsageError("use: walkie accounts add kimi [--account id] [--email e] [--plan name] [--region global|mainland-cn]");
  const region = str(ctx.args, "region");
  if (region && region !== "global" && region !== "mainland-cn") throw new UsageError("--region must be global or mainland-cn");
  const wanted = str(ctx.args, "account");
  if (wanted && !/^[0-9a-f]{24}$/.test(wanted)) throw new UsageError("--account needs a 24-hex account id");
  const plan = str(ctx.args, "plan");
  if (plan && !PLAN_RE.test(plan)) throw new UsageError("invalid plan name");
  const id = wanted ?? randomBytes(12).toString("hex");
  if (vault.get(id)) throw new UsageError("that account is already in the vault");
  const home = pendingKimiHome(walkieHome);
  let currentHome = home;
  let done = false;
  try {
    ctx.err("Sign in to the Kimi account to add (device-code login in its own KIMI_CODE_HOME):");
    const raw: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) raw[key] = value;
    const env = credentialEnv(raw, proxyAllowed(walkieHome));
    for (const key of ["KIMI_API_KEY", "MOONSHOT_API_KEY", "KIMI_CODE_HOME"]) delete env[key];
    const child = Bun.spawn([binary, "login", ...(region ? ["--region", region] : [])], {
      stdio: ["inherit", "inherit", "inherit"], env: { ...env, KIMI_CODE_HOME: home, WALKIE_NO_SWITCH: "1" },
    });
    if ((await child.exited) !== 0) throw new UsageError("kimi login did not finish; nothing was added");
    secureVaultHomeAfterLogin(walkieHome, "kimi", home);
    let credentialIssue: string | null = null;
    const credential = kimiCredentialsPath({ provider: "kimi", dir: home, isDefault: false, vault: true }, (reason) => { credentialIssue = reason; });
    if (!credential) throw new UsageError(credentialIssue ?? "kimi login wrote no regular credential; nothing was added");
    const label = maskEmail(str(ctx.args, "email")) ?? "Kimi account";
    if (!(await confirm(tty, `Add ${label} to this machine's vault?`))) throw new UsageError("not added");
    const final = finalKimiHome(home, walkieHome, id);
    currentHome = final;
    const entry = vault.addKimi({ id, label, plan: plan ?? null, home: final });
    done = true;
    return entry;
  } finally {
    if (!done) {
      try { discardFailedVaultHome(walkieHome, "kimi", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place after the incomplete login: ${(err as Error).message}`)); }
    }
  }
}

export async function addGoogle(
  ctx: Ctx,
  vault: Vault,
  tty: Tty,
  walkieHome: string,
  fetchFn: typeof fetch = fetch,
  home = process.env.HOME || homedir(),
  opts: { forceAgy?: boolean } = {},
): Promise<VaultEntry> {
  const plan = str(ctx.args, "plan");
  if (plan && !PLAN_RE.test(plan)) throw new UsageError("invalid plan name (e.g. Free, Pro, Pro+, Ultra, AI Pro, AI Ultra)");
  const forceAgy = opts.forceAgy === true || bool(ctx.args, "agy");
  const forceLogin = bool(ctx.args, "login");
  const tokenFile = str(ctx.args, "token-file");
  const oauthConfigPath = str(ctx.args, "oauth-config");
  const defaultTokenPath = localColabTokenPath(home);

  if (forceAgy) {
    if (forceLogin) {
      throw new UsageError("--agy imports an Antigravity CLI (agy) login and cannot be combined with --login");
    }
    let agyRaw: string;
    let agyStored: NonNullable<ReturnType<typeof parseGoogleAgyToken>>;
    if (tokenFile) {
      const st = statSync(tokenFile);
      if (!st.isFile() || st.size > 32 * 1024) throw new UsageError("Antigravity token file is not a regular file or is too large");
      agyRaw = readFileSync(tokenFile, "utf8");
      const parsed = parseGoogleAgyToken(agyRaw);
      if (!parsed) throw new UsageError("Antigravity token file is not a valid antigravity-oauth-token JSON");
      agyStored = parsed;
    } else {
      const local = readLocalAgyToken(home);
      if (!local) {
        throw new UsageError("no signed-in Antigravity CLI (agy) account found on this machine (sign in with `agy` first, or pass --token-file <path>)");
      }
      agyRaw = local.raw;
      agyStored = local.stored;
    }
    const now = Date.now();
    const exp = googleAgyExpiry(agyRaw);
    if ((exp === null || exp < now + 5 * 60_000) && agyStored.token.refresh_token) {
      const renewed = await renewGoogleAgyToken(agyRaw);
      if (renewed.ok && renewed.refreshed && renewed.raw) {
        agyRaw = renewed.raw;
        agyStored = renewed.refreshed;
      }
    }
    let user;
    try {
      user = await fetchGoogleUserInfo(fetchFn, agyStored.token.access_token);
    } catch {
      if (!agyStored.token.refresh_token) throw new UsageError("Antigravity access token could not be verified and has no refresh token");
      const renewed = await renewGoogleAgyToken(agyRaw);
      if (!renewed.ok || !renewed.refreshed || !renewed.raw) {
        throw new UsageError(`Antigravity token could not be refreshed (${renewed.error ?? "unknown error"}); sign in again with \`agy\``);
      }
      agyRaw = renewed.raw;
      agyStored = renewed.refreshed;
      user = await fetchGoogleUserInfo(fetchFn, agyStored.token.access_token);
    }
    const id = accountId("google", user.id);
    const label = maskEmail(user.email) ?? maskEmail(agyStored.id_token_email) ?? "Google account";
    const existing = vault.get(id);
    if (existing && (existing.provider !== "google" || !existing.home)) {
      throw new UsageError("that account ID belongs to another vault credential");
    }
    const nextPlan = plan ?? existing?.plan ?? null;
    if (!bool(ctx.args, "yes") && !(await confirm(tty, `${existing ? "Update Antigravity login for" : "Add Google Antigravity"} ${label}${nextPlan ? ` (${nextPlan})` : ""} in this machine's vault?`))) {
      throw new UsageError("not added");
    }
    const normalizedRaw = JSON.stringify(agyStored, null, 2) + "\n";
    if (existing?.home) {
      writeGoogleAgyVaultFiles(walkieHome, existing.home, normalizedRaw, {
        sub: user.id,
        label,
        plan: nextPlan,
        added_at: now,
      });
      return vault.replaceGoogle({ id, expectedGen: existing.gen, label, plan: nextPlan, home: existing.home, now });
    }
    const pending = pendingGoogleHome(walkieHome);
    let currentHome = pending;
    let done = false;
    try {
      writeGoogleAgyVaultFiles(walkieHome, pending, normalizedRaw, {
        sub: user.id,
        label,
        plan: nextPlan,
        added_at: now,
      });
      const final = finalGoogleHome(pending, walkieHome, id);
      currentHome = final;
      const entry = vault.addGoogle({ id, label, plan: nextPlan, home: final, now });
      done = true;
      return entry;
    } finally {
      if (!done) {
        try { discardFailedVaultHome(walkieHome, "google", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place: ${(err as Error).message}`)); }
      }
    }
  }

  let cred: GoogleOAuthCredential;
  let sourcePath = tokenFile ?? defaultTokenPath;

  if (forceLogin) {
    if (tty === AGENT_TTY || remoteRunToken()) {
      throw new UsageError("interactive Google OAuth login requires this machine's person at a terminal (use --token-file or import ~/.config/colab-cli/token.json instead)");
    }
    const client = findColabOAuthClientConfig(home, oauthConfigPath);
    if (!client) {
      throw new UsageError("no Google OAuth client config found (~/.colab-cli-oauth-config.json or google-colab-cli install). Pass --oauth-config <path> or install google-colab-cli first.");
    }
    const authUrl = buildColabOAuthUrl(client);
    ctx.err("\nAuthorize this Google account for Sqwakie (tick ALL scopes including Colab) by visiting:\n");
    ctx.err(`  ${authUrl}\n`);
    ctx.err("After approving, Google will display an authorization code.");
    const code = (await tty.ask("Authorization code: ")).trim();
    if (!code) throw new UsageError("no authorization code entered; nothing was added");
    cred = await exchangeColabOAuthCode(fetchFn, client, code);
    sourcePath = "oauth-login";
  } else {
    const src = tokenFile ?? (existsSync(defaultTokenPath) ? defaultTokenPath : null);
    if (!src) {
      throw new UsageError("no local Google Colab token found (~/.config/colab-cli/token.json). Run `walkie accounts add google --agy` (or `walkie accounts add agy`) to import your Antigravity CLI login, `walkie accounts add google --login` for Colab OAuth, or pass --token-file <path>.");
    }
    const st = statSync(src);
    if (!st.isFile() || st.size > 64 * 1024) throw new UsageError("Google token file is not a regular file or is too large");
    try {
      cred = JSON.parse(readFileSync(src, "utf8")) as GoogleOAuthCredential;
    } catch {
      throw new UsageError("Google token file is not valid JSON");
    }
    if (!cred.refresh_token && !cred.token && !cred.access_token) {
      throw new UsageError("Google token file does not contain a token or refresh_token");
    }
  }

  const now = Date.now();
  const { accessToken } = await resolveGoogleAccessToken(fetchFn, cred, { path: sourcePath, now });
  const user = await fetchGoogleUserInfo(fetchFn, accessToken);
  const id = accountId("google", user.id);
  const label = maskEmail(user.email) ?? "Google account";
  if (vault.get(id)) throw new UsageError(`${label} is already in the vault`);

  let ccuNote = "";
  if (credHasColabScope(cred)) {
    try {
      const ccu = await fetchColabCcuInfo(fetchFn, accessToken);
      ccuNote = ` · ${formatCcu(ccu.currentBalance)}${ccu.eligibleGpus.length ? ` (${ccu.eligibleGpus.join("/")})` : ""}`;
    } catch { /* non-fatal during add */ }
  }

  if (!bool(ctx.args, "yes") && !(await confirm(tty, `Add Google ${label}${plan ? ` (${plan})` : ""}${ccuNote} to this machine's vault?`))) {
    throw new UsageError("not added");
  }

  const pending = pendingGoogleHome(walkieHome);
  let currentHome = pending;
  let done = false;
  try {
    writeGoogleVaultFiles(walkieHome, pending, { ...cred, account: "" }, {
      sub: user.id,
      label,
      plan: plan ?? null,
      added_at: now,
    });
    const final = finalGoogleHome(pending, walkieHome, id);
    currentHome = final;
    const entry = vault.addGoogle({ id, label, plan: plan ?? null, home: final, now });
    done = true;
    return entry;
  } finally {
    if (!done) {
      try { discardFailedVaultHome(walkieHome, "google", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place: ${(err as Error).message}`)); }
    }
  }
}

function readSafeTokenFile(path: string, maxBytes: number, requirePrivate: boolean): string {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) throw new UsageError(`unreadable token file: ${path}`);
    if (process.getuid && st.uid !== process.getuid()) throw new UsageError(`refusing token file not owned by current user: ${path}`);
    if (requirePrivate && (st.mode & 0o077) !== 0) throw new UsageError(`refusing group/world-readable token file (chmod 600): ${path}`);
    return readFileSync(fd, "utf8");
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`cannot read token file: ${path}`);
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function addKaggle(
  ctx: Ctx,
  vault: Vault,
  tty: Tty,
  walkieHome: string,
  fetchFn: FetchLike = fetch,
  home = homedir(),
): Promise<VaultEntry> {
  const tokenFile = str(ctx.args, "token-file");
  if (tokenFile && remoteRunToken()) {
    throw new UsageError("--token-file can't be used remotely (the machine's person passes token files there)");
  }
  const emailFlag = str(ctx.args, "email");
  const planFlag = str(ctx.args, "plan");
  if (planFlag && !PLAN_RE.test(planFlag)) throw new UsageError("--plan must be a known plan name (e.g. Free, Pro)");
  if (emailFlag && !maskEmail(emailFlag)) throw new UsageError("--email must be a valid email address");

  const readSecretInput = async (): Promise<string> => {
    if (tokenFile) {
      if (!existsSync(tokenFile)) throw new UsageError(`Kaggle token file not found: ${tokenFile}`);
      return readSafeTokenFile(tokenFile, 16 * 1024, false);
    }
    if (!process.stdin.isTTY) {
      const piped = (await stdinWithin()).trim();
      if (piped) return piped;
    }
    if (tty !== AGENT_TTY) {
      const typed = (await tty.secret("Kaggle API token (KGAT_..., or press Enter to import ~/.kaggle/access_token): ")).trim();
      if (typed) return typed;
    }
    for (const candidate of [localKaggleAccessTokenPath(home), localKaggleJsonPath(home)]) {
      if (!existsSync(candidate)) continue;
      return readSafeTokenFile(candidate, 16 * 1024, true);
    }
    throw new UsageError("no Kaggle token found; pass --token-file <path>, pipe a KGAT_ token on stdin, or place it at ~/.kaggle/access_token");
  };

  const raw = await readSecretInput();
  const cred = parseKaggleTokenInput(raw);
  if (!cred) throw new UsageError("could not parse Kaggle token (expected a KGAT_ API token or kaggle.json)");

  const info = await introspectKaggleToken(fetchFn, cred);
  if (!info.active) throw new UsageError("Kaggle rejected that token (inactive or expired)");
  if (cred.kind === "basic") {
    const encoded = Buffer.from(`${cred.username}:${cred.key}`).toString("base64");
    await postUsageJson(fetchFn, USAGE_URLS.kaggleQuota, { Authorization: `Basic ${encoded}` }, {}, cred.key);
  }

  const subKind: "uid" | "user" = info.userId ? "uid" : "user";
  const sub = info.userId ?? (info.username ? info.username.toLowerCase() : null);
  if (!sub) throw new UsageError("Kaggle did not return an account identifier for that token");
  const id = accountId("kaggle", subKind, sub);

  let maskedEmail = emailFlag ? maskEmail(emailFlag) : null;
  if (!maskedEmail && !bool(ctx.args, "yes") && tty !== AGENT_TTY) {
    const entered = (await tty.ask("Account email for label (optional, stored masked; Enter to use masked handle): ")).trim();
    if (entered) {
      maskedEmail = maskEmail(entered);
      if (!maskedEmail) throw new UsageError("invalid email address");
    }
  }
  const existing = vault.get(id);
  const label = maskedEmail
    ?? (existing?.label.includes("@") ? existing.label : null)
    ?? maskHandle(info.username)
    ?? "Kaggle account";
  const plan = planFlag ?? existing?.plan ?? null;
  const now = Date.now();
  const payload = cred.kind === "bearer"
    ? { access_token: cred.accessToken }
    : { username: cred.username, key: cred.key };

  if (existing) {
    if (existing.provider !== "kaggle" || !existing.home) throw new UsageError(`${label} is already in the vault`);
    if (!bool(ctx.args, "yes") && !(await confirm(tty, `Replace Kaggle ${label} in this machine's vault?`))) {
      throw new UsageError("not added");
    }
    verifyPrivateVaultHome(walkieHome, "kaggle", existing.home);
    const updated = vault.replaceKaggle({ id, expectedGen: existing.gen, label, plan, home: existing.home, now });
    writeCloudVaultFiles(walkieHome, "kaggle", existing.home, payload, { sub, sub_kind: subKind, label, plan, added_at: now });
    return updated;
  }

  if (!bool(ctx.args, "yes") && !(await confirm(tty, `Add Kaggle ${label}${plan ? ` (${plan})` : ""} to this machine's vault?`))) {
    throw new UsageError("not added");
  }

  const pending = pendingCloudHome(walkieHome, "kaggle");
  let currentHome = pending;
  let done = false;
  try {
    writeCloudVaultFiles(walkieHome, "kaggle", pending, payload, { sub, sub_kind: subKind, label, plan, added_at: now });
    const final = finalCloudHome(pending, walkieHome, "kaggle", id);
    currentHome = final;
    const entry = vault.addKaggle({ id, label, plan, home: final, now });
    done = true;
    return entry;
  } finally {
    if (!done) {
      try { discardFailedVaultHome(walkieHome, "kaggle", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place: ${(err as Error).message}`)); }
    }
  }
}

export async function addModal(
  ctx: Ctx,
  vault: Vault,
  tty: Tty,
  walkieHome: string,
  home = homedir(),
  runner: ModalRunner = defaultModalRunner(home),
): Promise<VaultEntry> {
  const tokenFile = str(ctx.args, "token-file");
  if (tokenFile && remoteRunToken()) {
    throw new UsageError("--token-file can't be used remotely (the machine's person passes token files there)");
  }
  const modalProfile = str(ctx.args, "modal-profile");
  const emailFlag = str(ctx.args, "email");
  const planFlag = str(ctx.args, "plan");
  const creditLimitRaw = str(ctx.args, "credit-limit");
  if (planFlag && !PLAN_RE.test(planFlag)) throw new UsageError("--plan must be a known plan name (e.g. Starter, Team, Enterprise)");
  if (emailFlag && !maskEmail(emailFlag)) throw new UsageError("--email must be a valid email address");
  let creditLimitUsd: number | null | undefined = undefined;
  if (creditLimitRaw !== undefined) {
    if (!creditLimitRaw.trim()) throw new UsageError("--credit-limit must be a non-negative USD number (e.g. 30)");
    const n = Number(creditLimitRaw.trim());
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new UsageError("--credit-limit must be a non-negative USD number (e.g. 30)");
    creditLimitUsd = Math.round(n * 100) / 100;
  }

  const readCredInput = async () => {
    if (tokenFile) {
      if (!existsSync(tokenFile)) throw new UsageError(`Modal token file not found: ${tokenFile}`);
      return parseModalCredentialInput(readSafeTokenFile(tokenFile, 64 * 1024, false), modalProfile);
    }
    if (!process.stdin.isTTY) {
      const piped = (await stdinWithin()).trim();
      if (piped) return parseModalCredentialInput(piped, modalProfile);
    }
    if (tty !== AGENT_TTY && !modalProfile) {
      const tokenId = (await tty.secret("Modal token ID (ak-..., or press Enter to import ~/.modal.toml / ~/keys/modal-token.env): ")).trim();
      if (tokenId) {
        const tokenSecret = (await tty.secret("Modal token secret (as-...): ")).trim();
        if (!tokenSecret) throw new UsageError("Modal token secret is required");
        return parseModalCredentialInput(JSON.stringify({ token_id: tokenId, token_secret: tokenSecret }));
      }
    }
    const candidates: Array<{ path: string; requirePrivate: boolean }> = modalProfile
      ? [{ path: localModalTomlPath(home), requirePrivate: false }]
      : [
          { path: localModalTomlPath(home), requirePrivate: false },
          { path: localModalEnvPath(home), requirePrivate: true },
        ];
    for (const candidate of candidates) {
      if (!existsSync(candidate.path)) continue;
      const parsed = parseModalCredentialInput(readSafeTokenFile(candidate.path, 64 * 1024, candidate.requirePrivate), modalProfile);
      if (parsed) return parsed;
    }
    return null;
  };

  const cred = await readCredInput();
  if (!cred) {
    throw new UsageError("no Modal token found; pass --token-file <path>, pipe MODAL_TOKEN_ID/MODAL_TOKEN_SECRET on stdin, or configure ~/.modal.toml");
  }

  const infoRes = await fetchModalTokenInfo(cred, runner);
  if (!infoRes.ok) {
    throw new UsageError(`could not verify Modal token: ${infoRes.error}`);
  }
  const sub = infoRes.info.workspaceId ?? createHash("sha256").update(cred.tokenId).digest("hex").slice(0, 16);
  const id = accountId("modal", "ws", sub);

  let maskedEmail = emailFlag ? maskEmail(emailFlag) : null;
  if (!maskedEmail && !bool(ctx.args, "yes") && tty !== AGENT_TTY) {
    const entered = (await tty.ask("Account email for label (optional, stored masked; Enter to use masked workspace): ")).trim();
    if (entered) {
      maskedEmail = maskEmail(entered);
      if (!maskedEmail) throw new UsageError("invalid email address");
    }
  }
  const existing = vault.get(id);
  const existingMeta = existing?.home
    ? readModalVaultMeta({ provider: "modal", dir: existing.home, isDefault: false, vault: true }, walkieHome)
    : null;
  const effectiveCreditLimit = creditLimitUsd !== undefined ? creditLimitUsd : (existingMeta?.credit_limit_usd ?? null);
  const label = maskedEmail
    ?? (existing?.label.includes("@") ? existing.label : null)
    ?? maskHandle(infoRes.info.workspaceName ?? infoRes.info.userName)
    ?? "Modal account";
  const plan = planFlag ?? existing?.plan ?? null;
  const now = Date.now();
  const payload = { token_id: cred.tokenId, token_secret: cred.tokenSecret };
  const meta = { sub, sub_kind: "ws" as const, label, plan, ...(effectiveCreditLimit !== null ? { credit_limit_usd: effectiveCreditLimit } : {}), added_at: now };

  if (existing) {
    if (existing.provider !== "modal" || !existing.home) throw new UsageError(`${label} is already in the vault`);
    if (!bool(ctx.args, "yes") && !(await confirm(tty, `Replace Modal ${label} in this machine's vault?`))) {
      throw new UsageError("not added");
    }
    verifyPrivateVaultHome(walkieHome, "modal", existing.home);
    const updated = vault.replaceModal({ id, expectedGen: existing.gen, label, plan, home: existing.home, now });
    writeCloudVaultFiles(walkieHome, "modal", existing.home, payload, meta);
    return updated;
  }

  if (!bool(ctx.args, "yes") && !(await confirm(tty, `Add Modal ${label}${plan ? ` (${plan})` : ""}${effectiveCreditLimit ? ` · $${effectiveCreditLimit}/mo credits` : ""} to this machine's vault?`))) {
    throw new UsageError("not added");
  }

  const pending = pendingCloudHome(walkieHome, "modal");
  let currentHome = pending;
  let done = false;
  try {
    writeCloudVaultFiles(walkieHome, "modal", pending, payload, meta);
    const final = finalCloudHome(pending, walkieHome, "modal", id);
    currentHome = final;
    const entry = vault.addModal({ id, label, plan, home: final, now });
    done = true;
    return entry;
  } finally {
    if (!done) {
      try { discardFailedVaultHome(walkieHome, "modal", currentHome); } catch (err) { ctx.err(c.yellow(`left ${currentHome} in place: ${(err as Error).message}`)); }
    }
  }
}

async function add(ctx: Ctx, walkieHome: string): Promise<number> {
  const { prov, forceAgy } = addProvider(need(ctx.args, 1, "provider (claude|codex|kimi|google|agy|kaggle|modal)"));
  const tty = prov === "kimi" || (prov === "google" && bool(ctx.args, "login"))
    ? person(ctx, `walkie accounts add ${prov}`)
    : await admitted(ctx, "walkie accounts add");
  if (prov === "kimi" && tty === AGENT_TTY) throw new UsageError("Kimi login requires this machine's person at a terminal");
  const vault = Vault.open(walkieHome);
  try {
    const home = process.env.HOME || homedir();
    const e = prov === "claude" ? await addClaude(ctx, vault, tty, walkieHome)
      : prov === "codex" ? await addCodex(ctx, vault, tty, walkieHome)
      : prov === "google" ? await addGoogle(ctx, vault, tty, walkieHome, fetch, home, { forceAgy })
      : prov === "kaggle" ? await addKaggle(ctx, vault, tty, walkieHome, fetch, home)
      : prov === "modal" ? await addModal(ctx, vault, tty, walkieHome, home)
      : await addKimi(ctx, vault, tty, walkieHome);
    writeMark(walkieHome, e.id, null); // a new credential: what sessions learned about the old one no longer applies
    clearSessionReading(walkieHome, e.id);
    const ks = e.provider === "claude" ? await vault.keyStore() : null;
    const hasAgy = e.provider === "google" && vault.hasGoogleAgy(e.id);
    const isCloud = e.provider === "kaggle" || e.provider === "modal";
    ctx.out(`${c.green("added")} ${PROVIDER[e.provider]} ${safeTerm(e.label)} ${c.dim(`(${e.id.slice(0, 8)}, policy ${e.policy}${ks ? `, key in ${ks.kind}` : ""})`)}`);
    if (!isCloud && e.provider !== "kimi" && (e.provider !== "google" || hasAgy)) ctx.out(c.dim("While the team's company account pool is on (walkie accounts pool), every member's machines can lease it; keep it out with: walkie accounts personal <account>"));
    if (ks?.warning) ctx.err(c.yellow(`note: ${ks.warning}`));
    if (e.provider === "codex") ctx.out(c.dim("Codex logins are protected like Codex protects them (a 0600 auth.json in the account's own 0700 directory, not encrypted by Sqwakie); Claude tokens are encrypted."));
    if (e.provider === "kimi") ctx.out(c.dim("Kimi's rotating credential stays in this machine's private vault home; same-machine seats can use it, but no other machine can lease it."));
    if (e.provider === "google" && hasAgy) ctx.out(c.dim("Google Antigravity refresh tokens stay on this machine (0700/0600); set `walkie accounts policy <id> own` (or keep the company pool on) so any machine on your network can run `walkie agy` with short-lived access-only tokens."));
    else if (e.provider === "google") ctx.out(c.dim("Google OAuth credentials stay in this machine's private vault home (0700/0600); manage bundled Colab GPUs & CCUs with: walkie compute google status"));
    if (e.provider === "kaggle") ctx.out(c.dim("Kaggle API tokens stay in this machine's private vault home (0700/0600); weekly GPU/TPU quota and active kernels are polled automatically."));
    if (e.provider === "modal") ctx.out(c.dim("Modal API tokens stay in this machine's private vault home (0700/0600); billing spend, credits, and active containers are polled automatically."));
    if (!isCloud && e.provider !== "kimi" && e.provider !== "google" && !shimsFirst(walkieHome)) ctx.out(c.dim("Sessions switch when started with `walkie claude` / `walkie codex`, or everywhere after: walkie accounts shims install"));
    return EXIT.ok;
  } finally {
    tty.close();
    vault.close();
  }
}

async function importAccounts(ctx: Ctx, walkieHome: string): Promise<number> {
  const only = str(ctx.args, "provider");
  if (only && only !== "claude" && only !== "codex") throw new UsageError("--provider must be claude or codex");
  const tty = await admitted(ctx, "walkie accounts import");
  const file = readAccountsFile(join(walkieHome, "accounts.json"), Date.now());
  if (!file) { tty.close(); throw new UsageError("no tracked logins on this machine"); }
  const vault = Vault.open(walkieHome);
  try {
    let remote: RemoteFingerprint[] = [];
    try {
      const view = await ctx.client().accounts();
      remote = view.accounts.flatMap((a) => a.machines.filter((m) => !m.self && m.fingerprint).map((m) => ({ id: a.id, fingerprint: m.fingerprint as string })));
    } catch { /* no daemon: there is no cross-machine tracker view to compare */ }
    const result = await importTracked({ rows: file.records, vault, walkieHome, home: process.env.HOME ?? "",
      remote, provider: only as "claude" | "codex" | undefined,
      checkCodexCli: () => {
        const real = realCli("codex", walkieHome);
        if (!real) throw new UsageError("codex is not on PATH");
        const trust = trustedRecipient(walkieHome, "codex", real, { cwd: process.cwd(), shimDir: join(walkieHome, "bin") });
        if (!trust.ok || !sameObjects(trust.ids)) throw new UsageError("the native codex CLI is not trusted for import");
      },
      approve: async (label, prov, replacing) => bool(ctx.args, "yes") || await confirm(tty,
        `${replacing ? "Replace the existing credential for" : "Import"} ${PROVIDER[prov]} ${safeTerm(label)}${replacing ? " (this clears its prior usage and holds)" : " into this machine's vault"}?`),
    });
    // The importer itself clears each imported login's old marks inside its per-row handler (round 6) and reports a
    // failure there as a warning, so nothing here can throw between one imported row's line and the next.
    for (const e of result.imported) ctx.out(`imported ${PROVIDER[e.provider]} ${safeTerm(e.label)}`);
    for (const w of result.warnings) ctx.err(`${safeTerm(w.label)}: ${w.reason}`);
    for (const s of result.skipped) if (s.reason === "copied session") ctx.err(`${safeTerm(s.label)}: copied Codex session refused; shared refresh tokens can die when the source signs in again`);
    ctx.out(`${result.imported.length} login${result.imported.length === 1 ? "" : "s"} imported`);
    return EXIT.ok;
  } finally { vault.close(); tty.close(); }
}

async function autoImport(ctx: Ctx, walkieHome: string): Promise<number> {
  const choice = ctx.args.pos[1];
  if (choice !== "on" && choice !== "off") throw new UsageError("use: walkie accounts auto-import on|off");
  const tty = person(ctx, "walkie accounts auto-import");
  if (tty === AGENT_TTY) throw new UsageError("only this machine's person may switch automatic account import");
  try {
    saveConfigField(join(walkieHome, "config.json"), "accounts_auto_import", choice === "on");
    ctx.out(`accounts auto-import ${choice}`);
    return EXIT.ok;
  } finally { tty.close(); }
}

const PROVIDER: Record<VaultProvider, string> = { claude: "Claude", codex: "Codex", kimi: "Kimi", google: "Google", kaggle: "Kaggle", modal: "Modal" };


// ---- remove / policy / vault ------------------------------------------------------------------

async function remove(ctx: Ctx, walkieHome: string): Promise<number> {
  const ref = need(ctx.args, 1, "account (id or label)");
  const tty = await admitted(ctx, "walkie accounts remove");
  const vault = Vault.open(walkieHome);
  try {
    const e = findEntry(vault, ref);
    if (!(await confirm(tty, `Remove ${PROVIDER[e.provider]} ${e.label} from the vault?`))) return EXIT.error;
    // The account home first: it refuses (and nothing is removed) when Codex wrote real entries there.
    const base = e.provider === "kimi" ? kimiBaseHome(walkieHome) : codexBaseHome(walkieHome);
    const moved = e.provider === "codex" && e.home ? removeCodexHome(e.home, walkieHome, { move: bool(ctx.args, "move"), baseHome: base }).moved
      : e.provider === "kimi" && e.home ? removeKimiHome(e.home, walkieHome, { move: bool(ctx.args, "move"), baseHome: base }).moved
      : e.provider === "google" && e.home ? removeGoogleHome(e.home, walkieHome).moved
      : (e.provider === "kaggle" || e.provider === "modal") && e.home ? removeCloudHome(e.home, walkieHome, e.provider).moved : [];
    if (moved.length) ctx.out(c.dim(`moved ${moved.join(", ")} into ${base}`));
    vault.remove(e.id);
    writeMark(walkieHome, e.id, null);
    ctx.out(`${c.green("removed")} ${safeTerm(e.label)}`);
    ctx.out(c.dim(e.provider === "claude"
      ? "The setup-token itself stays valid until you revoke it in your Claude account settings; sessions already running keep it until they end."
      : "The login is deleted from this machine; sessions already running keep it until they end."));
    return EXIT.ok;
  } finally {
    tty.close();
    vault.close();
  }
}

async function policy(ctx: Ctx, walkieHome: string): Promise<number> {
  const ref = need(ctx.args, 1, "account (id or label)");
  const pol = need(ctx.args, 2, "policy (local|own|shared)") as Policy;
  if (!POLICIES.includes(pol)) throw new UsageError("policy must be local, own or shared (the company pool is a team setting: walkie accounts pool)");
  const tty = await admitted(ctx, "walkie accounts policy");
  const vault = Vault.open(walkieHome);
  try {
    const e = findEntry(vault, ref);
    const shareWith = (str(ctx.args, "with") ?? "").split(",").map((h) => h.trim().replace(/^@/, "")).filter(Boolean);
    const what = pol === "local" ? "this machine only" : pol === "own" ? "your own machines" : `your machines and ${shareWith.map((h) => `@${h}`).join(", ")}`;
    if (!(await confirm(tty, `Let ${e.label} be used from ${what}?`))) return EXIT.error;
    const next = vault.setPolicy(e.id, pol, shareWith);
    ctx.out(`${c.green("policy")} ${safeTerm(next.label)}: ${next.policy}${next.share_with.length ? ` (${next.share_with.join(", ")})` : ""}`);
    if (pol === "shared") ctx.out(c.dim("Hand-outs to teammates also need \"vault_sharing\": true in this machine's ~/.walkie/config.json (the owner's setting)."));
    return EXIT.ok;
  } finally {
    tty.close();
    vault.close();
  }
}

async function list(ctx: Ctx, walkieHome: string): Promise<number> {
  if (!Vault.exists(walkieHome)) {
    if (ctx.json) ctx.out(JSON.stringify({ accounts: [], shims: shimsFirst(walkieHome) }));
    else ctx.out(`No vault on this machine yet. Add a login with ${c.bold("walkie accounts add claude")}, ${c.bold("walkie accounts add codex")}, or ${c.bold("walkie accounts add kimi")}.`);
    return EXIT.ok;
  }
  const vault = Vault.open(walkieHome);
  try {
    const entries = vault.list();
    const leases = activeLeases(walkieHome);
    if (ctx.json) {
      ctx.out(JSON.stringify({
        accounts: entries.map((e) => ({ id: e.id, provider: e.provider, label: e.label, plan: e.plan, policy: e.policy, share_with: e.share_with, expires_at: e.expires_at, linked: e.linked, home_at: e.home_at, personal: e.personal, leases: leases.filter((l) => l.account === e.id).length })),
        shims: shimsFirst(walkieHome),
      }));
      return EXIT.ok;
    }
    if (!entries.length) ctx.out("The vault is empty.");
    for (const e of entries) {
      const n = leases.filter((l) => l.account === e.id).length;
      const soon = e.expires_at !== null && e.expires_at - Date.now() < 30 * 86_400_000;
      ctx.out(`${pad(PROVIDER[e.provider], 7)} ${pad(safeTerm(e.label), 18)} ${c.dim(e.id.slice(0, 8))}  ${pad(e.policy, 6)}${e.share_with.length ? c.dim(` → ${e.share_with.join(",")}`) : ""}${n ? `  ${c.green(`${n} session${n === 1 ? "" : "s"}`)}` : ""}${soon ? c.yellow("  token expires soon") : ""}`);
    }
    ctx.out(c.dim(shimsFirst(walkieHome) ? "Switching is on for every claude / codex started from a shell with the shims first on PATH." : "Switching: start sessions with `walkie claude` / `walkie codex`, or turn it on everywhere: walkie accounts shims install"));
    const outside = await unswitchedHere();
    if (outside.length) ctx.out(c.yellow(`Outside the switcher on this machine (restart to enable switching): ${outside.map((u) => u.agent).join(", ")}`));
    return EXIT.ok;
  } finally {
    vault.close();
  }
}

/** This machine's running Claude Code / Codex sessions not under the switcher (needs the daemon; [] without it). */
async function unswitchedHere(): Promise<UnswitchedSession[]> {
  try {
    const client = new WalkieClient({ timeoutMs: 1_500 });
    const [me, agents, accounts] = await Promise.all([client.me(), client.agents(), client.accounts()]);
    return unswitchedSessions(agents.agents, accounts.accounts).filter((u) => u.node === me.node.id);
  } catch {
    return [];
  }
}

// ---- pick / exec -----------------------------------------------------------------------------

export function selectForCommand(candidates: readonly Candidate[], options: SelectOptions, account?: string, exclude?: string) {
  const excludedKeys = [...(options.exclude ?? []), ...(exclude ? candidates.filter((c) => c.id === exclude).map(markKey) : [])];
  const selected = selectOwnFirst(candidates, { ...options, exclude: excludedKeys });
  const matches = account ? candidates.filter((c) => c.id === account && c.provider === options.provider) : [];
  const requested = account && matches.length === 1 ? selected.ranked.find((c) => c.id === account) ?? null : null;
  const relevant = account ? selected.excluded.filter((e) => e.id === account) : selected.excluded;
  const nextFree = nextFreeOf(relevant, options.now);
  return account ? { ...selected, pick: requested, ranked: requested ? [requested] : [], excluded: relevant,
    waitUntil: requested ? null : nextFree?.at ?? null, nextFree: requested ? null : nextFree } : selected;
}

async function pickFor(prov: SelectableProvider, model: string | null, walkieHome: string, account?: string, exclude?: string) {
  const src = defaultSource(walkieHome);
  const now = Date.now();
  const candidates = await src.gather(prov, now);
  const sel = selectForCommand(candidates, { provider: prov, model, now, thresholdPct: thresholdPct(walkieHome) }, account, exclude);
  return { src, sel };
}

function selectionFlags(ctx: Ctx): { account?: string; exclude?: string } {
  const account = str(ctx.args, "account");
  const exclude = str(ctx.args, "exclude");
  for (const [name, value] of [["account", account], ["exclude", exclude]] as const) {
    if (ctx.args.flags.has(name) && (!value || !/^[0-9a-f]{24}$/.test(value))) throw new UsageError(`--${name} needs a 24-hex account id`);
  }
  return { account, exclude };
}

export function thresholdPct(walkieHome: string, env: NodeJS.ProcessEnv = process.env): number {
  const fromEnv = Number(env.WALKIE_SWITCH_AT);
  if (env.WALKIE_SWITCH_AT && Number.isFinite(fromEnv) && fromEnv >= 50 && fromEnv <= 100) return fromEnv;
  try {
    const v = (JSON.parse(readFileSync(join(walkieHome, "config.json"), "utf8")) as { switch_threshold_pct?: unknown }).switch_threshold_pct;
    return typeof v === "number" && v >= 50 && v <= 100 ? v : 95;
  } catch {
    return 95;
  }
}

function pickJson(p: Ranked, explicit: boolean): Record<string, unknown> {
  return { account: p.id, provider: p.provider, label: p.label, room_pct: p.room, source: p.source, owner: p.owner, leases: p.leases, pooled: p.pooled === true,
    selection_rule: explicit ? "explicit_account" : p.own ? "own_first_ranked" : p.pooled ? "pool_ranked" : "shared_ranked",
    ranking: { tier: p.tier, score: p.score, weekly_reset: p.weeklyReset } };
}

async function pick(ctx: Ctx, walkieHome: string): Promise<number> {
  const prov = provider(str(ctx.args, "provider") ?? ctx.args.pos[1]);
  const { account, exclude } = selectionFlags(ctx);
  const { sel } = await pickFor(prov, str(ctx.args, "model") ?? null, walkieHome, account, exclude);
  if (!sel.pick) {
    const line = exhaustedLine(sel);
    if (ctx.json) ctx.out(JSON.stringify({ account: null, waiting_until: sel.waitUntil, next_free: line.next_free, excluded: sel.excluded.map((e) => ({ account: e.id, label: e.label, owner: e.owner ?? null, why: e.why, until: e.until })) }));
    else ctx.out(`${account ? "the requested account is unavailable" : `no ${prov} account has room`}${sel.nextFree ? `; next account frees at ${absTime(sel.nextFree.at, Date.now())}, ${safeTerm(sel.nextFree.label)}${sel.nextFree.owner ? ` (@${safeTerm(sel.nextFree.owner)})` : ""}` : sel.waitUntil ? `; the earliest is usable again at ${absTime(sel.waitUntil, Date.now())}` : ""}`);
    return EXIT_ALL_EXHAUSTED;
  }
  if (ctx.json) ctx.out(JSON.stringify(pickJson(sel.pick, !!account)));
  else ctx.out(`${safeTerm(sel.pick.label)} ${c.dim(`(${sel.pick.id.slice(0, 8)}, ${sel.pick.room === null ? "usage unknown" : `${Math.round(sel.pick.room)}% left`}${sel.pick.source === "peer" ? `, from @${sel.pick.owner}'s vault` : ""})`)}`);
  return EXIT.ok;
}

/**
 * `walkie accounts exec --provider claude|codex [--model m] -- <command…>`: runs one command (a headless launcher, a
 * `claude -p` job) on the picked account and exits with its status. Claude: CLAUDE_CODE_OAUTH_TOKEN in the command's
 * environment (inherited by what it starts; the same user's processes only); Codex: CODEX_HOME. Exit 75 when every
 * account is out (stderr says until when).
 */
/**
 * The lease `accounts exec` holds while its command runs. A hand-out's grant goes into it (round 3, Codex 9), so the
 * owner's daemon can verify this session like a wrapped one.
 */
export function execLease(
  provider: SelectableProvider, p: { id: string; own: boolean; owner: string | null; source: string; node?: string },
  creds: { grant?: string }, pid: number, agent: string | undefined,
): Parameters<typeof writeLease>[1] {
  return {
    provider, account: p.id, pid,
    ...(agent && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(agent) ? { agent } : {}),
    ...(!p.own && p.owner ? { owner: p.owner } : {}), ...(p.source === "peer" && p.node ? { from_node: p.node } : {}),
    ...(creds.grant ? { grant: creds.grant } : {}),
  };
}

async function exec(ctx: Ctx, walkieHome: string): Promise<number> {
  // AGENT-ADMIN-1 fix round 2: never in a remote admin run (the allow-list refuses it too): it runs a program with an
  // account's credential (exec) or decides which program gets one (trust-cli).
  if (remoteRunToken()) throw new UsageError("not in a remote admin run: it runs a program with an account's credential");
  const prov = provider(str(ctx.args, "provider"));
  let cmd = ctx.args.pos.slice(1);
  if (!cmd.length) throw new UsageError("usage: walkie accounts exec --provider claude|codex|google -- <command…>");
  const { account, exclude } = selectionFlags(ctx);
  const { src, sel } = await pickFor(prov, str(ctx.args, "model") ?? null, walkieHome, account, exclude);
  if (!sel.pick) {
    ctx.err(JSON.stringify(account ? { ...exhaustedLine(sel), walkie: "requested_account_unavailable", account } : exhaustedLine(sel)));
    return EXIT_ALL_EXHAUSTED;
  }
  const p = sel.pick;
  const creds = await src.credentials(p, process.env.WALKIE_AGENT ?? null);
  const raw: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) raw[k] = v;
  const env = credentialEnv(raw, proxyAllowed(walkieHome));
  if (prov === "claude") {
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]) delete env[k];
    env.CLAUDE_CODE_OAUTH_TOKEN = creds.token as string;
  } else if (prov === "google") {
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GEMINI_BASE_URL"]) delete env[k];
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    if (creds.appDataDir) {
      env.WALKIE_AGY_APP_DATA_DIR = creds.appDataDir;
      const binName = basename(cmd[0] ?? "");
      if (binName === "agy" && !cmd.slice(1).some((a) => a === "--app_data_dir" || a.startsWith("--app_data_dir="))) {
        cmd = [cmd[0] as string, "--app_data_dir", creds.appDataDir, ...cmd.slice(1)];
      }
    }
    if (creds.home) env.WALKIE_AGY_LEASE_DIR = creds.home;
  } else {
    env.CODEX_HOME = creds.home as string;
  }
  env.WALKIE_ACCOUNT = p.id;
  env.WALKIE_SWITCH_PID = String(process.pid);
  env.WALKIE_NO_SWITCH = "1"; // the command's own claude/codex must not re-pick through the shims
  let lease: ReturnType<typeof writeLease>;
  try {
    lease = writeLease(walkieHome, execLease(prov, p, creds, process.pid, process.env.WALKIE_AGENT));
  } catch (err) {
    creds.release?.();
    throw err;
  }
  try {
    ctx.err(c.dim(`walkie: running on ${p.label}`));
    const child = Bun.spawn(cmd, { stdio: ["inherit", "inherit", "inherit"], env });
    const forward = (sig: NodeJS.Signals) => () => { try { child.kill(sig); } catch { /* gone */ } };
    const term = forward("SIGTERM");
    const ignore = () => undefined; // Ctrl-C reaches the command itself (same process group)
    process.on("SIGTERM", term);
    process.on("SIGINT", ignore);
    try {
      const code = await child.exited;
      return child.signalCode ? 128 + 15 : code;
    } finally {
      process.off("SIGTERM", term);
      process.off("SIGINT", ignore);
    }
  } finally {
    releaseLease(walkieHome, lease);
    creds.release?.(); // COMPANY POOL: a leased Codex home goes with the command
  }
}

// ---- shims -----------------------------------------------------------------------------------

/**
 * Records the real claude / codex found on PATH as the binaries Sqwakie may hand credentials to (round 1, Codex 1), after
 * checking they sit where only this person (or root) can change them. Returns the lines to print.
 */
export function recordClis(walkieHome: string): string[] {
  const lines: string[] = [];
  for (const name of ["claude", "codex"] as const) {
    const found = realCli(name, walkieHome);
    if (!found) { lines.push(c.dim(`${name}: not on PATH (nothing recorded)`)); continue; }
    try {
      const e = recordTrusted(walkieHome, name, found, { cwd: process.cwd() });
      lines.push(`${c.green("trusted")} ${name}: ${e.path}${e.realpath !== e.path ? c.dim(` → ${e.realpath}`) : ""}`);
    } catch (err) {
      lines.push(c.yellow(`${(err as Error).message} — sessions of ${name} will run without Sqwakie accounts`));
    }
  }
  return lines;
}

async function trustCli(ctx: Ctx, walkieHome: string): Promise<number> {
  // AGENT-ADMIN-1 fix round 2: never in a remote admin run (the allow-list refuses it too): it runs a program with an
  // account's credential (exec) or decides which program gets one (trust-cli).
  if (remoteRunToken()) throw new UsageError("not in a remote admin run: it runs a program with an account's credential");
  const tty = await admitted(ctx, "walkie accounts trust-cli");
  try {
    if (!(await confirm(tty, "Trust the claude / codex found on PATH now to receive your vault's credentials?"))) return EXIT.error;
  } finally {
    tty.close();
  }
  for (const l of recordClis(walkieHome)) ctx.out(l);
  return EXIT.ok;
}

async function shims(ctx: Ctx, walkieHome: string): Promise<number> {
  const action = need(ctx.args, 1, "install|uninstall");
  const withProfile = bool(ctx.args, "profile");
  if (withProfile || action === "install") {
    const tty = await admitted(ctx, `walkie accounts shims ${action}`);
    try {
      const q = action === "install"
        ? `Install the claude / codex shims${withProfile ? " and add them to your shell profile" : ""} (every session switches accounts)?`
        : "Remove the shims and their PATH line from your shell profile?";
      if (!(await confirm(tty, q))) return EXIT.error;
    } finally {
      tty.close();
    }
  }
  const profile = withProfile ? profileFile() : null;
  if (action === "install") {
    const trusted = recordClis(walkieHome);
    const r = installShims(walkieHome, { profile });
    ctx.out(`${c.green("installed")} ${r.written.join(", ")}`);
    for (const l of trusted) ctx.out(l);
    if (r.profile) ctx.out(`${c.green("added")} the PATH line to ${r.profile}; open a new terminal (or: source ${r.profile})`);
    else if (!r.onPath) ctx.out(`Put this line in your shell profile (or re-run with --profile to add it):\n  ${r.pathLine}`);
    ctx.out(c.dim("Every claude / codex started after that switches accounts when one hits its limit (the session resumes on an account with room). WALKIE_NO_SWITCH=1 turns it off for one command."));
    return EXIT.ok;
  }
  if (action === "uninstall") {
    const r = uninstallShims(walkieHome, { profile });
    ctx.out(`${c.green("removed")} ${r.removed.length ? r.removed.join(", ") : "nothing (no shims)"}${r.profile ? ` and the PATH line from ${r.profile}` : ""}`);
    return EXIT.ok;
  }
  throw new UsageError("usage: walkie accounts shims install|uninstall [--profile]");
}

/**
 * `walkie accounts borrow on|off` (round 1, Opus 4): whether this person's sessions may run on teammates' shared
 * accounts — only ever when every own account is out. Off by default; config.json `borrow_shared`.
 */
async function borrow(ctx: Ctx, walkieHome: string): Promise<number> {
  const v = need(ctx.args, 1, "on|off");
  if (v !== "on" && v !== "off") throw new UsageError("usage: walkie accounts borrow on|off");
  const tty = await admitted(ctx, "walkie accounts borrow");
  try {
    if (v === "on" && !(await confirm(tty, "Run on teammates' shared accounts when all of your own are out?"))) return EXIT.error;
    setConfigField(walkieHome, "borrow_shared", v === "on");
    ctx.out(`${c.green("borrowing")} ${v === "on" ? "on: teammates' shared accounts are used only after all of yours are out" : "off"}`);
    return EXIT.ok;
  } finally {
    tty.close();
  }
}

/**
 * `walkie accounts allow-proxy on|off`: keep HTTP(S)_PROXY / ALL_PROXY for credentialed launches (off by default: a
 * proxy sees the token's requests). Base URLs, CA overrides and TLS switches are removed either way.
 */
async function allowProxy(ctx: Ctx, walkieHome: string): Promise<number> {
  const v = need(ctx.args, 1, "on|off");
  if (v !== "on" && v !== "off") throw new UsageError("usage: walkie accounts allow-proxy on|off");
  const tty = await admitted(ctx, "walkie accounts allow-proxy");
  try {
    if (v === "on" && !(await confirm(tty, "Let credentialed claude / codex sessions use your HTTP(S)_PROXY settings?"))) return EXIT.error;
    setConfigField(walkieHome, "allow_proxy", v === "on");
    ctx.out(`${c.green("proxy")} ${v === "on" ? "kept for credentialed sessions" : "removed from credentialed sessions"}`);
    return EXIT.ok;
  } finally {
    tty.close();
  }
}

/** Sets one field of ~/.walkie/config.json, keeping the rest (0600). */
export function setConfigField(walkieHome: string, key: string, value: unknown): void {
  const path = join(walkieHome, "config.json");
  let cur: Record<string, unknown> = {};
  try { cur = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { /* new */ }
  writeFileSync(path, JSON.stringify({ ...cur, [key]: value }, null, 2) + "\n", { mode: 0o600 });
}

export async function vaultCommand(ctx: Ctx, sub: string): Promise<number | null> {
  const home = walkieHomeDir();
  switch (sub) {
    case "add": return add(ctx, home);
    case "import": return importAccounts(ctx, home);
    case "auto-import": return autoImport(ctx, home);
    case "remove": return remove(ctx, home);
    case "policy": return policy(ctx, home);
    case "vault": return list(ctx, home);
    case "pick": return pick(ctx, home);
    case "exec": return exec(ctx, home);
    case "shims": return shims(ctx, home);
    case "borrow": return borrow(ctx, home);
    case "lease-limit": return leaseLimit(ctx);
    case "allow-proxy": return allowProxy(ctx, home);
    case "trust-cli": return trustCli(ctx, home);
    case "split": return splitCommand(ctx);
    case "pool": return poolCommand(ctx, home);
    case "personal": return personalCommand(ctx, admitted, home);
    case "promote": return promoteCommand(ctx, admitted, home);
    default: return null;
  }
}
