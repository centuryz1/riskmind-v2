import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { currentModelSummary, readCurrentModelAssets } from "../../extensions/model-assets/current-results.ts";
import { listProjectFiles } from "../../server/project-storage.ts";

const sha = (text: string | Buffer) => crypto.createHash("sha256").update(text).digest("hex");
function fixture(t: any) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-result-reader-"));
  t.after(() => { assert.ok(path.basename(root).startsWith("riskmind-result-reader-")); fs.rmSync(root, { recursive: true, force: true }); });
  const write = (relative: string, value: any) => {
    const file = path.join(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    return sha(fs.readFileSync(file));
  };
  const metrics = { auc: 1, ks: 1, rows: 4, bad_rate: .5 };
  const predictions = 'actual_label,bad_probability,subject_id\n0,0.1,"quoted,id"\n1,0.9,b\n0,0.3,c\n1,0.7,d\n';
  const sampleSha = write("workspace/splits/dev.csv", "target,value\n0,1\n1,2\n0,3\n1,4\n");
  const makeModel = (family: string, revision: string, name: string) => {
    const modelPath = `workspace/${family}/models/${revision}/${name}`;
    const params = {}, features = ["revenue"];
    const hashes = Object.fromEntries(["manifest.json", "model.json", "preprocess.json"].map((file) => [file, write(`${modelPath}/${file}`, file === "manifest.json"
      ? { target: "target", features, params, frozen_at: "2026-12-01T01:00:00Z", training_metrics: metrics,
        validation_metrics: metrics, inputs: { validation: { sha256: sampleSha } } } : {})]));
    const modelSha = sha(JSON.stringify(hashes));
    write(`${modelPath}/freeze.json`, { artifact_sha256: hashes, model_sha256: modelSha });
    const entry = { path: modelPath, model_sha256: modelSha, features, params };
    write(`${modelPath}/experiment.json`, entry);
    write(`${modelPath}/${family === "scorecard" ? "scorecard_details" : "xgboost_details"}.json`, family === "scorecard"
      ? { features: [{ feature: "revenue", coef: .3, iv: .2, bins: [{ bin: "B1", bad_rate: .1, total: 20, woe: .2 }] }] }
      : { feature_importance: [{ feature: "revenue", gain: 4 }] });
    const predictionSha = write(`${modelPath}/development-predictions.csv`, predictions);
    const receipt = { model_sha256: modelSha, metrics, predictions: `${modelPath}/development-predictions.csv`, predictions_sha256: predictionSha, validation_sha256: sampleSha };
    write(`${modelPath}/development-verification.json`, receipt);
    const terms = { target: "target", label_definition: "bad=1", sample_unit: "application", prediction_time: "application day" };
    return { entry, modelPath, receipt, version: { baseline: entry, comparisons: [], terms, verification: receipt,
      splits: { validation: { path: "workspace/splits/dev.csv", sha256: sampleSha } } } };
  };
  const read = () => readCurrentModelAssets(root, listProjectFiles(root, ["workspace"]));
  return { root, write, read, makeModel, metrics, predictions };
}

test("current results bind each model's metrics, frozen variables, diagnostics and artifact links", (t) => {
  const f = fixture(t), lr = f.makeModel("scorecard", "r1", "lr"), tree = f.makeModel("xgboost", "r2", "tree");
  f.write("workspace/scorecard/project.json", { active: "r1", versions: { r1: lr.version } });
  f.write("workspace/xgboost/project.json", { active: "r2", versions: { r2: tree.version } });
  f.write("runtime/research-state.json", { championRunId: "EXP01", runs: [{ id: "EXP01", hypothesis: "test" }] });
  const { models, research } = f.read();
  assert.equal(models.length, 2);
  assert.ok(models.every((model) => model.frozen && model.verified));
  assert.notEqual(models[0].model_id, models[1].model_id);
  assert.equal(models[0].feature_details[0].coefficient, .3);
  assert.equal(models[1].feature_details[0].importance, 4);
  assert.equal(models[0].evaluations[0].metrics.roc_curve.at(-1).tpr, 1);
  assert.equal(models[0].evaluations[0].metrics.deciles.reduce((sum: number, bin: any) => sum + bin.sample_count, 0), 4);
  assert.ok(models[0].artifacts.every((file: any) => file.path.startsWith(lr.modelPath)));
  assert.equal(research?.championRunId, "EXP01");
  const summary = currentModelSummary(models[0]);
  assert.equal(summary.evaluations[0].metrics.auc, 1);
  assert.equal(summary.evaluations[0].metrics.roc_curve, undefined);
  assert.equal(summary.feature_details, undefined);
});

test("archived scopes and comparison models remain distinct and never inherit another model's OOT", (t) => {
  const f = fixture(t), lr = f.makeModel("scorecard", "old", "lr"), candidate = f.makeModel("scorecard", "new", "candidate");
  candidate.version.comparisons.push({ ...candidate.entry, path: "workspace/scorecard/models/new/missing", question: "failed attempt" } as never);
  candidate.version.baseline = { ...candidate.entry };
  (candidate.version as any).oot_evaluation = { model_sha256: "different-model", target: "target", metrics: f.metrics };
  f.write("workspace/scorecard/project.json", { active: "new", versions: { old: lr.version, new: candidate.version } });
  const { models } = f.read();
  assert.equal(models.length, 3);
  assert.equal(models[0].activeScope, false);
  assert.equal(models[1].activeScope, true);
  assert.equal(models[1].evaluations.some((evaluation: any) => evaluation.id === "oot"), false);
  assert.match(models[1].evidenceWarnings.join(" "), /OOT/);
  assert.equal(models[2].frozen, false);
  assert.equal(models[2].development, null);
});

test("changed frozen files or predictions cannot be presented as verified results", (t) => {
  const f = fixture(t), lr = f.makeModel("scorecard", "r1", "lr");
  f.write("workspace/scorecard/project.json", { active: "r1", versions: { r1: lr.version } });
  f.write(`${lr.modelPath}/development-predictions.csv`, "changed");
  let model = f.read().models[0];
  assert.equal(model.verified, false);
  assert.equal(model.evaluations[0].metrics.roc_curve, undefined);
  f.write(`${lr.modelPath}/model.json`, { changed: true });
  model = f.read().models[0];
  assert.equal(model.frozen, false);
  assert.equal(model.development, null);
});

test("invalid model paths do not leak files or hide valid models in the same project", (t) => {
  const f = fixture(t), lr = f.makeModel("scorecard", "r1", "lr");
  lr.version.comparisons.push({ path: "../../outside", features: [] } as never);
  f.write("workspace/scorecard/project.json", { active: "r1", versions: { r1: lr.version } });
  const result = f.read();
  assert.equal(result.models.length, 1);
  assert.match(result.warnings.join(" "), /路径无效/);
});

test("OOT receipts from a relocated workbench stay bound to the exact model and sample", (t) => {
  const f = fixture(t), lr = f.makeModel("scorecard", "r1", "lr");
  const inputSha = f.write("workspace/splits/oot.csv", "target,value\n0,5\n1,6\n0,7\n1,8\n");
  const predictionPath = `${lr.modelPath}/evaluations/${inputSha}/predictions.csv`;
  const receiptPath = `${lr.modelPath}/evaluations/${inputSha}/receipt.json`;
  const oldRoot = `C:/old/workbench/${path.basename(f.root)}`;
  const predictionSha = f.write(predictionPath, f.predictions);
  const receipt = { model_sha256: lr.entry.model_sha256, input_sha256: inputSha, target: "target", metrics: f.metrics,
    prediction_sha256: predictionSha, prediction_path: `${oldRoot}/${predictionPath}`, receipt_path: `${oldRoot}/${receiptPath}` };
  f.write(receiptPath, receipt);
  const oot = { ...receipt, oot_path: "workspace/splits/oot.csv", psi: { psi: .03, bins: [{ expected_rate: .1, actual_rate: .2 }] } };
  f.write(`${lr.modelPath}/oot-report.json`, oot);
  (lr.version as any).oot_evaluation = oot;
  f.write("workspace/scorecard/project.json", { active: "r1", versions: { r1: lr.version } });
  const evaluation = f.read().models[0].evaluations.find((evaluation: any) => evaluation.id === "oot");
  assert.equal(evaluation.verified, true);
  assert.equal(evaluation.sampleFingerprint, inputSha);
  assert.equal(evaluation.stability.pd_psi.psi, .03);
  assert.equal(evaluation.predictionsPath, predictionPath);
});
