// Google OAuth2 + Colab Compute HTTP client.
// Fixed HTTPS origins only (no redirects, bounded responses, scrubbed errors so tokens never appear in logs/errors).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { scrubMessage } from "../../integrations/scrub.ts";
import { GoogleAccelerator } from "../../protocol/accounts.ts";
import type { GoogleVmShape, GoogleVmVariant } from "../../protocol/google-compute.ts";
import type { FetchLike } from "../../accounts/http.ts";

export const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
export const GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
export const COLAB_DOMAIN = "https://colab.research.google.com";
export const COLAB_REMOTE_REDIRECT_URI = "https://sdk.cloud.google.com/applicationdefaultauthcode.html";

export const COLAB_PUBLIC_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/drive.file",
] as const;

const XSSI_PREFIX = ")]}'\n";
const MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
export const COLAB_KEEP_ALIVE_TIMEOUT_MS = 10_000;

export type GoogleClientErrorCode =
  | "unauthorized"
  | "scope_denied"
  | "not_entitled"
  | "too_many_assignments"
  | "capacity_unavailable"
  | "not_found"
  | "invalid_grant"
  | "http_error"
  | "bad_response"
  | "network_error";

export class GoogleClientError extends Error {
  constructor(
    readonly code: GoogleClientErrorCode,
    readonly status: number,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "GoogleClientError";
  }
}

export interface GoogleOAuthCredential {
  token?: string | null;
  refresh_token?: string | null;
  token_uri?: string | null;
  client_id?: string | null;
  client_secret?: string | null;
  scopes?: string[];
  account?: string | null;
  expiry?: string | null;
  /** Alternative Gemini CLI oauth_creds.json fields */
  access_token?: string | null;
  expiry_date?: number | null;
  id_token?: string | null;
}

export interface GoogleOAuthClientConfig {
  client_id: string;
  client_secret: string;
  auth_uri?: string;
  token_uri?: string;
}

export interface GoogleUserInfo {
  id: string;
  email: string;
  name: string | null;
}

export interface ColabCcuInfo {
  currentBalance: number;
  consumptionRateHourly: number;
  assignmentsCount: number;
  eligibleGpus: GoogleAccelerator[];
  eligibleTpus: GoogleAccelerator[];
}

export interface ColabRuntimeProxyInfo {
  token: string;
  tokenExpiresInSeconds: number;
  url: string;
}

export interface ColabAssignment {
  endpoint: string;
  accelerator: GoogleAccelerator;
  variant: GoogleVmVariant;
  machineShape: GoogleVmShape;
  runtimeProxyInfo: ColabRuntimeProxyInfo;
}

export function stripXssiPrefix(raw: string): string {
  return raw.startsWith(XSSI_PREFIX) ? raw.slice(XSSI_PREFIX.length) : raw;
}

/** Colab's notebook hash encoding: UUID with '-' -> '_' and '.' padding to length 44 (matches google-colab-cli). */
export function uuidToWebSafeBase64(uuid = randomUUID()): string {
  const transformed = uuid.replace(/-/g, "_");
  const padding = ".".repeat(Math.max(0, 44 - uuid.length));
  return transformed + padding;
}

const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "https://oauth2.googleapis.com",
  "https://www.googleapis.com",
  COLAB_DOMAIN,
]);

function assertAllowedUrl(url: string): URL {
  const parsed = new URL(url);
  if (!ALLOWED_ORIGINS.has(parsed.origin)) {
    throw new GoogleClientError("http_error", 0, `refused disallowed Google URL origin: ${parsed.origin}`);
  }
  return parsed;
}

async function readBounded(res: Response, max = MAX_BODY_BYTES): Promise<string> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new GoogleClientError("bad_response", res.status, "Google response too large");
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new GoogleClientError("bad_response", res.status, "Google response too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isScopeErrorBody(body: string): boolean {
  return body.includes("SCOPE_NOT_PERMITTED") || body.includes("insufficient authentication scopes");
}

function classifyHttpError(status: number, body: string, secrets: readonly string[]): GoogleClientError {
  const clean = (msg: string) => scrubMessage(msg, secrets, 180);
  if (status === 401) return new GoogleClientError("unauthorized", 401, clean("Google authentication expired or unauthorized (HTTP 401)"));
  if (status === 403 && isScopeErrorBody(body)) {
    return new GoogleClientError("scope_denied", 403, clean("Google OAuth token is missing required Colab scopes (HTTP 403)"));
  }
  if (status === 404) return new GoogleClientError("not_found", 404, clean("Colab assignment not found (HTTP 404)"));
  if (status === 412) return new GoogleClientError("too_many_assignments", 412, clean("Google account reached maximum active Colab VMs (HTTP 412)"), true);
  if (status === 400) return new GoogleClientError("not_entitled", 400, clean("Colab rejected the requested accelerator or account entitlement (HTTP 400)"), true);
  if (status === 429 || status === 503) {
    return new GoogleClientError("capacity_unavailable", status, clean(`Colab capacity or quota temporarily unavailable (HTTP ${status})`), true);
  }
  return new GoogleClientError("http_error", status, clean(`Google request failed (HTTP ${status})`), status >= 500);
}

async function googleRequest(
  fetchFn: FetchLike,
  url: string,
  opts: {
    method?: "GET" | "POST";
    headers?: Record<string, string>;
    body?: string;
    secrets?: readonly string[];
    timeoutMs?: number;
  } = {},
): Promise<{ status: number; text: string }> {
  assertAllowedUrl(url);
  const secrets = (opts.secrets ?? []).filter(Boolean);
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: opts.method ?? "GET",
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: {
        Accept: "application/json",
        ...opts.headers,
      },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
    });
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
    throw new GoogleClientError("network_error", 0, scrubMessage(`Google request failed (${name})`, secrets, 160), true);
  }
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => undefined);
    throw new GoogleClientError("http_error", res.status, "Google endpoint redirected (refused)");
  }
  const text = await readBounded(res);
  if (!res.ok) throw classifyHttpError(res.status, text, secrets);
  return { status: res.status, text };
}

const TokenRefreshSchema = z.object({
  access_token: z.string().min(8),
  expires_in: z.number().positive().optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
});

/** Exchanges a Google OAuth2 refresh_token for a fresh access_token via https://oauth2.googleapis.com/token. */
export async function refreshGoogleOAuthToken(
  fetchFn: FetchLike,
  cred: Pick<GoogleOAuthCredential, "refresh_token" | "client_id" | "client_secret" | "token_uri">,
  now = Date.now(),
): Promise<{ accessToken: string; expiresAt: number }> {
  if (!cred.refresh_token || !cred.client_id || !cred.client_secret) {
    throw new GoogleClientError("unauthorized", 401, "Google credential cannot be refreshed (missing refresh_token/client_id/client_secret)");
  }
  if (cred.token_uri && cred.token_uri !== GOOGLE_OAUTH_TOKEN_URL) {
    throw new GoogleClientError("http_error", 0, "refused non-Google OAuth token_uri");
  }
  const secrets = [cred.refresh_token, cred.client_secret];
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: cred.refresh_token,
    client_id: cred.client_id,
    client_secret: cred.client_secret,
  });
  let res: Response;
  try {
    res = await fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
    throw new GoogleClientError("network_error", 0, scrubMessage(`Google token refresh failed (${name})`, secrets, 160), true);
  }
  const text = await readBounded(res);
  if (!res.ok) {
    if (res.status === 400 || res.status === 401) {
      if (text.includes("invalid_grant")) {
        throw new GoogleClientError("invalid_grant", res.status, "Google refresh token was revoked or expired (invalid_grant)");
      }
      throw new GoogleClientError("unauthorized", res.status, `Google token refresh rejected (HTTP ${res.status})`);
    }
    throw classifyHttpError(res.status, text, secrets);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new GoogleClientError("bad_response", res.status, "Google token refresh returned invalid JSON");
  }
  const ok = TokenRefreshSchema.safeParse(parsed);
  if (!ok.success) throw new GoogleClientError("bad_response", res.status, "Google token refresh response missing access_token");
  const expiresInMs = Math.max(60, Math.min(86_400, ok.data.expires_in ?? 3600)) * 1000;
  return { accessToken: ok.data.access_token, expiresAt: now + expiresInMs };
}

/** Builds the remote copy-paste OAuth2 consent URL (same flow as google-colab-cli / gcloud). */
export function buildColabOAuthUrl(client: GoogleOAuthClientConfig): string {
  const url = new URL(client.auth_uri || GOOGLE_OAUTH_AUTH_URL);
  url.searchParams.set("client_id", client.client_id);
  url.searchParams.set("redirect_uri", COLAB_REMOTE_REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", COLAB_PUBLIC_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("token_usage", "remote");
  return url.toString();
}

const ExchangeSchema = z.object({
  access_token: z.string().min(8),
  refresh_token: z.string().min(8).optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
  token_type: z.string().optional(),
});

/** Exchanges a copy-pasted OAuth2 authorization code into a persistable colab-cli-compatible token.json object. */
export async function exchangeColabOAuthCode(
  fetchFn: FetchLike,
  client: GoogleOAuthClientConfig,
  code: string,
  now = Date.now(),
): Promise<GoogleOAuthCredential> {
  const secrets = [client.client_secret, code];
  const form = new URLSearchParams({
    code: code.trim(),
    client_id: client.client_id,
    client_secret: client.client_secret,
    redirect_uri: COLAB_REMOTE_REDIRECT_URI,
    grant_type: "authorization_code",
  });
  let res: Response;
  try {
    res = await fetchFn(GOOGLE_OAUTH_TOKEN_URL, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: form.toString(),
    });
  } catch (err) {
    const name = err instanceof Error && /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
    throw new GoogleClientError("network_error", 0, scrubMessage(`Google OAuth code exchange failed (${name})`, secrets, 160), true);
  }
  const text = await readBounded(res);
  if (!res.ok) throw classifyHttpError(res.status, text, secrets);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new GoogleClientError("bad_response", res.status, "Google OAuth code exchange returned invalid JSON");
  }
  const ok = ExchangeSchema.safeParse(parsed);
  if (!ok.success || !ok.data.refresh_token) {
    throw new GoogleClientError("bad_response", res.status, "Google OAuth response did not include a refresh_token; make sure all requested permissions are checked");
  }
  const expiresAt = now + Math.max(60, ok.data.expires_in ?? 3600) * 1000;
  const scopes = ok.data.scope ? ok.data.scope.split(/\s+/).filter(Boolean) : [...COLAB_PUBLIC_SCOPES];
  return {
    token: ok.data.access_token,
    refresh_token: ok.data.refresh_token,
    token_uri: GOOGLE_OAUTH_TOKEN_URL,
    client_id: client.client_id,
    client_secret: client.client_secret,
    scopes,
    account: "",
    expiry: new Date(expiresAt).toISOString(),
  };
}

const UserInfoSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  sub: z.string().min(1).max(128).optional(),
  email: z.string().min(3).max(320),
  name: z.string().max(200).optional(),
});

export async function fetchGoogleUserInfo(fetchFn: FetchLike, accessToken: string): Promise<GoogleUserInfo> {
  const { text } = await googleRequest(fetchFn, GOOGLE_USERINFO_URL, {
    headers: { Authorization: `Bearer ${accessToken}` },
    secrets: [accessToken],
  });
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch {
    throw new GoogleClientError("bad_response", 200, "Google userinfo returned invalid JSON");
  }
  const ok = UserInfoSchema.safeParse(parsed);
  const uid = ok.success ? (ok.data.id ?? ok.data.sub ?? "") : "";
  if (!ok.success || !uid) throw new GoogleClientError("bad_response", 200, "Google userinfo missing id or email");
  return { id: uid, email: ok.data.email, name: ok.data.name ?? null };
}

function normalizeAccelerators(list: unknown): GoogleAccelerator[] {
  if (!Array.isArray(list)) return [];
  const out: GoogleAccelerator[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const p = GoogleAccelerator.safeParse(item.toUpperCase());
    if (p.success && !out.includes(p.data)) out.push(p.data);
  }
  return out;
}

function mapVariant(v: unknown): GoogleVmVariant {
  if (v === 1 || v === "GPU") return "GPU";
  if (v === 2 || v === "TPU") return "TPU";
  return "DEFAULT";
}

function mapShape(v: unknown): GoogleVmShape {
  return v === 1 || v === "HIGH_RAM" ? "HIGH_RAM" : "STANDARD";
}

function colabHeaders(accessToken: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "X-Colab-Client-Agent": "colab-cli",
    ...extra,
  };
}

/** Parses `/tun/m/ccu-info` response body (exported for unit tests). */
export function parseColabCcuInfo(body: unknown): ColabCcuInfo | null {
  if (!body || typeof body !== "object") return null;
  const b = body as Record<string, unknown>;
  const currentBalance = typeof b.currentBalance === "number" && Number.isFinite(b.currentBalance) ? Math.max(0, b.currentBalance) : null;
  const consumptionRateHourly = typeof b.consumptionRateHourly === "number" && Number.isFinite(b.consumptionRateHourly) ? Math.max(0, b.consumptionRateHourly) : 0;
  const assignmentsCount = typeof b.assignmentsCount === "number" && Number.isInteger(b.assignmentsCount) ? Math.max(0, b.assignmentsCount) : 0;
  if (currentBalance === null) return null;
  return {
    currentBalance,
    consumptionRateHourly,
    assignmentsCount,
    eligibleGpus: normalizeAccelerators(b.eligibleGpus),
    eligibleTpus: normalizeAccelerators(b.eligibleTpus),
  };
}

export async function fetchColabCcuInfo(fetchFn: FetchLike, accessToken: string): Promise<ColabCcuInfo> {
  const { text } = await googleRequest(fetchFn, `${COLAB_DOMAIN}/tun/m/ccu-info?authuser=0`, {
    headers: colabHeaders(accessToken),
    secrets: [accessToken],
  });
  let parsed: unknown;
  try { parsed = JSON.parse(stripXssiPrefix(text)); } catch {
    throw new GoogleClientError("bad_response", 200, "Colab ccu-info returned invalid JSON");
  }
  const info = parseColabCcuInfo(parsed);
  if (!info) throw new GoogleClientError("bad_response", 200, "Colab ccu-info missing currentBalance");
  return info;
}

const ProxyInfoSchema = z.object({
  token: z.string(),
  tokenExpiresInSeconds: z.number().optional().default(3600),
  url: z.string(),
});

const RawAssignmentSchema = z.object({
  endpoint: z.string().min(1),
  accelerator: z.string().optional().default("NONE"),
  variant: z.union([z.number(), z.string()]).optional().default(0),
  machineShape: z.union([z.number(), z.string()]).optional().default(0),
  runtimeProxyInfo: ProxyInfoSchema,
});

/** Parses `/tun/m/assignments` response body (exported for unit tests). */
export function parseColabAssignments(body: unknown): ColabAssignment[] {
  if (!body || typeof body !== "object") return [];
  const raw = (body as { assignments?: unknown }).assignments;
  if (!Array.isArray(raw)) return [];
  const out: ColabAssignment[] = [];
  for (const item of raw) {
    const p = RawAssignmentSchema.safeParse(item);
    if (!p.success) continue;
    const acc = GoogleAccelerator.safeParse(p.data.accelerator.toUpperCase());
    out.push({
      endpoint: p.data.endpoint,
      accelerator: acc.success ? acc.data : "NONE",
      variant: mapVariant(p.data.variant),
      machineShape: mapShape(p.data.machineShape),
      runtimeProxyInfo: p.data.runtimeProxyInfo,
    });
  }
  return out;
}

export async function listColabAssignments(fetchFn: FetchLike, accessToken: string): Promise<ColabAssignment[]> {
  const { text } = await googleRequest(fetchFn, `${COLAB_DOMAIN}/tun/m/assignments?authuser=0`, {
    headers: colabHeaders(accessToken),
    secrets: [accessToken],
  });
  let parsed: unknown;
  try { parsed = JSON.parse(stripXssiPrefix(text)); } catch {
    throw new GoogleClientError("bad_response", 200, "Colab assignments returned invalid JSON");
  }
  return parseColabAssignments(parsed);
}

/** Two-step Colab VM assignment (GET token -> POST with X-Goog-Colab-Token). */
export async function assignColabVm(
  fetchFn: FetchLike,
  accessToken: string,
  opts: { variant: GoogleVmVariant; accelerator: GoogleAccelerator; notebookHash?: string },
): Promise<ColabAssignment> {
  const nbh = opts.notebookHash ?? uuidToWebSafeBase64();
  const url = new URL(`${COLAB_DOMAIN}/tun/m/assign`);
  url.searchParams.set("authuser", "0");
  url.searchParams.set("nbh", nbh);
  if (opts.variant !== "DEFAULT") url.searchParams.set("variant", opts.variant);
  if (opts.accelerator !== "NONE") url.searchParams.set("accelerator", opts.accelerator);
  const href = url.toString();

  const first = await googleRequest(fetchFn, href, {
    method: "GET",
    headers: colabHeaders(accessToken),
    secrets: [accessToken],
  });
  let firstJson: Record<string, unknown>;
  try { firstJson = JSON.parse(stripXssiPrefix(first.text)) as Record<string, unknown>; } catch {
    throw new GoogleClientError("bad_response", 200, "Colab assign GET returned invalid JSON");
  }
  // Sometimes Colab returns an existing Assignment directly if nbh is already assigned.
  if (typeof firstJson.endpoint === "string" && firstJson.runtimeProxyInfo) {
    const existing = RawAssignmentSchema.safeParse(firstJson);
    if (existing.success) {
      const acc = GoogleAccelerator.safeParse(existing.data.accelerator.toUpperCase());
      return {
        endpoint: existing.data.endpoint,
        accelerator: acc.success ? acc.data : opts.accelerator,
        variant: mapVariant(existing.data.variant),
        machineShape: mapShape(existing.data.machineShape),
        runtimeProxyInfo: existing.data.runtimeProxyInfo,
      };
    }
  }
  const xsrf = typeof firstJson.token === "string" ? firstJson.token : "";
  if (!xsrf) throw new GoogleClientError("bad_response", 200, "Colab assign response missing XSRF token");

  const second = await googleRequest(fetchFn, href, {
    method: "POST",
    headers: colabHeaders(accessToken, { "X-Goog-Colab-Token": xsrf }),
    secrets: [accessToken, xsrf],
    timeoutMs: 30_000,
  });
  let secondJson: unknown;
  try { secondJson = JSON.parse(stripXssiPrefix(second.text)); } catch {
    throw new GoogleClientError("bad_response", 200, "Colab assign POST returned invalid JSON");
  }
  const assigned = RawAssignmentSchema.safeParse(secondJson);
  if (!assigned.success) throw new GoogleClientError("bad_response", 200, "Colab assign POST response missing endpoint/proxy info");
  const acc = GoogleAccelerator.safeParse(assigned.data.accelerator.toUpperCase());
  return {
    endpoint: assigned.data.endpoint,
    accelerator: acc.success ? acc.data : opts.accelerator,
    variant: mapVariant(assigned.data.variant),
    machineShape: mapShape(assigned.data.machineShape),
    runtimeProxyInfo: assigned.data.runtimeProxyInfo,
  };
}

/** Two-step Colab VM unassign (GET token -> POST with X-Goog-Colab-Token). */
export async function unassignColabVm(fetchFn: FetchLike, accessToken: string, endpoint: string): Promise<void> {
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(endpoint)) {
    throw new GoogleClientError("bad_response", 400, "invalid Colab endpoint");
  }
  const href = `${COLAB_DOMAIN}/tun/m/unassign/${encodeURIComponent(endpoint)}?authuser=0`;
  const first = await googleRequest(fetchFn, href, {
    method: "GET",
    headers: colabHeaders(accessToken),
    secrets: [accessToken],
  });
  let firstJson: Record<string, unknown>;
  try { firstJson = JSON.parse(stripXssiPrefix(first.text)) as Record<string, unknown>; } catch {
    throw new GoogleClientError("bad_response", 200, "Colab unassign GET returned invalid JSON");
  }
  const xsrf = typeof firstJson.token === "string" ? firstJson.token : "";
  if (!xsrf) throw new GoogleClientError("bad_response", 200, "Colab unassign response missing XSRF token");
  await googleRequest(fetchFn, href, {
    method: "POST",
    headers: colabHeaders(accessToken, { "X-Goog-Colab-Token": xsrf }),
    secrets: [accessToken, xsrf],
  });
}

/**
 * Colab Tunnel Frontend keep-alive ping (matches colab_cli/client.py keep_alive_assignment):
 * TFE records activity on receipt then forwards to the VM, which often read-times-out; a timeout counts as success.
 * A 404 means the server already deleted the VM (`gone: true`); a 403 scope error throws `scope_denied`.
 */
export async function keepAliveColabVm(
  fetchFn: FetchLike,
  accessToken: string,
  endpoint: string,
  timeoutMs = COLAB_KEEP_ALIVE_TIMEOUT_MS,
): Promise<{ ok: boolean; timedOut?: boolean; gone?: boolean }> {
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(endpoint)) {
    throw new GoogleClientError("bad_response", 400, "invalid Colab endpoint");
  }
  const href = `${COLAB_DOMAIN}/tun/m/${encodeURIComponent(endpoint)}/keep-alive/?authuser=0`;
  try {
    await googleRequest(fetchFn, href, {
      method: "GET",
      headers: colabHeaders(accessToken, { "X-Colab-Tunnel": "Google" }),
      secrets: [accessToken],
      timeoutMs,
    });
    return { ok: true };
  } catch (err) {
    if (err instanceof GoogleClientError) {
      if (err.code === "network_error" && err.message.includes("TimeoutError")) {
        return { ok: true, timedOut: true };
      }
      if (err.code === "not_found") return { ok: false, gone: true };
      throw err;
    }
    throw err;
  }
}
