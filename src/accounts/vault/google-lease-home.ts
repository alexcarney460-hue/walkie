// Leased Antigravity (`agy`) app_data_dir on a borrowing (or local-vault) machine:
//   ~/.gemini/walkie-agy-lease-<grant>/ (mode 0700)
// Holds:
//   - antigravity-oauth-token (0600, verified access-only: empty refresh_token, empty email)
//   - .walkie-lease (0600, "<pid> <lstart>" for stale sweep after crashes)
//   - symlinks to the user's shared ~/.gemini/antigravity-cli/* entries (settings.json, conversations, brain,
//     presence, conversation_summaries.db, history.jsonl, ...) EXCLUDING any *oauth-token* or *keyring* files.
// Passed to `agy` as: AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy --app_data_dir walkie-agy-lease-<grant> ...
// Because `--app_data_dir` is relative to ~/.gemini/, the user's real $HOME (~/.ssh, ~/.gitconfig, ~/workspace,
// ~/.walkie) stays completely untouched while conversations & settings remain shared across switches and leases!
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { processStart } from "./codex-lease-home.ts";
import { isGoogleAgyAccessOnly } from "./google-access.ts";

const LEASE_DIR_RE = /^walkie-agy-lease-[0-9a-f]{16}$/;
const OWNER_FILE = ".walkie-lease";
const TOKEN_FILE = "antigravity-oauth-token";

/** Files inside ~/.gemini/antigravity-cli that belong to auth/keyring state and must NEVER be symlinked into a lease dir. */
function isAuthStateEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === TOKEN_FILE
    || lower === OWNER_FILE
    || lower.includes("oauth-token")
    || lower.includes("keyring")
    || lower === "cli.log";
}

export function geminiRoot(home = homedir()): string {
  return join(home, ".gemini");
}

export function agyBaseAppDir(home = homedir()): string {
  return join(geminiRoot(home), "antigravity-cli");
}

export function isGoogleLeaseDir(dir: string, home = homedir()): boolean {
  return resolve(dirname(dir)) === resolve(geminiRoot(home)) && LEASE_DIR_RE.test(basename(dir));
}

export interface GoogleLeaseHome {
  /** Absolute path to ~/.gemini/walkie-agy-lease-<grant>. */
  dir: string;
  /** Relative name to pass to `agy --app_data_dir <rel>`. */
  appDataDir: string;
}

/**
 * Creates an isolated leased Antigravity app_data_dir for one session.
 * Refuses any credential JSON that is not strictly access-only.
 */
export function writeGoogleLeaseHome(
  grant: string,
  authJson: string,
  opts: { home?: string; pid?: number } = {},
): GoogleLeaseHome {
  if (!/^[0-9a-f]{16}$/.test(grant)) throw new Error("invalid Google lease grant");
  if (!isGoogleAgyAccessOnly(authJson)) throw new Error("refusing a Google Antigravity login that is not access-only");

  const home = opts.home ?? homedir();
  const pid = opts.pid ?? process.pid;
  const root = geminiRoot(home);
  if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("~/.gemini is not a regular directory");
  }

  const baseApp = agyBaseAppDir(home);
  if (!existsSync(baseApp)) mkdirSync(baseApp, { recursive: true, mode: 0o700 });

  const appDataDir = `walkie-agy-lease-${grant}`;
  const dir = join(root, appDataDir);
  mkdirSync(dir, { mode: 0o700 }); // fails if grant directory already exists
  chmodSync(dir, 0o700);
  try {
    writeFileSync(join(dir, OWNER_FILE), `${pid} ${processStart(pid) ?? ""}`.trim() + "\n", { mode: 0o600, flag: "wx" });
    writeFileSync(join(dir, TOKEN_FILE), authJson, { mode: 0o600, flag: "wx" });
    syncAgyLeaseLinks(dir, baseApp);
    return { dir, appDataDir };
  } catch (err) {
    removeGoogleLeaseHome(dir, home);
    throw err;
  }
}

/** Symlinks non-auth entries from ~/.gemini/antigravity-cli into the lease dir so conversations/settings stay shared. */
function syncAgyLeaseLinks(leaseDir: string, baseApp: string): void {
  let entries: string[] = [];
  try {
    const st = lstatSync(baseApp);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    entries = readdirSync(baseApp);
  } catch {
    return;
  }
  // Ensure common shared subdirectories exist in baseApp first so agy writes conversations/brain into real storage.
  for (const sub of ["conversations", "brain", "presence", "annotations", "cache"]) {
    const p = join(baseApp, sub);
    if (!existsSync(p)) {
      try { mkdirSync(p, { mode: 0o700 }); } catch { /* ignore */ }
    }
  }
  try { entries = readdirSync(baseApp); } catch { /* keep prior */ }

  for (const name of entries) {
    if (isAuthStateEntry(name)) continue;
    const dst = join(leaseDir, name);
    try { lstatSync(dst); continue; } catch { /* missing */ }
    try { symlinkSync(join(baseApp, name), dst); } catch { /* ignore race */ }
  }
}

/**
 * Deletes a leased Antigravity app_data_dir safely: unlinks symlinks (never follows them),
 * deletes the access-only token and any local scratch files, then removes the directory.
 */
export function removeGoogleLeaseHome(dir: string, home = homedir()): void {
  if (!isGoogleLeaseDir(dir, home)) throw new Error("refusing to delete a directory that is not a leased Google home");
  if (!existsSync(dir)) return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error("leased Google home is not a regular directory");
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const est = lstatSync(p);
    if (est.isSymbolicLink()) unlinkSync(p);
    else rmSync(p, { recursive: true, force: true });
  }
  rmdirSync(dir);
}

function alive(pid: number, start: string | null): boolean {
  try { process.kill(pid, 0); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EPERM") return false; }
  if (!start) return true;
  return processStart(pid) === start;
}

/** Removes leased Google app_data_dirs whose session process is gone. Returns how many were swept. */
export function sweepGoogleLeaseHomes(home = homedir()): number {
  const root = geminiRoot(home);
  if (!existsSync(root)) return 0;
  let n = 0;
  for (const name of readdirSync(root)) {
    if (!LEASE_DIR_RE.test(name)) continue;
    const dir = join(root, name);
    let pid = NaN;
    let start: string | null = null;
    try {
      const [p, ...rest] = readFileSync(join(dir, OWNER_FILE), "utf8").trim().split(" ");
      pid = Number(p);
      start = rest.join(" ") || null;
    } catch { /* unreadable: stale */ }
    if (Number.isInteger(pid) && pid > 0 && alive(pid, start)) continue;
    try { removeGoogleLeaseHome(dir, home); n++; } catch { /* left for next sweep */ }
  }
  return n;
}
