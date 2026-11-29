import type { BucketSpec } from "./ratelimit.ts";

export const DEFAULT_LEASE_LIMIT = 10;
export const MAX_OWN_LEASE_LIMIT = 256;
/** Announced in `/peer/v1/vv` capabilities: this vault holder accepts `launcher` in a lease request (older holders
 *  refuse any unknown field with 400 invalid). */
export const LEASE_LAUNCHER_CAP = "lease_launcher_v1";
export const BASE_LEASE_BUCKET: BucketSpec = { capacity: DEFAULT_LEASE_LIMIT, perSecond: DEFAULT_LEASE_LIMIT / 3600 };
/** Hand-out, probe and usage-refresh budgets. One record per node id; unrelated limiter keys cannot evict one. */
export type NodeLeaseKind = "base" | "probe" | "usage";

/**
 * `admitted`: a current member's non-revoked node. `gone`: the id is on the roster but not that (revoked, or its
 * member was removed). `unknown`: no roster record (a direct unit-test caller). Only `unknown` may draw without
 * ever having been admitted.
 */
export type RosterLeaseState = "admitted" | "gone" | "unknown";

/**
 * Team lifetime node-id cap (SECURITY admissions). A new id past this is refused. A live budget is never dropped to
 * make room: that was the eviction that reset an exhausted cap.
 */
const MAX_LEASE_NODES = 1024;

interface LeaseSlot { tokens: number; at: number }
interface NodeBudgets {
  /** True once `admitted` said this id was on the roster. Never-admitted ids (direct unit-test callers) stay false. */
  admitted: boolean;
  /**
   * Was admitted, and the roster no longer says so. Takes fail until it is admitted again; the slots are kept, so coming
   * back continues the cap it left with (refilled by the time away), never a fresh one (Codex pre.12 audit SHOULD 4).
   */
  gone: boolean;
  base?: LeaseSlot;
  probe?: LeaseSlot;
  usage?: LeaseSlot;
}

const nodeBudgets = new WeakMap<object, Map<string, NodeBudgets>>();

function budgetsOf(holder: object): Map<string, NodeBudgets> {
  let map = nodeBudgets.get(holder);
  if (!map) { map = new Map(); nodeBudgets.set(holder, map); }
  return map;
}

/** The same refill the shared RateLimiter uses, including a clock that steps backwards. A missing slot is full. */
function level(slot: LeaseSlot | undefined, spec: BucketSpec, now: number): number {
  if (!slot) return spec.capacity;
  return Math.min(spec.capacity, slot.tokens + ((now - slot.at) / 1000) * spec.perSecond);
}

/**
 * Notice a node that is not an admitted member. A full slot is kept while the node stays admitted: dropping it would
 * make the next higher capacity look full, and the shared limiter did not do that. A roster node that is not admitted
 * draws nothing, and its slots are kept: revoking and readmitting a node does not reset its hourly cap.
 */
function settle(rec: NodeBudgets, nodeId: string, view: ((id: string) => RosterLeaseState) | undefined): "ok" | "denied" {
  if (!view) return "ok";
  const state = view(nodeId);
  if (state === "admitted") {
    rec.gone = false;
    rec.admitted = true;
    return "ok";
  }
  // No roster record, and this id was never admitted here: direct unit-test callers.
  if (state === "unknown" && !rec.admitted) return "ok";
  rec.gone = true;
  rec.admitted = true;
  return "denied";
}

function sweep(map: Map<string, NodeBudgets>, view: (id: string) => RosterLeaseState, skip: string): void {
  for (const [id, rec] of map) if (id !== skip) settle(rec, id, view);
}

/** Whether a token is there, without taking one and without creating a record. */
export function nodeLeaseAvailable(holder: object, nodeId: string, spec: BucketSpec, kind: NodeLeaseKind, now: number, view?: (id: string) => RosterLeaseState): boolean {
  if (view?.(nodeId) === "gone" && !nodeBudgets.get(holder)?.has(nodeId)) return false;
  const rec = nodeBudgets.get(holder)?.get(nodeId);
  if (!rec) return true;
  if (settle(rec, nodeId, view) === "denied") return false;
  return level(rec[kind], spec, now) >= 1;
}

/** Takes one token; a failed take still moves the refill clock. */
export function takeNodeLease(holder: object, nodeId: string, spec: BucketSpec, kind: NodeLeaseKind, now: number, view?: (id: string) => RosterLeaseState): boolean {
  const map = budgetsOf(holder);
  if (view) sweep(map, view, nodeId);
  let rec = map.get(nodeId);
  if (!rec) {
    if (map.size >= MAX_LEASE_NODES) return false;
    rec = { admitted: false, gone: false };
    map.set(nodeId, rec);
  }
  if (settle(rec, nodeId, view) === "denied") return false;
  const tokens = level(rec[kind], spec, now);
  const ok = tokens >= 1;
  rec[kind] = { tokens: ok ? tokens - 1 : tokens, at: now };
  return ok;
}
