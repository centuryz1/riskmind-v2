import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

let fixture: InteractionFixture;
before(async () => {
  fixture = await createInteractionFixture();
  fixture.config.repoRoot = fixture.root;
  await fixture.restart();
});
after(async () => { await fixture?.close(); });

test("model assets summarize current projects when a historical source is unconfigured", async () => {
  const response = await fetch(`${fixture.url}/api/v2/model-assets/summary`);
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.equal(summary.v1Available, false);
  assert.equal(summary.counts.resultsV1, 0);
  assert.equal(summary.counts.projectsHistorical, 0);
  const current = await fetch(`${fixture.url}/api/v2/assets/results`);
  assert.equal(current.status, 200);
  assert.deepEqual((await current.json()).items, []);
  const caseId = await fixture.createCase();
  const managed = await fixture.app.sessionHost.ensureSession(caseId);
  assert.equal(managed.runtime.session.getActiveToolNames().includes("search_model_assets"), false);
  assert.equal(fixture.requests.length, 0);
  const models = await fetch(`${fixture.url}/api/v2/model-assets/results`);
  assert.equal(models.status, 200);
  assert.deepEqual((await models.json()).v2, []);
});

test("model asset routes accept reads and reject write requests", async () => {
  const response = await fetch(`${fixture.url}/api/v2/model-assets/results`, { method: "POST" });
  assert.equal(response.status, 405);
  assert.equal(fixture.requests.length, 0);
});

test("configured model assets retain a historical project's experiments and nested validation PSI", async () => {
  const sourceRoot = path.join(fixture.root, "historical-source");
  fs.mkdirSync(sourceRoot);
  fs.mkdirSync(path.join(fixture.root, "config"));
  fs.writeFileSync(path.join(fixture.root, "config/model-assets.local.json"), JSON.stringify({ sourceRoot, pythonExe: "python" }));
  const project = path.join(fixture.config.workbenchRoot, "legacy-model");
  const write = (relative: string, value: unknown) => {
    const file = path.join(project, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value));
  };
  write("case.json", { case_id: "legacy-model", goal: "历史模型", created_at: "2026-10-01" });
  write("manifests/selection.json", { model_id: "model-one" });
  write("experiments/exp-one/metrics.json", { model_id: "model-one", experiment_id: "exp-one", oof_metrics: { auc: .81, ks: .42 } });
  write("experiments/exp-one/config.json", { model_spec: { algorithm: "WOE_LR" }, features: ["turnover"] });
  write("validation/report.json", { model: { model_id: "model-one", algorithm: "WOE_LR" }, metrics: { auc: .79, ks: .4, sample_count: 1200 }, stability: { pd_psi: { psi: .034, bins: [{ label: "0–0.1", dev_count: 500, val_count: 200 }] } } });
  await fixture.restart();
  const response = await fetch(`${fixture.url}/api/v2/model-assets/projects/detail?caseId=legacy-model`);
  assert.equal(response.status, 200);
  const { detail } = await response.json();
  assert.equal(detail.experiments[0].model_id, "model-one");
  assert.equal(detail.experiments[0].oof.auc, .81);
  assert.equal(detail.validation.metrics.sample_count, 1200);
  assert.equal(detail.validation.stability.pd_psi.psi, .034);
  assert.equal(detail.validation.stability.pd_psi.bins.length, 1);
  const missing = await fetch(`${fixture.url}/api/v2/model-assets/projects/detail?caseId=missing`);
  assert.equal(missing.status, 404);
  assert.equal(fixture.requests.length, 0);

  const readerId = await fixture.createCase((body, step) => step === 0
    ? { tools: [{ name: "search_model_assets", args: { action: "project_detail", caseId: "legacy-model" } }] }
    : { text: `已查到模型: ${JSON.stringify(body.messages.findLast((m: any) => m.role === "tool")?.content).includes("model-one")}` });
  const managed = await fixture.app.sessionHost.ensureSession(readerId);
  assert.equal(managed.runtime.session.getActiveToolNames().includes("search_model_assets"), true);
  const done = await runAndSettle(fixture, readerId, () => fixture.json(readerId, "chat", { message: "查看 legacy-model 的模型资产" }));
  assert.equal(done.conversation.messages.at(-1).text, "已查到模型: true");
});
