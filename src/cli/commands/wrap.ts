// `walkie claude [args…]` / `walkie codex [args…]` (ACCOUNTS-2): the real CLI on the vault account with the most
// room; when that account hits its limit, the session resumes on an account with room (src/switch/wrapper.ts). The arguments are the CLI's own,
// passed through unparsed by Sqwakie.
import { walkieHomeDir } from "../../accounts/vault/vault.ts";
import { findAgyBinary } from "../../accounts/vault/google-access.ts";
import { releaseLease, writeLease } from "../../accounts/leases.ts";
import { selectOwnFirst } from "../../accounts/select.ts";
import { SystemProcessProvider } from "../../daemon/procs.ts";
import { defaultSource } from "../../switch/accounts.ts";
import { rolloutsIn } from "../../switch/watch.ts";
import { spawnInherit } from "../../switch/launch.ts";
import { realCli } from "../../switch/shims.ts";
import { credentialEnv, EXIT_ALL_EXHAUSTED, exhaustedLine, proxyAllowed, runWrapped, type Provider } from "../../switch/wrapper.ts";
import { execLease, thresholdPct } from "./vault.ts";

/** A tuning knob from the environment (ms), within bounds; null when unset or invalid. */
function ms(v: string | undefined, min: number, max: number): number | null {
  const n = Number(v);
  return v && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/**
 * A switcher failure must never cost the user their CLI: if anything goes wrong before a session was started (an
 * unreadable vault, a locked key store…), the real CLI runs unchanged, with one line saying why.
 */
export async function wrap(provider: Provider, args: string[]): Promise<number> {
  const home = walkieHomeDir();
  let launched = 0;
  const spawn: typeof spawnInherit = (o) => { launched++; return spawnInherit(o); };
  try {
    return await wrapWith(provider, args, home, spawn);
  } catch (err) {
    if (launched > 0) throw err;
    const real = realCli(provider, home);
    if (!real) throw err;
    process.stderr.write(`walkie: account switching is off for this run (${(err as Error).message.slice(0, 200)}); running ${provider} directly\n`);
    const { WALKIE_SHIM_ACTIVE: _a, ...env } = process.env;
    const child = spawnInherit({ argv: [real, ...args], env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined)), cwd: process.cwd() });
    const ignore = () => undefined;
    process.on("SIGINT", ignore);
    try { return await child.exited; } finally { process.off("SIGINT", ignore); }
  }
}

async function wrapWith(provider: Provider, args: string[], home: string, spawn: typeof spawnInherit): Promise<number> {
  const procs = new SystemProcessProvider();
  return runWrapped({
    provider, args, walkieHome: home, env: process.env, cwd: process.cwd(), source: defaultSource(home), spawn,
    thresholdPct: thresholdPct(home),
    ...(ms(process.env.WALKIE_SWITCH_SETTLE_MS, 0, 60_000) !== null ? { settleMs: ms(process.env.WALKIE_SWITCH_SETTLE_MS, 0, 60_000) as number } : {}),
    openRollout: async (pid) => {
      const open = pid > 0 ? await procs.openFiles(pid) : null;
      return open ? rolloutsIn(open) : null;
    },
  });
}

const AGY_PASSTHROUGH_FIRST = new Set(["help", "--help", "-h", "version", "--version", "-v", "update", "changelog", "install"]);

function hasAppDataDirArg(args: readonly string[]): boolean {
  return args.some((a) => a === "--app_data_dir" || a.startsWith("--app_data_dir="));
}

/**
 * `walkie agy [args…]`: runs the real Antigravity CLI (`agy`) on a local or network-leased Google Antigravity
 * account (access-only token in `~/.gemini/walkie-agy-lease-<grant>`, cleaned up on exit). Falls back cleanly to
 * running `agy` directly when no vault/network account is available or the caller brought GEMINI_API_KEY / AGY_ADC_AUTH.
 */
export async function wrapAgy(args: string[]): Promise<number> {
  const walkieHome = walkieHomeDir();
  const real = findAgyBinary(process.env);
  if (!real) {
    process.stderr.write("walkie: no real agy found on PATH or ~/.local/bin/agy (install: curl -fsSL https://antigravity.google/cli/install.sh | bash)\n");
    return 127;
  }
  const rawEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) rawEnv[k] = v;
  delete rawEnv.WALKIE_SHIM_ACTIVE;

  const runDirect = async (): Promise<number> => {
    const child = spawnInherit({ argv: [real, ...args], env: rawEnv, cwd: process.cwd() });
    const ignore = () => undefined;
    process.on("SIGINT", ignore);
    try { return await child.exited; } finally { process.off("SIGINT", ignore); }
  };

  if (
    rawEnv.WALKIE_NO_SWITCH === "1"
    || rawEnv.GEMINI_API_KEY
    || rawEnv.AGY_ADC_AUTH
    || (args[0] && AGY_PASSTHROUGH_FIRST.has(args[0]))
  ) {
    return runDirect();
  }

  let launched = 0;
  try {
    const src = defaultSource(walkieHome, process.env);
    const now = Date.now();
    const candidates = await src.gather("google", now);
    if (!candidates.length) return runDirect();
    const sel = selectOwnFirst(candidates, { provider: "google", now, thresholdPct: thresholdPct(walkieHome) });
    if (!sel.pick) {
      if (sel.exhausted) {
        process.stderr.write(`${JSON.stringify(exhaustedLine(sel))}\n`);
        return EXIT_ALL_EXHAUSTED;
      }
      return runDirect();
    }
    const p = sel.pick;
    const creds = await src.credentials(p, rawEnv.WALKIE_AGENT ?? null);
    if (!creds.appDataDir) {
      creds.release?.();
      return runDirect();
    }
    const env = credentialEnv(rawEnv, proxyAllowed(walkieHome));
    for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "AGY_ADC_AUTH", "GOOGLE_GEMINI_BASE_URL"]) delete env[k];
    env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    env.WALKIE_ACCOUNT = p.id;
    env.WALKIE_SWITCH_PID = String(process.pid);
    env.WALKIE_NO_SWITCH = "1";
    env.WALKIE_AGY_APP_DATA_DIR = creds.appDataDir;
    if (creds.home) env.WALKIE_AGY_LEASE_DIR = creds.home;

    let lease: ReturnType<typeof writeLease>;
    try {
      lease = writeLease(walkieHome, execLease("google", p, creds, process.pid, rawEnv.WALKIE_AGENT));
    } catch (err) {
      creds.release?.();
      throw err;
    }

    try {
      const agyArgs = hasAppDataDirArg(args) ? args : ["--app_data_dir", creds.appDataDir, ...args];
      process.stderr.write(`walkie: running agy on ${p.label}${p.source === "peer" ? ` (leased from @${p.owner})` : ""}\n`);
      launched++;
      const child = spawnInherit({ argv: [real, ...agyArgs], env, cwd: process.cwd() });
      const ignore = () => undefined;
      process.on("SIGINT", ignore);
      try {
        return await child.exited;
      } finally {
        process.off("SIGINT", ignore);
      }
    } finally {
      releaseLease(walkieHome, lease);
      creds.release?.();
    }
  } catch (err) {
    if (launched > 0) throw err;
    process.stderr.write(`walkie: Google Antigravity lease unavailable (${(err as Error).message.slice(0, 200)}); running agy directly\n`);
    return runDirect();
  }
}
