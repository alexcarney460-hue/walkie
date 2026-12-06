import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AccountView } from "../src/api/types.ts";
import { installWindow } from "./window-stub.ts";

const hadWindow = "window" in globalThis;
const hadDocument = "document" in globalThis;
installWindow();
const inert: unknown = new Proxy(() => inert, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : k === "then" ? undefined : inert),
  apply: () => undefined,
});
(globalThis as { document?: unknown }).document ??= inert;
afterAll(() => {
  if (!hadWindow) delete (globalThis as { window?: unknown }).window;
  if (!hadDocument) delete (globalThis as { document?: unknown }).document;
});

let mod: {
  AccountTile: (p: { account: AccountView; now: number }) => ReactNode;
  AccountMini: (p: { account: AccountView; now: number }) => ReactNode;
  AccountChip: (p: { account: AccountView; now: number; labelled?: boolean }) => ReactNode;
  inUse: (a: AccountView) => boolean;
  KaggleQuotaPanel: (p: { accounts: readonly AccountView[]; now: number }) => ReactNode;
  KaggleQuotaSection: (p: { accounts: readonly AccountView[]; now: number }) => ReactNode;
};

beforeAll(async () => {
  const [accts, kaggle] = await Promise.all([
    import("../src/components/Accounts.tsx"),
    import("../src/components/KaggleQuotaPanel.tsx"),
  ]);
  mod = {
    AccountTile: accts.AccountTile,
    AccountMini: accts.AccountMini,
    AccountChip: accts.AccountChip,
    inUse: accts.inUse,
    KaggleQuotaPanel: kaggle.KaggleQuotaPanel,
    KaggleQuotaSection: kaggle.KaggleQuotaSection,
  };
});

const NOW = Date.UTC(2026, 11, 2, 12, 0, 0);

const KAGGLE_ACCOUNT: AccountView = {
  key: "maren:111111111111111111111111",
  id: "111111111111111111111111",
  provider: "kaggle",
  label: "ga***@ex***.test",
  plan: null,
  owners: ["maren"],
  claimed_by: [],
  machines: [{
    node_id: "n1", hostname: "maren-air", handle: "maren", online: true, self: true, agents: [],
    usage: {
      at: NOW, state: "ok", reason: null, source: "api", until: null,
      windows: [
        { kind: "weekly", used_pct: 5, resets_at: NOW + 3 * 86_400_000, window_s: 7 * 86_400, scope: null },
        { kind: "weekly_model", used_pct: 0, resets_at: NOW + 3 * 86_400_000, window_s: 7 * 86_400, scope: "TPU" },
      ],
    },
    vault: { policy: "local" },
    cloud_usage: { active_jobs: 1, accelerators: ["GPU"], gpu_used_h: 1.5, gpu_limit_h: 30, tpu_used_h: 0, tpu_limit_h: 20 },
  }],
  usage: {
    at: NOW, state: "ok", reason: null, source: "api", until: null,
    windows: [
      { kind: "weekly", used_pct: 5, resets_at: NOW + 3 * 86_400_000, window_s: 7 * 86_400, scope: null },
      { kind: "weekly_model", used_pct: 0, resets_at: NOW + 3 * 86_400_000, window_s: 7 * 86_400, scope: "TPU" },
    ],
  },
  usage_host: "maren-air",
  last_seen: NOW,
  vault: { policy: "local" },
  cloud_usage: { active_jobs: 1, accelerators: ["GPU"], gpu_used_h: 1.5, gpu_limit_h: 30, tpu_used_h: 0, tpu_limit_h: 20 },
};

const MODAL_ACCOUNT: AccountView = {
  key: "maren:222222222222222222222222",
  id: "222222222222222222222222",
  provider: "modal",
  label: "ha***99",
  plan: "Starter",
  owners: ["maren"],
  claimed_by: [],
  machines: [{
    node_id: "n1", hostname: "maren-air", handle: "maren", online: true, self: true, agents: [],
    usage: { at: NOW, state: "ok", reason: null, source: "api", windows: [], until: null },
    cloud_usage: { active_jobs: 1, accelerators: ["H200"], metered_usd: 4.18, credits_used_usd: 4.16, billed_usd: 0 },
  }],
  usage: { at: NOW, state: "ok", reason: null, source: "api", windows: [], until: null },
  usage_host: "maren-air",
  last_seen: NOW,
  cloud_usage: { active_jobs: 1, accelerators: ["H200"], metered_usd: 4.18, credits_used_usd: 4.16, billed_usd: 0 },
};

test("AccountTile, AccountMini, and AccountChip render Kaggle and Modal cloud_usage cleanly", () => {
  expect(mod.inUse(KAGGLE_ACCOUNT)).toBe(true);
  expect(mod.inUse(MODAL_ACCOUNT)).toBe(true);

  const kTile = renderToStaticMarkup(<mod.AccountTile account={KAGGLE_ACCOUNT} now={NOW} />);
  expect(kTile).toContain('data-provider="kaggle"');
  expect(kTile).toContain("Kg");
  expect(kTile).toContain("Kaggle compute:");
  expect(kTile).toContain("GPU 1.5/30h · TPU 0/20h · 1 active (GPU)");
  expect(kTile).toContain("95% left");
  expect(kTile).toContain("Weekly · TPU");
  expect(kTile).toContain("Vaulted");
  expect(kTile).not.toContain("Switchable");

  const mTile = renderToStaticMarkup(<mod.AccountTile account={MODAL_ACCOUNT} now={NOW} />);
  expect(mTile).toContain('data-provider="modal"');
  expect(mTile).toContain("Md");
  expect(mTile).toContain("Modal usage:");
  expect(mTile).toContain("$4.18 metered · $4.16 credits · $0.00 billed · 1 active (H200)");
  expect(mTile).not.toContain("5-hour:");

  const mChip = renderToStaticMarkup(<mod.AccountChip account={MODAL_ACCOUNT} now={NOW} labelled />);
  expect(mChip).toContain("$4.18");
  expect(mChip).not.toContain("unknown");

  const mMini = renderToStaticMarkup(<mod.AccountMini account={MODAL_ACCOUNT} now={NOW} />);
  expect(mMini).toContain("$4.18 metered");

  const kMini = renderToStaticMarkup(<mod.AccountMini account={KAGGLE_ACCOUNT} now={NOW} />);
  expect(kMini).toContain("GPU 1.5/30h · TPU 0/20h · 1 active (GPU)");

  const kPanel = renderToStaticMarkup(<mod.KaggleQuotaPanel accounts={[KAGGLE_ACCOUNT, MODAL_ACCOUNT]} now={NOW} />);
  expect(kPanel).toContain("Kaggle Free Usage");
  expect(kPanel).toContain("28.5/30h GPU left · 20/20h TPU left · 1 active");
  expect(kPanel).toContain("ga***@ex***.test");

  const kSection = renderToStaticMarkup(<mod.KaggleQuotaSection accounts={[KAGGLE_ACCOUNT]} now={NOW} />);
  expect(kSection).toContain("Kaggle Free Compute");
  expect(kSection).toContain("28.5h left");
});
