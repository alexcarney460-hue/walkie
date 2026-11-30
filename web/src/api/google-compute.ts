// Dashboard API helpers for Google account bundled compute (/v1/compute/google/*).
import { useCallback, useEffect, useState } from "react";
import { sessionHeaders } from "../lib/session.ts";
import { ApiError } from "./client.ts";
import type {
  GoogleComputeState,
  GoogleVmAdoptReq,
  GoogleVmAdoptRes,
  GoogleVmKeepAliveReq,
  GoogleVmKeepAliveRes,
  GoogleVmStartReq,
  GoogleVmStartRes,
  GoogleVmStopReq,
  GoogleVmStopRes,
} from "../../../src/protocol/google-compute.ts";

async function gReq<T>(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = 45_000): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: "omit",
    headers: sessionHeaders(
      body === undefined
        ? { Accept: "application/json" }
        : { Accept: "application/json", "Content-Type": "application/json" },
    ),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data: unknown = {};
  if (text) {
    try { data = JSON.parse(text); } catch {
      throw new ApiError("bad_response", `unexpected response from ${path}`, res.status);
    }
  }
  if (!res.ok) {
    const raw = (data as { error?: unknown }).error;
    const e = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    throw new ApiError(
      typeof e.code === "string" ? e.code : `http_${res.status}`,
      typeof e.message === "string" ? e.message : res.statusText,
      res.status,
    );
  }
  return data as T;
}

export const googleComputeApi = {
  state: (refresh = false) => gReq<GoogleComputeState>(
    "GET",
    refresh ? "/v1/compute/google/state?refresh=1" : "/v1/compute/google/state",
    undefined,
    30_000,
  ),
  start: (req: GoogleVmStartReq) => gReq<GoogleVmStartRes>("POST", "/v1/compute/google/start", req, 90_000),
  stop: (req: GoogleVmStopReq) => gReq<GoogleVmStopRes>("POST", "/v1/compute/google/stop", req, 45_000),
  adopt: (req: GoogleVmAdoptReq) => gReq<GoogleVmAdoptRes>("POST", "/v1/compute/google/adopt", req, 30_000),
  keepAlive: (req: GoogleVmKeepAliveReq) => gReq<GoogleVmKeepAliveRes>("POST", "/v1/compute/google/keepalive", req, 30_000),
};

const POLL_MS = 30_000;

/** Polls live Google Colab GPU/TPU compute state for the local daemon (cached 20s server-side). */
export function useGoogleCompute(enabled = true): {
  state: GoogleComputeState | null;
  refreshing: boolean;
  refresh: (force?: boolean) => Promise<void>;
} {
  const [state, setState] = useState<GoogleComputeState | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = useCallback(async (force = false) => {
    if (!enabled) return;
    if (force) setRefreshing(true);
    try {
      const next = await googleComputeApi.state(force);
      setState(next);
    } catch {
      /* daemon may not have Google compute active or peer is offline; fleet accounts fallback handles display */
    } finally {
      if (force) setRefreshing(false);
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const poll = () => {
      void googleComputeApi.state(false)
        .then((next) => { if (alive) setState(next); })
        .catch(() => {});
    };
    poll();
    const timer = setInterval(poll, POLL_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [enabled]);

  return { state, refreshing, refresh };
}
