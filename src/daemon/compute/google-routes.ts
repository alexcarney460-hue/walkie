// Local API for Google account bundled compute (Colab CCUs & GPU/TPU VMs):
//   GET  /v1/compute/google/state
//   POST /v1/compute/google/start
//   POST /v1/compute/google/stop
//   POST /v1/compute/google/adopt
//   POST /v1/compute/google/keepalive
//   POST /v1/compute/google/exec
// Mutations follow AGENT-ADMIN-1 (person on local socket/dashboard, or agent while agent_admin is on, audited).
import {
  GoogleVmAdoptReq,
  GoogleVmExecReq,
  GoogleVmKeepAliveReq,
  GoogleVmStartReq,
  GoogleVmStopReq,
  hardwareLabel,
} from "../../protocol/google-compute.ts";
import { adminGate, adminRead } from "../admin/gate.ts";
import type { Core } from "../core.ts";
import { HttpError, json, parseWith, readJson } from "../http.ts";
import { LOCAL_BODY_MAX, limitWrite, route, type RouteCtx } from "../local-routes.ts";
import type { GoogleComputeService } from "./google-service.ts";

const services = new WeakMap<Core, GoogleComputeService>();
export function registerGoogleCompute(core: Core, svc: GoogleComputeService): void { services.set(core, svc); }
export function googleComputeFor(core: Core): GoogleComputeService | undefined { return services.get(core); }

function svcFor(c: RouteCtx): GoogleComputeService {
  const s = services.get(c.core);
  if (!s) throw new HttpError(503, "google_compute_unavailable", "Google account compute manager is not active on this daemon");
  return s;
}

route("GET", "/v1/compute/google/state", async (c) => {
  adminRead(c);
  c.noTimeout();
  const q = c.url.searchParams.get("refresh");
  const refresh = q === "1" || q === "true";
  return json(await svcFor(c).state({ refresh }));
});

route("POST", "/v1/compute/google/start", async (c) => {
  limitWrite(c);
  const b = parseWith(GoogleVmStartReq, await readJson(c.req, LOCAL_BODY_MAX));
  const hw = b.tpu ? `TPU ${b.tpu}` : b.gpu ? `GPU ${b.gpu}` : "CPU";
  adminGate(c, `started a Google Colab ${hw} VM${b.account ? ` on ${b.account}` : ""}`);
  c.noTimeout();
  return json(await svcFor(c).startVm(b));
});

route("POST", "/v1/compute/google/stop", async (c) => {
  limitWrite(c);
  const b = parseWith(GoogleVmStopReq, await readJson(c.req, LOCAL_BODY_MAX));
  adminGate(c, b.target === "all" ? "stopped Google Colab VMs" : `stopped Google Colab VM ${b.target}`);
  c.noTimeout();
  return json(await svcFor(c).stopVm(b));
});

route("POST", "/v1/compute/google/adopt", async (c) => {
  limitWrite(c);
  const b = parseWith(GoogleVmAdoptReq, await readJson(c.req, LOCAL_BODY_MAX));
  adminGate(c, b.endpoint ? `adopted Google Colab VM ${b.endpoint}` : "adopted running Google Colab VMs");
  c.noTimeout();
  return json(await svcFor(c).adoptVm(b));
});

route("POST", "/v1/compute/google/keepalive", async (c) => {
  limitWrite(c);
  const b = parseWith(GoogleVmKeepAliveReq, await readJson(c.req, LOCAL_BODY_MAX));
  adminGate(c, `kept alive Google Colab VM ${b.target}`);
  c.noTimeout();
  return json(await svcFor(c).keepAliveVm(b));
});

route("POST", "/v1/compute/google/exec", async (c) => {
  limitWrite(c);
  const b = parseWith(GoogleVmExecReq, await readJson(c.req, 128 * 1024));
  adminGate(c, `executed code on Google Colab VM ${b.target}`);
  c.noTimeout();
  const res = await svcFor(c).execVm(b);
  return json(res);
});

export { hardwareLabel };
