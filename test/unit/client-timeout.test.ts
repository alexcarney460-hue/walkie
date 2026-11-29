import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { WalkieClient } from "../../src/client/index.ts";

test("an actual unix-socket timeout differs from an absent daemon", async () => {
  const dir = mkdtempSync(join(tmpdir(), "walkie-client-timeout-"));
  const socket = join(dir, "fixture.sock");
  const server = Bun.serve({ unix: socket, fetch: () => new Promise<Response>(() => {}) });
  try {
    const client = new WalkieClient({ socket, timeoutMs: 50, seatToken: "fixture" });
    await expect(client.request("GET", "/fixture")).rejects.toMatchObject({ code: "timeout", status: 0 });
    await expect(new WalkieClient({ socket: join(dir, "missing.sock"), timeoutMs: 200, seatToken: "fixture" }).healthz())
      .rejects.toMatchObject({ code: "daemon_unreachable" });
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("project creation reports an uncertain timeout and identifies the authority wait", async () => {
  const fetch = spyOn(globalThis, "fetch").mockImplementation((async () => { throw new DOMException("fixture", "TimeoutError"); }) as unknown as typeof globalThis.fetch);
  try {
    const client = new WalkieClient({ socket: "/tmp/fixture.sock", seatToken: "fixture" });
    await expect(client.createProject({ name: "fixture" })).rejects.toMatchObject({ code: "timeout", status: 0,
      message: expect.stringMatching(/authority.*(?:may|might|check)/i) });
  } finally { fetch.mockRestore(); }
});

test("a daemon HTTP timeout keeps its HTTP status", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: { code: "timeout", message: "fixture" } }), { status: 408 }));
  try {
    const client = new WalkieClient({ socket: "/tmp/fixture.sock", seatToken: "fixture" });
    await expect(client.request("GET", "/fixture")).rejects.toMatchObject({ code: "timeout", status: 408, message: "fixture" });
  } finally { fetch.mockRestore(); }
});

test("a timeout while reading a response body remains a timeout", async () => {
  const dir = mkdtempSync(join(tmpdir(), "walkie-client-body-timeout-"));
  const socket = join(dir, "fixture.sock");
  const server = Bun.serve({ unix: socket, fetch: () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
  })) });
  try {
    const client = new WalkieClient({ socket, timeoutMs: 50, seatToken: "fixture" });
    await expect(client.request("POST", "/fixture", {})).rejects.toMatchObject({ code: "timeout", status: 0 });
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the real CLI exits 2 and reports timeout for a busy local socket", async () => {
  const dir = mkdtempSync(join(tmpdir(), "walkie-cli-timeout-"));
  const socket = join(dir, "fixture.sock");
  const server = Bun.serve({ unix: socket, fetch: () => new Promise<Response>(() => {}) });
  try {
    const child = Bun.spawn([process.execPath, "src/cli/main.ts", "who"], { stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", NO_COLOR: "1", WALKIE_HOME: dir, WALKIE_SOCKET: socket } });
    const stderr = await new Response(child.stderr).text();
    expect(await child.exited).toBe(2);
    expect(stderr).toContain("timed out");
    expect(stderr).not.toContain("daemon not reachable");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 20_000);
