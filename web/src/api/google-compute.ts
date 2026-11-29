// Dashboard API helpers for Google account bundled compute (/v1/compute/google/*).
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
  state: () => gReq<GoogleComputeState>("GET", "/v1/compute/google/state", undefined, 30_000),
  start: (req: GoogleVmStartReq) => gReq<GoogleVmStartRes>("POST", "/v1/compute/google/start", req, 90_000),
  stop: (req: GoogleVmStopReq) => gReq<GoogleVmStopRes>("POST", "/v1/compute/google/stop", req, 45_000),
  adopt: (req: GoogleVmAdoptReq) => gReq<GoogleVmAdoptRes>("POST", "/v1/compute/google/adopt", req, 30_000),
  keepAlive: (req: GoogleVmKeepAliveReq) => gReq<GoogleVmKeepAliveRes>("POST", "/v1/compute/google/keepalive", req, 30_000),
};
