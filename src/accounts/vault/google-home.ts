// Private per-account vault home for Google accounts (~/.walkie/vault/google/<id>, mode 0700).
// Holds token.json (0600, OAuth2 credentials with Colab scopes) and meta.json (0600, non-secret identity metadata).
// Refresh tokens stay on this machine only and never cross the wire.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { writeDurable } from "../store.ts";
import { checkVaultDirectories, checkVaultHome, discardFailedVaultHome, verifyPrivateVaultHome } from "./vault-path.ts";
import type { GoogleOAuthClientConfig, GoogleOAuthCredential } from "../../daemon/compute/google-client.ts";

export interface GoogleVaultMeta {
  sub: string;
  label: string;
  plan: string | null;
  added_at: number;
}

export const vaultGoogleRoot = (walkieHome: string): string => join(walkieHome, "vault", "google");

export function pendingGoogleHome(walkieHome: string): string {
  const root = vaultGoogleRoot(walkieHome);
  checkVaultDirectories(walkieHome, root, { create: true });
  const path = join(root, `pending-${randomBytes(6).toString("hex")}`);
  mkdirSync(path, { mode: 0o700 });
  checkVaultHome(walkieHome, "google", path);
  return path;
}

export function writeGoogleVaultFiles(
  walkieHome: string,
  home: string,
  cred: GoogleOAuthCredential,
  meta?: GoogleVaultMeta,
): void {
  verifyPrivateVaultHome(walkieHome, "google", home);
  writeDurable(join(home, "token.json"), JSON.stringify(cred, null, 2) + "\n");
  if (meta) writeDurable(join(home, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
}

/** Writes the Antigravity (`agy`) OAuth token file (0600) and optional metadata inside a Google vault home. */
export function writeGoogleAgyVaultFiles(
  walkieHome: string,
  home: string,
  agyTokenJson: string,
  meta?: GoogleVaultMeta,
): void {
  verifyPrivateVaultHome(walkieHome, "google", home);
  writeDurable(join(home, "agy-token.json"), agyTokenJson.endsWith("\n") ? agyTokenJson : agyTokenJson + "\n");
  if (meta) writeDurable(join(home, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
}

export function finalGoogleHome(pending: string, walkieHome: string, id: string): string {
  if (!/^[0-9a-f]{24}$/.test(id) || resolve(dirname(pending)) !== resolve(vaultGoogleRoot(walkieHome)) || !/^pending-[0-9a-f]{12}$/.test(basename(pending))) {
    throw new Error("invalid Google vault home");
  }
  verifyPrivateVaultHome(walkieHome, "google", pending);
  const dest = join(vaultGoogleRoot(walkieHome), id);
  try {
    lstatSync(dest);
    throw new Error("that Google account is already in the vault");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  renameSync(pending, dest);
  try {
    verifyPrivateVaultHome(walkieHome, "google", dest);
  } catch (err) {
    discardFailedVaultHome(walkieHome, "google", dest);
    throw err;
  }
  return dest;
}

const ALLOWED_FILES = new Set(["token.json", "agy-token.json", "meta.json"]);

export function removeGoogleHome(dir: string, walkieHome: string): { moved: string[] } {
  if (resolve(dirname(dir)) !== resolve(vaultGoogleRoot(walkieHome)) || !/^(?:[0-9a-f]{24}|pending-[0-9a-f]{12})$/.test(basename(dir))) {
    throw new Error("refusing to delete a directory outside the Google vault");
  }
  if (!checkVaultHome(walkieHome, "google", dir, { missingOk: true })) return { moved: [] };
  const names = readdirSync(dir);
  for (const name of names) {
    const stat = lstatSync(join(dir, name));
    if (stat.isSymbolicLink() || !stat.isFile() || !ALLOWED_FILES.has(name)) {
      throw new Error(`unexpected file in Google vault home: ${name}`);
    }
  }
  for (const name of names) {
    checkVaultHome(walkieHome, "google", dir);
    unlinkSync(join(dir, name));
  }
  checkVaultHome(walkieHome, "google", dir);
  rmdirSync(dir);
  return { moved: [] };
}

/**
 * Locates a Google OAuth2 InstalledApp client config for `walkie accounts add google --login`:
 *   1. Explicit `--oauth-config <path>`
 *   2. `~/.colab-cli-oauth-config.json` (colab-cli default)
 *   3. `google-colab-cli`'s bundled `oauth_config.json` (in `~/.local/share/uv/tools/google-colab-cli`)
 *   4. Existing `~/.config/colab-cli/token.json` client_id/client_secret pair (public Google Cloud SDK client)
 */
export function findColabOAuthClientConfig(home = homedir(), explicitPath?: string): GoogleOAuthClientConfig | null {
  const tryParseClient = (raw: unknown): GoogleOAuthClientConfig | null => {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const inner = (obj.installed && typeof obj.installed === "object"
      ? obj.installed
      : obj.web && typeof obj.web === "object"
        ? obj.web
        : obj) as Record<string, unknown>;
    const client_id = typeof inner.client_id === "string" ? inner.client_id.trim() : "";
    const client_secret = typeof inner.client_secret === "string" ? inner.client_secret.trim() : "";
    if (!client_id || !client_secret) return null;
    return {
      client_id,
      client_secret,
      ...(typeof inner.auth_uri === "string" ? { auth_uri: inner.auth_uri } : {}),
      ...(typeof inner.token_uri === "string" ? { token_uri: inner.token_uri } : {}),
    };
  };

  const candidates: string[] = [];
  if (explicitPath) candidates.push(explicitPath);
  candidates.push(join(home, ".colab-cli-oauth-config.json"));
  // Check uv-installed google-colab-cli bundled oauth_config.json if present.
  const uvLib = join(home, ".local", "share", "uv", "tools", "google-colab-cli", "lib");
  try {
    if (existsSync(uvLib)) {
      for (const py of readdirSync(uvLib)) {
        candidates.push(join(uvLib, py, "site-packages", "colab_cli", "oauth_config.json"));
      }
    }
  } catch { /* ignore */ }
  candidates.push(join(home, ".config", "colab-cli", "token.json"));

  for (const path of candidates) {
    try {
      const st = lstatSync(path);
      if (!st.isFile() || st.size > 64 * 1024) continue;
      const parsed = tryParseClient(JSON.parse(readFileSync(path, "utf8")));
      if (parsed) return parsed;
    } catch { /* next candidate */ }
  }
  return null;
}
