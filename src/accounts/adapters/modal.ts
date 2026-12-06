// Modal accounts, billing spend/credits & live GPU container adapter.
//   identify: vaulted ~/.walkie/vault/modal/<id>/{token.json,meta.json}, else local ~/.modal.toml profiles
//             and ~/keys/modal-token.env.
//   poll:     invokes the local `modal` CLI with a minimal sanitized env allow-list and credentials passed ONLY
//             via MODAL_TOKEN_ID / MODAL_TOKEN_SECRET (MODAL_CONFIG_PATH=/dev/null — never on argv):
//               - modal token info (workspace id + handle; cached 1h per token_id hash)
//               - modal billing summary --json (metered, credits applied, net billed USD)
//               - modal container list --json (active container count)
//               - modal billing report --for "this month" --show-resources --json (normalized GPU types)
// Never prints or leaks any token_id, token_secret, or raw CLI stderr; vaulted credentials enforce O_NOFOLLOW + 0700/0600.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { CLOUD_ACCELERATORS, PLAN_RE, type CloudAccelerator, type CloudUsage } from "../../protocol/accounts.ts";
import { accountId, maskHandle } from "../mask.ts";
import { unknownReading, type Identity, type Login, type Reading } from "../types.ts";
import { inferredVaultHome, readVaultCredential } from "../vault/vault-path.ts";

const MAX_CRED_BYTES = 64 * 1024;
const MAX_CLI_BYTES = 256 * 1024;
const CLI_TIMEOUT_MS = 15_000;
const KILL_GRACE_MS = 1_000;
const POLL_IDLE_MS = 5 * 60_000;
const POLL_ACTIVE_MS = 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const RELOGIN_RETRY_MS = 15 * 60_000;
const TOKEN_INFO_TTL_MS = 60 * 60_000;
const MONTH_S = 30 * 86_400;
const MIN_TOKEN_LEN = 8;

export interface ModalCredential {
  tokenId: string;
  tokenSecret: string;
  profile?: string;
}

export interface ModalTokenInfo {
  workspaceName: string | null;
  workspaceId: string | null;
  userName: string | null;
}

export interface ModalRunResult {
  ok: boolean;
  code: number;
  stdout: string;
  stderr: string;
  notFound?: boolean;
  timedOut?: boolean;
}

export type ModalRunner = (
  args: readonly string[],
  creds: Pick<ModalCredential, "tokenId" | "tokenSecret">,
  timeoutMs: number,
) => Promise<ModalRunResult>;

/** In-memory cache of `modal token info` keyed by sha256(token_id). */
const infoCache = new Map<string, { info: ModalTokenInfo; at: number }>();

export function clearModalInfoCache(): void {
  infoCache.clear();
}

export const localModalTomlPath = (home: string): string => join(home, ".modal.toml");
export const localModalEnvPath = (home: string): string => join(home, "keys", "modal-token.env");

/** Reads a user-owned local file through a single open fd (eliminating TOCTOU). */
function readOwnedFile(path: string, requirePrivate: boolean, maxBytes = MAX_CRED_BYTES): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, constants.O_RDONLY);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    if (process.getuid && st.uid !== process.getuid()) return null;
    if (requirePrivate && (st.mode & 0o077) !== 0) return null;
    return readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Strips TOML `#` comments only outside quoted string literals. */
function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#") return line.slice(0, i);
  }
  return line;
}

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).trim();
  }
  return t;
}

/** Parses ~/.modal.toml profile sections for token_id / token_secret pairs. */
export function parseModalToml(text: string): Array<ModalCredential & { profile: string; active: boolean }> {
  const out: Array<ModalCredential & { profile: string; active: boolean }> = [];
  let section: string | null = null;
  let tokenId = "";
  let tokenSecret = "";
  let active = false;
  const flush = () => {
    if (section && tokenId.length >= MIN_TOKEN_LEN && tokenSecret.length >= MIN_TOKEN_LEN) {
      out.push({ profile: section, tokenId, tokenSecret, active });
    }
    tokenId = "";
    tokenSecret = "";
    active = false;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const sec = /^\[([^\]]+)\]$/.exec(line);
    if (sec) {
      flush();
      section = unquote(sec[1] ?? "");
      continue;
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = unquote(line.slice(eq + 1));
    if (k === "token_id") tokenId = v;
    else if (k === "token_secret") tokenSecret = v;
    else if (k === "active") active = v.toLowerCase() === "true";
  }
  flush();
  return out.sort((a, b) => Number(b.active) - Number(a.active));
}

/** Parses dotenv-style MODAL_TOKEN_ID / MODAL_TOKEN_SECRET text. */
export function parseModalEnv(text: string): ModalCredential | null {
  let tokenId = "";
  let tokenSecret = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).replace(/^\s*export\s+/, "").trim();
    if (!line) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = unquote(line.slice(eq + 1));
    if (k === "MODAL_TOKEN_ID") tokenId = v;
    else if (k === "MODAL_TOKEN_SECRET") tokenSecret = v;
  }
  if (tokenId.length >= MIN_TOKEN_LEN && tokenSecret.length >= MIN_TOKEN_LEN) return { tokenId, tokenSecret };
  return null;
}

/** Parses JSON, dotenv, or TOML input into a Modal token pair (for CLI add and vault reads). */
export function parseModalCredentialInput(raw: string, profile?: string): ModalCredential | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_CRED_BYTES) return null;
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const tokenId = typeof obj.token_id === "string"
        ? obj.token_id.trim()
        : typeof obj.MODAL_TOKEN_ID === "string"
          ? obj.MODAL_TOKEN_ID.trim()
          : "";
      const tokenSecret = typeof obj.token_secret === "string"
        ? obj.token_secret.trim()
        : typeof obj.MODAL_TOKEN_SECRET === "string"
          ? obj.MODAL_TOKEN_SECRET.trim()
          : "";
      if (tokenId.length >= MIN_TOKEN_LEN && tokenSecret.length >= MIN_TOKEN_LEN) return { tokenId, tokenSecret };
      return null;
    } catch {
      return null;
    }
  }
  const fromEnv = parseModalEnv(trimmed);
  if (fromEnv) return fromEnv;
  const profiles = parseModalToml(trimmed);
  if (!profiles.length) return null;
  if (profile) {
    const found = profiles.find((p) => p.profile === profile);
    return found ? { tokenId: found.tokenId, tokenSecret: found.tokenSecret, profile: found.profile } : null;
  }
  const picked = profiles[0]!;
  return { tokenId: picked.tokenId, tokenSecret: picked.tokenSecret, profile: picked.profile };
}

/** Discovers all distinct local Modal logins from ~/.modal.toml and ~/keys/modal-token.env (deduped by token_id). */
export function discoverLocalModalDirs(home: string): string[] {
  const seenTokens = new Set<string>();
  const dirs: string[] = [];
  const tomlPath = localModalTomlPath(home);
  const tomlText = readOwnedFile(tomlPath, false);
  if (tomlText) {
    for (const p of parseModalToml(tomlText)) {
      if (seenTokens.has(p.tokenId)) continue;
      seenTokens.add(p.tokenId);
      dirs.push(`${tomlPath}#${p.profile}`);
    }
  }
  const envPath = localModalEnvPath(home);
  const envText = readOwnedFile(envPath, true);
  if (envText) {
    const envCred = parseModalEnv(envText);
    if (envCred && !seenTokens.has(envCred.tokenId)) {
      seenTokens.add(envCred.tokenId);
      dirs.push(envPath);
    }
  }
  return dirs;
}

export function hasLocalModalLogin(home: string): boolean {
  return discoverLocalModalDirs(home).length > 0;
}

const MetaSchema = z.object({
  sub: z.string().min(1).max(128),
  label: z.string().min(1).max(48),
  plan: z.string().max(24).nullable().optional(),
  credit_limit_usd: z.number().min(0).max(10_000_000).nullable().optional(),
});

export function readModalVaultMeta(login: Login, walkieHome?: string): z.infer<typeof MetaSchema> | null {
  const vault = inferredVaultHome("modal", login.dir);
  if (!login.vault && !vault) return null;
  const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
  const vh = vault?.home ?? login.dir;
  const metaText = readVaultCredential(wh, "modal", vh, "meta.json", 16 * 1024);
  if (!metaText) return null;
  try {
    const parsed = MetaSchema.safeParse(JSON.parse(metaText));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function readModalCredential(
  login: Login,
  home: string,
  walkieHome?: string,
  refusal: (reason: string) => void = () => undefined,
): ModalCredential | null {
  const vault = inferredVaultHome("modal", login.dir);
  if (login.vault || vault) {
    const wh = walkieHome ?? vault?.walkieHome ?? join(login.dir, "..", "..", "..");
    const vh = vault?.home ?? login.dir;
    const text = readVaultCredential(wh, "modal", vh, "token.json", MAX_CRED_BYTES, refusal);
    return text ? parseModalCredentialInput(text) : null;
  }
  const dir = login.dir;
  const hash = dir.lastIndexOf("#");
  if (hash > 0 && dir.slice(0, hash).endsWith(".modal.toml")) {
    const file = dir.slice(0, hash);
    const profile = dir.slice(hash + 1);
    const text = readOwnedFile(file, false);
    if (!text) return null;
    const found = parseModalToml(text).find((p) => p.profile === profile);
    return found ? { tokenId: found.tokenId, tokenSecret: found.tokenSecret, profile: found.profile } : null;
  }
  if (dir === localModalEnvPath(home) || dir.endsWith(".env")) {
    const text = readOwnedFile(dir, true);
    return text ? parseModalEnv(text) : null;
  }
  const tomlText = readOwnedFile(localModalTomlPath(home), false);
  if (tomlText) {
    const first = parseModalToml(tomlText)[0];
    if (first) return { tokenId: first.tokenId, tokenSecret: first.tokenSecret, profile: first.profile };
  }
  const envText = readOwnedFile(localModalEnvPath(home), true);
  return envText ? parseModalEnv(envText) : null;
}

export function identifyModal(login: Login, home: string, walkieHome?: string): Identity | null {
  const meta = readModalVaultMeta(login, walkieHome);
  if (meta) {
    return {
      provider: "modal",
      id: accountId("modal", "ws", meta.sub),
      label: meta.label,
      plan: meta.plan && PLAN_RE.test(meta.plan) ? meta.plan : null,
    };
  }
  const cred = readModalCredential(login, home, walkieHome);
  if (!cred) return null;
  const digest = createHash("sha256").update(cred.tokenId).digest("hex").slice(0, 12);
  return {
    provider: "modal",
    id: accountId("modal", "login", login.dir, digest),
    label: "Modal account",
    plan: null,
    pending: true,
  };
}

/** Verifies that a candidate binary is a regular executable owned by current user or root and not group/world writable. */
function isSafeExecutable(path: string): boolean {
  try {
    const real = realpathSync(path);
    const st = statSync(real);
    if (!st.isFile()) return false;
    if ((st.mode & 0o111) === 0) return false;
    if ((st.mode & 0o022) !== 0) return false;
    if (process.getuid && st.uid !== 0 && st.uid !== process.getuid()) return false;
    return true;
  } catch {
    return false;
  }
}

export function findModalBinary(home = homedir()): string | null {
  const candidates = [
    join(home, ".local", "bin", "modal"),
    "/opt/homebrew/bin/modal",
    "/usr/local/bin/modal",
    Bun.which("modal") ?? "",
  ].filter(Boolean);
  for (const c of candidates) {
    if (isSafeExecutable(c)) return c;
  }
  return null;
}

async function readStreamCapped(stream: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const room = maxBytes - total;
      if (room <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      const slice = value.byteLength > room ? value.subarray(0, room) : value;
      chunks.push(slice);
      total += slice.byteLength;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch { /* killed/closed */ }
  return Buffer.concat(chunks).toString("utf8");
}

const ALLOWED_CHILD_ENV = ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR"] as const;

export function defaultModalRunner(home = homedir()): ModalRunner {
  return async (args, creds, timeoutMs) => {
    const bin = findModalBinary(home);
    if (!bin) {
      return { ok: false, code: 127, stdout: "", stderr: "modal CLI not found", notFound: true };
    }
    // Strictly minimal allow-list: never inherit PYTHONPATH, PYTHONSTARTUP, MODAL_SERVER_URL, SSL_CERT_FILE,
    // HTTP_PROXY, DYLD_*, or unrelated secrets alongside vaulted Modal credentials.
    const env: Record<string, string> = {};
    for (const k of ALLOWED_CHILD_ENV) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }
    env.HOME ??= home;
    env.MODAL_TOKEN_ID = creds.tokenId;
    env.MODAL_TOKEN_SECRET = creds.tokenSecret;
    env.MODAL_CONFIG_PATH = "/dev/null";
    env.NO_COLOR = "1";
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([bin, ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    } catch {
      return { ok: false, code: 127, stdout: "", stderr: "failed to spawn modal CLI", notFound: true };
    }
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill("SIGTERM"); } catch { /* exited */ }
      killTimer = setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch { /* exited */ }
      }, KILL_GRACE_MS);
    }, timeoutMs);
    try {
      const finished = Promise.all([
        readStreamCapped(proc.stdout as ReadableStream<Uint8Array> | null, MAX_CLI_BYTES),
        readStreamCapped(proc.stderr as ReadableStream<Uint8Array> | null, 16 * 1024),
        proc.exited,
      ]);
      const hardCap = Bun.sleep(timeoutMs + KILL_GRACE_MS + 1_500).then(() => {
        timedOut = true;
        try { proc.kill("SIGKILL"); } catch { /* exited */ }
        return ["", "modal CLI timed out", 124] as [string, string, number];
      });
      const [stdout, stderr, code] = await Promise.race([finished, hardCap]);
      return { ok: !timedOut && code === 0, code: timedOut ? 124 : code, stdout, stderr, ...(timedOut ? { timedOut: true } : {}) };
    } finally {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
    }
  };
}

export function parseModalTokenInfo(stdout: string): ModalTokenInfo {
  const wsWithId = /Workspace:\s*(.+?)\s*\((ac-[A-Za-z0-9_-]+)\)/i.exec(stdout);
  const wsPlain = wsWithId ? null : /Workspace:\s*([^\r\n(]+)/i.exec(stdout);
  const userWithId = /User:\s*(.+?)\s*\((us-[A-Za-z0-9_-]+)\)/i.exec(stdout);
  return {
    workspaceName: wsWithId?.[1]?.trim() ?? wsPlain?.[1]?.trim() ?? null,
    workspaceId: wsWithId?.[2]?.trim() ?? null,
    userName: userWithId?.[1]?.trim() ?? null,
  };
}

function isModalAuthError(text: string): boolean {
  return /token missing|unauthenticated|invalid token|token revoked|expired token|authentication failed|not authenticated|\bstatus(?:_code)?[:=\s]+401\b|\bhttp\s+401\b/i.test(text);
}

/** Fixed, non-leaking error code for daemon logs (never echoes workspace names, IDs, or paths from stderr). */
function fixedModalError(cmd: string, res: ModalRunResult): string {
  if (res.notFound) return "modal CLI not found";
  if (res.timedOut) return `modal ${cmd} timed out`;
  if (isModalAuthError(`${res.stderr}\n${res.stdout}`)) return `modal ${cmd} authentication failed`;
  return `modal ${cmd} exited ${res.code}`;
}

export async function fetchModalTokenInfo(
  cred: Pick<ModalCredential, "tokenId" | "tokenSecret">,
  runner: ModalRunner = defaultModalRunner(),
): Promise<{ ok: true; info: ModalTokenInfo } | { ok: false; authFailed: boolean; notFound?: boolean; error: string }> {
  const res = await runner(["token", "info"], cred, CLI_TIMEOUT_MS);
  if (res.notFound) return { ok: false, authFailed: false, notFound: true, error: "modal CLI not found" };
  if (!res.ok) {
    const authFailed = isModalAuthError(`${res.stderr}\n${res.stdout}`);
    return { ok: false, authFailed, error: fixedModalError("token info", res) };
  }
  return { ok: true, info: parseModalTokenInfo(res.stdout) };
}

/** Extracts a top-level JSON object or array even when CLI warnings precede or follow it. */
export function parseJsonFromCli(stdout: string): unknown {
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error("empty JSON output");
  try {
    return JSON.parse(trimmed);
  } catch { /* fall through to boundary scan */ }
  // Scan candidate JSON starts (`{` or `[` at start of string or start of a line) and matching ends from the right.
  const starts: number[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if ((ch === "{" || ch === "[") && (i === 0 || trimmed[i - 1] === "\n")) {
      starts.push(i);
    }
  }
  for (const s of starts) {
    const closeCh = trimmed[s] === "{" ? "}" : "]";
    let end = trimmed.lastIndexOf(closeCh);
    while (end > s) {
      try {
        return JSON.parse(trimmed.slice(s, end + 1));
      } catch {
        end = trimmed.lastIndexOf(closeCh, end - 1);
      }
    }
  }
  throw new Error("invalid JSON output");
}

const GPU_NORM: ReadonlyArray<[RegExp, CloudAccelerator]> = [
  [/\bB200\b/i, "B200"],
  [/\bH200\b/i, "H200"],
  [/\bH100\b/i, "H100"],
  [/\bA100\b/i, "A100"],
  [/\bL40S\b/i, "L40S"],
  [/\bA10G\b/i, "A10G"],
  [/\bL4\b/i, "L4"],
  [/\bT4\b/i, "T4"],
  [/\bP100\b/i, "P100"],
  [/\bTPU\b/i, "TPU"],
];
const CLOUD_ACCEL_SET: ReadonlySet<string> = new Set(CLOUD_ACCELERATORS);

export function normalizeCloudAccelerator(raw: unknown): CloudAccelerator | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!t) return null;
  for (const [re, canon] of GPU_NORM) {
    if (re.test(t)) return canon;
  }
  const upper = t.toUpperCase();
  return CLOUD_ACCEL_SET.has(upper) ? (upper as CloudAccelerator) : null;
}

function numVal(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function round1(n: number): number { return Math.round(n * 10) / 10; }
function round2(n: number): number { return Math.round(n * 100) / 100; }

function nextUtcMonthStartMs(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
}

export interface ModalPollOutcome {
  reading: Reading;
  cloudUsage?: CloudUsage;
  identity?: Identity;
  measured?: true;
  nextInMs: number;
  backoffMs: number;
  error?: string;
}

export async function pollModalAccount(
  login: Login,
  identity: Identity,
  prev: Reading | null,
  backoffMs: number,
  deps: { now: number; home: string; walkieHome?: string; runner?: ModalRunner },
): Promise<ModalPollOutcome> {
  let refusal: string | undefined;
  const cred = readModalCredential(login, deps.home, deps.walkieHome, (r) => { refusal = r; });
  if (!cred) {
    return {
      reading: unknownReading(deps.now, "no_token"),
      nextInMs: POLL_IDLE_MS,
      backoffMs: 0,
      ...(refusal ? { error: refusal } : {}),
    };
  }
  const runner = deps.runner ?? defaultModalRunner(deps.home || homedir());
  const meta = readModalVaultMeta(login, deps.walkieHome);

  // Resolve workspace identity via cached `modal token info` (always on pending or cache expiry).
  const cacheKey = createHash("sha256").update(cred.tokenId).digest("hex").slice(0, 24);
  const cached = infoCache.get(cacheKey);
  let info: ModalTokenInfo | null = cached && deps.now - cached.at < TOKEN_INFO_TTL_MS ? cached.info : null;
  if (!info || identity.pending) {
    const infoRes = await fetchModalTokenInfo(cred, runner);
    if (!infoRes.ok) {
      if (infoRes.notFound) {
        return {
          reading: unknownReading(deps.now, "no_usage_api"),
          nextInMs: 60 * 60_000,
          backoffMs: 0,
          error: infoRes.error,
        };
      }
      if (infoRes.authFailed) {
        return {
          reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
          nextInMs: RELOGIN_RETRY_MS,
          backoffMs: 0,
          error: infoRes.error,
        };
      }
      const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
      return {
        reading: prev ? { ...prev, check_reason: "http_error" } : unknownReading(deps.now, "http_error"),
        nextInMs: nextBackoff,
        backoffMs: nextBackoff,
        error: infoRes.error,
      };
    }
    info = infoRes.info;
    infoCache.set(cacheKey, { info, at: deps.now });
  }

  const stableSub = info.workspaceId ?? meta?.sub ?? createHash("sha256").update(cred.tokenId).digest("hex").slice(0, 16);
  const stableId = accountId("modal", "ws", stableSub);
  const label = identity.label.includes("@")
    ? identity.label
    : maskHandle(info.workspaceName ?? info.userName) ?? identity.label;
  const verifiedIdentity: Identity = {
    provider: "modal",
    id: stableId,
    label,
    plan: identity.plan ?? (meta?.plan && PLAN_RE.test(meta.plan) ? meta.plan : null),
  };

  const [summaryRes, containersRes, reportRes] = await Promise.all([
    runner(["billing", "summary", "--json"], cred, CLI_TIMEOUT_MS),
    runner(["container", "list", "--json"], cred, CLI_TIMEOUT_MS),
    runner(["billing", "report", "--for", "this month", "--show-resources", "--json"], cred, CLI_TIMEOUT_MS),
  ]);

  if (summaryRes.notFound) {
    return {
      reading: unknownReading(deps.now, "no_usage_api"),
      identity: verifiedIdentity,
      nextInMs: 60 * 60_000,
      backoffMs: 0,
      error: "modal CLI not found",
    };
  }
  if (!summaryRes.ok) {
    if (isModalAuthError(`${summaryRes.stderr}\n${summaryRes.stdout}`)) {
      infoCache.delete(cacheKey);
      return {
        reading: { ...unknownReading(deps.now, "login_expired"), state: "relogin" },
        identity: verifiedIdentity,
        nextInMs: RELOGIN_RETRY_MS,
        backoffMs: 0,
        error: fixedModalError("billing summary", summaryRes),
      };
    }
    const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
    return {
      reading: prev ? { ...prev, check_reason: "http_error" } : unknownReading(deps.now, "http_error"),
      identity: verifiedIdentity,
      nextInMs: nextBackoff,
      backoffMs: nextBackoff,
      error: fixedModalError("billing summary", summaryRes),
    };
  }

  let meteredUsd = 0;
  let billedUsd = 0;
  let creditsUsedUsd = 0;
  try {
    const parsed = parseJsonFromCli(summaryRes.stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("expected summary object");
    }
    const summary = parsed as Record<string, unknown>;
    const meteredRaw = numVal(summary.metered_cost);
    if (meteredRaw === null) throw new Error("missing metered_cost");
    meteredUsd = round2(Math.max(0, meteredRaw));
    billedUsd = round2(Math.max(0, numVal(summary.billed_cost) ?? 0));
    const adj = summary.adjustments && typeof summary.adjustments === "object"
      ? (summary.adjustments as Record<string, unknown>)
      : {};
    const rawCredits = numVal(adj.credits) ?? 0;
    creditsUsedUsd = round2(Math.abs(Math.min(0, rawCredits)));
  } catch {
    const nextBackoff = Math.min(MAX_BACKOFF_MS, Math.max(POLL_IDLE_MS, backoffMs * 2 || POLL_IDLE_MS));
    return {
      reading: prev ? { ...prev, check_reason: "http_error" } : unknownReading(deps.now, "http_error"),
      identity: verifiedIdentity,
      nextInMs: nextBackoff,
      backoffMs: nextBackoff,
      error: "modal billing summary returned unreadable JSON",
    };
  }

  let activeJobs = 0;
  if (containersRes.ok) {
    try {
      const list = parseJsonFromCli(containersRes.stdout);
      if (Array.isArray(list)) activeJobs = Math.min(512, list.length);
    } catch { /* best-effort */ }
  }

  const gpus = new Set<CloudAccelerator>();
  if (reportRes.ok) {
    try {
      const rows = parseJsonFromCli(reportRes.stdout);
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (!row || typeof row !== "object") continue;
          const r = row as Record<string, unknown>;
          const acc = normalizeCloudAccelerator(r.resource ?? r.gpu ?? r.accelerator);
          if (acc && acc !== "CPU") gpus.add(acc);
        }
      }
    } catch { /* best-effort */ }
  }

  const creditLimitUsd = typeof meta?.credit_limit_usd === "number" && meta.credit_limit_usd > 0
    ? round2(meta.credit_limit_usd)
    : undefined;
  const windows: Reading["windows"] = [];
  if (creditLimitUsd !== undefined) {
    const usedPct = round1(Math.max(0, Math.min(100, (creditsUsedUsd / creditLimitUsd) * 100)));
    windows.push({
      kind: "other",
      used_pct: usedPct,
      resets_at: nextUtcMonthStartMs(deps.now),
      window_s: MONTH_S,
      scope: "Credits",
    });
  }

  const cloudUsage: CloudUsage = {
    active_jobs: activeJobs,
    ...(gpus.size ? { accelerators: [...gpus].slice(0, 16) } : {}),
    metered_usd: meteredUsd,
    credits_used_usd: creditsUsedUsd,
    billed_usd: billedUsd,
    ...(creditLimitUsd !== undefined ? { credit_limit_usd: creditLimitUsd } : {}),
  };

  const reading: Reading = {
    at: deps.now,
    state: "ok",
    reason: null,
    source: "api",
    windows,
    until: null,
  };

  return {
    reading,
    cloudUsage,
    identity: verifiedIdentity,
    measured: true,
    nextInMs: activeJobs > 0 ? POLL_ACTIVE_MS : POLL_IDLE_MS,
    backoffMs: 0,
  };
}
