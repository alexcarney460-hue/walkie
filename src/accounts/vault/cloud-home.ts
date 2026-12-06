// Private per-account vault homes for Kaggle and Modal accounts (~/.walkie/vault/{kaggle,modal}/<id>, mode 0700).
// Holds token.json (0600, API token / key pair) and meta.json (0600, non-secret identity & credit-cap metadata).
// Credentials stay strictly on this machine (policy = local) and never cross the peer wire.
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { writeDurable } from "../store.ts";
import { checkVaultDirectories, checkVaultHome, discardFailedVaultHome, verifyPrivateVaultHome } from "./vault-path.ts";

export type CloudVaultProvider = "kaggle" | "modal";

export interface CloudVaultMeta {
  sub: string;
  sub_kind?: "uid" | "user" | "ws";
  label: string;
  plan: string | null;
  credit_limit_usd?: number | null;
  added_at: number;
}

export const vaultCloudRoot = (walkieHome: string, provider: CloudVaultProvider): string =>
  join(walkieHome, "vault", provider);

export function pendingCloudHome(walkieHome: string, provider: CloudVaultProvider): string {
  const root = vaultCloudRoot(walkieHome, provider);
  checkVaultDirectories(walkieHome, root, { create: true });
  const path = join(root, `pending-${randomBytes(6).toString("hex")}`);
  mkdirSync(path, { mode: 0o700 });
  checkVaultHome(walkieHome, provider, path);
  return path;
}

export function writeCloudVaultFiles(
  walkieHome: string,
  provider: CloudVaultProvider,
  home: string,
  tokenPayload: Record<string, unknown>,
  meta?: CloudVaultMeta,
): void {
  verifyPrivateVaultHome(walkieHome, provider, home);
  writeDurable(join(home, "token.json"), JSON.stringify(tokenPayload, null, 2) + "\n");
  if (meta) writeDurable(join(home, "meta.json"), JSON.stringify(meta, null, 2) + "\n");
}

export function finalCloudHome(
  pending: string,
  walkieHome: string,
  provider: CloudVaultProvider,
  id: string,
): string {
  if (!/^[0-9a-f]{24}$/.test(id)
    || resolve(dirname(pending)) !== resolve(vaultCloudRoot(walkieHome, provider))
    || !/^pending-[0-9a-f]{12}$/.test(basename(pending))) {
    throw new Error(`invalid ${provider} vault home`);
  }
  verifyPrivateVaultHome(walkieHome, provider, pending);
  const dest = join(vaultCloudRoot(walkieHome, provider), id);
  try {
    lstatSync(dest);
    throw new Error(`that ${provider} account is already in the vault`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  renameSync(pending, dest);
  try {
    verifyPrivateVaultHome(walkieHome, provider, dest);
  } catch (err) {
    discardFailedVaultHome(walkieHome, provider, dest);
    throw err;
  }
  return dest;
}

const ALLOWED_FILES = new Set(["token.json", "meta.json", "token.json.tmp", "meta.json.tmp"]);

export function removeCloudHome(dir: string, walkieHome: string, provider: CloudVaultProvider): { moved: string[] } {
  if (resolve(dirname(dir)) !== resolve(vaultCloudRoot(walkieHome, provider))
    || !/^(?:[0-9a-f]{24}|pending-[0-9a-f]{12})$/.test(basename(dir))) {
    throw new Error(`refusing to delete a directory outside the ${provider} vault`);
  }
  if (!checkVaultHome(walkieHome, provider, dir, { missingOk: true })) return { moved: [] };
  const names = readdirSync(dir);
  for (const name of names) {
    const stat = lstatSync(join(dir, name));
    if (stat.isSymbolicLink() || !stat.isFile() || !ALLOWED_FILES.has(name)) {
      throw new Error(`unexpected file in ${provider} vault home: ${name}`);
    }
  }
  for (const name of names) {
    checkVaultHome(walkieHome, provider, dir);
    unlinkSync(join(dir, name));
  }
  checkVaultHome(walkieHome, provider, dir);
  rmdirSync(dir);
  return { moved: [] };
}
