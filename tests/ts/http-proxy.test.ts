import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

test("owned SDK exports HTTP dispatcher configuration", async () => {
  const sdk = await import("@earendil-works/pi-coding-agent");
  assert.equal(typeof Reflect.get(sdk, "configureHttpDispatcher"), "function");
});

test("embedded Agent requests honor the environment proxy and localhost bypass", { timeout: 20_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-proxy-test-"));
  const sockets = new Set<Socket>();
  const proxy = http.createServer((_req, res) => res.end("PROXIED_MODEL_RESPONSE"));
  const local = http.createServer((_req, res) => res.end("LOCAL_RESOURCE_RESPONSE"));
  proxy.on("connect", (_req, socket, head) => {
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    let request = head.toString();
    const reply = () => {
      if (!request.includes("\r\n\r\n")) return;
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 22\r\nConnection: close\r\n\r\nPROXIED_MODEL_RESPONSE");
    };
    socket.on("data", chunk => { request += chunk.toString(); reply(); });
    reply();
  });
  for (const server of [proxy, local]) {
    server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
  }
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    for (const server of [proxy, local]) {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("riskmind-proxy-test-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  for (const server of [proxy, local]) await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const proxyAddress = proxy.address();
  const localAddress = local.address();
  assert.ok(proxyAddress && typeof proxyAddress === "object");
  assert.ok(localAddress && typeof localAddress === "object");
  const proxyUrl = `http://127.0.0.1:${proxyAddress.port}`;
  const script = `
    import { createRiskMindServer } from "./server/index.ts";
    import { loadAppConfig } from "./server/config.ts";
    import { initializePiHttpTransport } from "./server/http-runtime.ts";
    initializePiHttpTransport();
    initializePiHttpTransport();
    const app = createRiskMindServer(loadAppConfig());
    try {
      const remote = await fetch("http://model-endpoint.invalid/probe", { signal: AbortSignal.timeout(5000) });
      const local = await fetch("http://127.0.0.1:${localAddress.port}/probe", { signal: AbortSignal.timeout(5000) });
      console.log(JSON.stringify({ remote: await remote.text(), local: await local.text() }));
    } finally { await app.close(); }
  `;
  const result = await run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: repoRoot, timeout: 10_000, windowsHide: true,
    env: { ...process.env, RISKMIND_V2_WORKBENCH: root, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0",
      HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, http_proxy: proxyUrl, https_proxy: proxyUrl,
      NO_PROXY: "localhost,127.0.0.1", no_proxy: "localhost,127.0.0.1" },
  }).then(value => ({ ...value, code: 0 }), (error: any) => ({ stdout: error.stdout || "", stderr: error.stderr || "", code: error.code }));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), { remote: "PROXIED_MODEL_RESPONSE", local: "LOCAL_RESOURCE_RESPONSE" });
});
