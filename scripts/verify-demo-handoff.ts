import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRiskMindServer } from "../server/index.ts";
import { loadAppConfig } from "../server/config.ts";
import { recordPath, verifyDemoManifest, verifyReleaseLayout, type DemoManifest } from "./demo-records.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest: DemoManifest = JSON.parse(fs.readFileSync(path.join(root, "demo/manifest.json"), "utf8"));
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const serve = process.argv.slice(2).includes("--serve");
if (process.argv.slice(2).some(argument => argument !== "--serve")) throw new Error("Usage: npm run demo:check [-- --serve]");

verifyReleaseLayout(manifest);
verifyDemoManifest(root, manifest);
const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "rm-demo-")));
const envBefore = { ...process.env };
let app: ReturnType<typeof createRiskMindServer> | undefined;

try {
  for (const item of manifest.files) {
    const destination = recordPath(temporary, item.path);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(recordPath(root, item.path), destination);
  }
  // Include the release's saved default model even when its credentials are absent.
  // A manifest-only copy otherwise misses the configuration used by start_v2.cmd.
  fs.copyFileSync(path.join(root, "workbench", "_settings.json"), path.join(temporary, "workbench", "_settings.json"));
  for (const key of Object.keys(process.env)) {
    if (/(?:_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN)$/.test(key)) delete process.env[key];
  }
  // Emulate a stale environment token for a different API endpoint. This is a
  // synthetic token and unreachable loopback URL, never a real model credential.
  process.env.ANTHROPIC_AUTH_TOKEN = "demo-handoff-unused-placeholder";
  process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1/incompatible-anthropic";
  process.env.RISKMIND_V2_WORKBENCH = path.join(temporary, "workbench");
  process.env.PI_CODING_AGENT_DIR = path.join(temporary, "empty-model-config");
  process.env.RISKMIND_V2_TELEMETRY = "1";
  fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
  const config = { ...loadAppConfig(), host: "127.0.0.1", port: 0, vknow: undefined };
  const open = async () => {
    app = createRiskMindServer(config);
    await new Promise<void>((resolve, reject) => {
      app!.server.once("error", reject);
      app!.server.listen(0, "127.0.0.1", resolve);
    });
    const address = app.server.address();
    assert.ok(address && typeof address !== "string");
    return `http://127.0.0.1:${address.port}`;
  };
  let origin = await open();
  const json = async (route: string, body?: unknown): Promise<any> => {
    const response = await fetch(`${origin}${route}`, body === undefined ? { signal: AbortSignal.timeout(30_000) } : {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    assert.equal(response.status, 200, `HTTP ${response.status}: ${route}`);
    return response.json();
  };
  const health = await json("/api/v2/health");
  assert.equal(health.models.length, 0, "This acceptance run must have no configured model credentials");
  const listing = await json("/api/v2/cases");
  const emptyCaseId = "empty-handoff-probe";
  const created = await fetch(`${origin}/api/v2/cases`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ caseId: emptyCaseId, goal: "Read-only handoff acceptance" }),
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(created.status, 201, "An empty project can be created without model credentials");
  const emptyApi = `/api/v2/cases/${emptyCaseId}`;
  const emptyView = await json(emptyApi);
  assert.equal(emptyView.conversation.messages.length, 0);
  assert.equal((await json(`${emptyApi}/research`)).state.runs.length, 0, "An empty project must not inherit old experiments");
  const rejectedChat = await fetch(`${origin}${emptyApi}/chat`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Only reply OK" }), signal: AbortSignal.timeout(30_000),
  });
  assert.equal(rejectedChat.status, 400, "Sending requires model credentials");
  assert.match((await rejectedChat.json()).error, /尚未配置|凭据/);
  assert.equal((await json(emptyApi)).conversation.messages.length, 0, "A rejected send must not append a user message");
  const items = [];
  for (const entry of manifest.cases) {
    assert.ok(listing.cases.some((item: any) => item.caseId === entry.id));
    const api = `/api/v2/cases/${encodeURIComponent(entry.id)}`;
    const view = await json(api);
    assert.ok(view.conversation.messages.length > 0, `Missing original conversation: ${entry.id}`);
    assert.equal(view.detail.charts.length, entry.chart_count);
    assert.equal(view.conversation.sessionFiles.length, entry.sessions.length);
    const research = await json(`${api}/research`);
    assert.equal(research.state.runs.length, entry.research_run_count);
    assert.equal(research.state.championRunId, entry.champion_run_id);
    for (const session of entry.sessions) {
      const filename = path.posix.basename(session.path);
      const historical = await json(`${api}?sessionPath=${encodeURIComponent(filename)}`);
      assert.equal(historical.conversation.sessionId, session.id);
      assert.ok(historical.conversation.messages.length > 0);
      const switched = await json(`${api}/session/switch`, { sessionPath: filename });
      assert.equal(switched.conversation.sessionId, session.id);
      const managed = await app!.sessionHost.ensureSession(entry.id);
      assert.equal(managed.runtime.session.sessionManager.getCwd(), app!.caseService.caseRoot(entry.id));
    }
    for (const chart of view.detail.charts) {
      const response = await fetch(`${origin}${chart.url}`);
      assert.equal(response.status, 200, `Missing chart: ${chart.filename}`);
      const expected = manifest.files.find(file => file.path === `${entry.path}/scratch/charts/${chart.filename}`)!;
      assert.equal(hash(Buffer.from(await response.arrayBuffer())), expected.sha256);
    }
    const { detail: results } = await json(`/api/v2/model-assets/projects/detail?caseId=${encodeURIComponent(entry.id)}`);
    assert.equal(results.currentModels.length, 2, `Missing frozen model family: ${entry.id}`);
    for (const model of results.currentModels) {
      assert.equal(model.frozen, true, `${entry.id}/${model.family} freeze`);
      assert.equal(model.verified, true, `${entry.id}/${model.family} Dev verification`);
      assert.ok(model.evaluations.some((evaluation: any) => evaluation.id === "oot" && evaluation.verified), `${entry.id}/${model.family} OOT verification`);
      assert.equal(model.evidenceWarnings.length, 0, `${entry.id}/${model.family} evidence warning`);
      for (const evaluation of model.evaluations) {
        const response = await fetch(`${origin}${api}/files?path=${encodeURIComponent(evaluation.predictionsPath)}`);
        assert.equal(response.status, 200, `Prediction download: ${entry.id}/${model.family}/${evaluation.id}`);
        const expected = manifest.files.find(file => file.path === `${entry.path}/${evaluation.predictionsPath}`)!;
        assert.equal(hash(Buffer.from(await response.arrayBuffer())), expected.sha256);
      }
    }
    const exported = await fetch(`${origin}${api}/export/notebook`);
    assert.equal(exported.status, 200, `Notebook export: ${entry.id}`);
    const notebook = await exported.json();
    assert.equal(notebook.nbformat, 4);
    assert.ok(notebook.cells.some((cell: any) => cell.outputs?.some((output: any) => output.data?.["image/png"])), `Notebook chart export: ${entry.id}`);
    const telemetry = await json(`${api}/telemetry`);
    const snapshot = JSON.parse(fs.readFileSync(recordPath(root, `${entry.path}/runtime/telemetry-history.json`), "utf8"));
    assert.equal(telemetry.summary.totalRuns, snapshot.runs.length);
    assert.equal(telemetry.summary.totalTurns, snapshot.turns.length);
    assert.equal(telemetry.summary.totalToolCalls, snapshot.tool_calls.length);
    items.push({ case: entry.id, research_runs: entry.research_run_count, sessions: entry.sessions.length,
      charts: entry.chart_count, verified_models: 2, telemetry_runs: telemetry.summary.totalRuns, notebook_exported: true });
  }
  await app!.close();
  origin = await open();
  assert.equal((await json(emptyApi)).conversation.messages.length, 0);
  assert.equal((await json(`${emptyApi}/research`)).state.runs.length, 0);
  for (const entry of manifest.cases) {
    const api = `/api/v2/cases/${encodeURIComponent(entry.id)}`;
    assert.equal((await json(`${api}/research`)).state.runs.length, entry.research_run_count);
    assert.equal((await json(api)).conversation.sessionFiles.length, entry.sessions.length);
    assert.equal((await json(`${api}/telemetry`)).summary.totalRuns, items.find(item => item.case === entry.id)!.telemetry_runs);
  }
  verifyDemoManifest(temporary, manifest); // Opening/switching/exporting must preserve the source records.
  console.log(JSON.stringify({ passed: true, credentials: "empty isolated model directory", release_settings_loaded: true,
    stale_endpoint_environment: "synthetic token with incompatible loopback endpoint",
    empty_project_readable: true, no_credentials_chat_status: rejectedChat.status,
    restarted: true, records_unchanged: true, cases: items }, null, 2));
  if (serve) {
    console.log(`DEMO_PREVIEW_URL=${origin}`);
    await new Promise<void>(resolve => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve); });
  }
} finally {
  await app?.close();
  for (const key of Object.keys(process.env)) if (!(key in envBefore)) delete process.env[key];
  Object.assign(process.env, envBefore);
  assert.equal(path.dirname(temporary), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(temporary).startsWith("rm-demo-"));
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
}
