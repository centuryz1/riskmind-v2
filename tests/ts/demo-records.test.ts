import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { captureDemoManifest, recordPath, verifyDemoManifest } from "../../scripts/demo-records.ts";

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-demo-records-"));
  const caseId = "合成案例";
  const prefix = `workbench/${caseId}`;
  const write = (relative: string, value: unknown) => {
    const file = path.join(root, prefix, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  };
  write("case.json", { case_id: caseId });
  write("runtime/research-state.json", { championRunId: "EXP01", runs: [{ id: "EXP01", parentId: null, artifactPaths: ["workspace/evidence.txt"] }] });
  write("runtime/telemetry-history.json", { schema_version: 1, runs: [], turns: [], tool_calls: [] });
  write("runtime/tool-output/original.txt", "Full historical output\r\n");
  write("runtime/vknow-experience-cards/draft.json", { status: "draft" });
  write("runtime/agent-interactions.json", { status: "live" });
  write("runtime/telemetry.db", "local database");
  write("scratch/scorecard-project.lock", "local lock");
  write("scratch/charts/index.json", [{ filename: "one.png", rel_path: "scratch/charts/one.png" }]);
  write("scratch/charts/one.png", "chart fixture");
  write("scratch/sessions/source.jsonl", JSON.stringify({ type: "session", id: "source-id", cwd: "D:/original/case" }) + "\r\n");
  write("manifests/input-files.json", { files: [], versions: [] });
  write("workspace/evidence.txt", "Saved result\r\nSecond line\n");
  write("workspace/research/evidence-index.json", { bindings: [{ run_id: "EXP01", evidence: [{ path: "workspace/evidence.txt", lines: [1] }] }] });
  write("workspace/research/review-report.md", "# Current research\n- **基准编号**：`EXP01`\n");
  return { root, caseId, prefix, write, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test("demo snapshots retain exact evidence bytes and source session headers while excluding live state", () => {
  const f = fixture();
  try {
    const manifest = captureDemoManifest(f.root, [f.caseId], []);
    assert.deepEqual(verifyDemoManifest(f.root, manifest), { cases: 1, runs: 1, sessions: 1, models: 0, files: manifest.files.length });
    assert.ok(manifest.files.some(file => file.path.endsWith("runtime/tool-output/original.txt")));
    assert.ok(manifest.files.some(file => file.path.endsWith("runtime/vknow-experience-cards/draft.json")));
    assert.ok(!manifest.files.some(file => /agent-interactions|telemetry\.db|project\.lock/.test(file.path)));
    assert.equal(manifest.cases[0].sessions[0].source_cwd, "D:/original/case");
    assert.ok(fs.readFileSync(path.join(f.root, f.prefix, "workspace/evidence.txt")).includes(Buffer.from("\r\n")));
  } finally { f.close(); }
});

test("a changed or omitted evidence file fails verification", () => {
  const f = fixture();
  try {
    const manifest = captureDemoManifest(f.root, [f.caseId], []);
    f.write("workspace/evidence.txt", "Edited result\r\nSecond line\n");
    assert.throws(() => verifyDemoManifest(f.root, manifest), /SHA256 mismatch/);
    const refreshed = captureDemoManifest(f.root, [f.caseId], []);
    refreshed.files = refreshed.files.filter(file => !file.path.endsWith("workspace/evidence.txt"));
    assert.throws(() => verifyDemoManifest(f.root, refreshed), /Incomplete record inventory/);
  } finally { f.close(); }
});

test("omitting the case or one original session cannot turn an incomplete manifest into a success", () => {
  const f = fixture();
  try {
    const missingSession = captureDemoManifest(f.root, [f.caseId], []);
    missingSession.cases[0].sessions = [];
    assert.throws(() => verifyDemoManifest(f.root, missingSession), /Incomplete session/);
    const missingCase = captureDemoManifest(f.root, [f.caseId], []);
    missingCase.cases = [];
    assert.throws(() => verifyDemoManifest(f.root, missingCase), /Missing or duplicate demo cases/);
  } finally { f.close(); }
});

test("every frozen bundle in the file inventory must be represented in the model inventory", () => {
  const f = fixture();
  try {
    f.write("workspace/scorecard/models/revision/hash/freeze.json", { model_sha256: "0".repeat(64), artifact_sha256: {} });
    f.write("workspace/scorecard/models/revision/hash/manifest.json", { model_type: "woe_lr" });
    const manifest = captureDemoManifest(f.root, [f.caseId], []);
    manifest.models = [];
    assert.throws(() => verifyDemoManifest(f.root, manifest), /Incomplete model inventory/);
  } finally { f.close(); }
});

test("a missing experiment parent fails even when the individual files have correct hashes", () => {
  const f = fixture();
  try {
    f.write("runtime/research-state.json", { championRunId: "EXP01", runs: [{ id: "EXP01", parentId: "missing", artifactPaths: ["workspace/evidence.txt"] }] });
    assert.throws(() => verifyDemoManifest(f.root, captureDemoManifest(f.root, [f.caseId], [])), /Missing parent/);
  } finally { f.close(); }
});

test("each recorded experiment needs an evidence binding", () => {
  const f = fixture();
  try {
    f.write("workspace/research/evidence-index.json", { bindings: [] });
    assert.throws(() => verifyDemoManifest(f.root, captureDemoManifest(f.root, [f.caseId], [])), /Incomplete evidence binding/);
  } finally { f.close(); }
});

test("a stale review report fails even when its file hash matches the snapshot", () => {
  const f = fixture();
  try {
    f.write("workspace/research/review-report.md", "- **基准编号**：`EXP00`\n");
    assert.throws(() => verifyDemoManifest(f.root, captureDemoManifest(f.root, [f.caseId], [])), /Research report champion mismatch/);
  } finally { f.close(); }
});

test("manifest paths cannot traverse or follow a link out of the repository", () => {
  const f = fixture();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-demo-outside-"));
  try {
    for (const value of ["../outside", "C:/outside", "/outside", "workbench/../outside", "workbench\\outside"]) {
      assert.throws(() => recordPath(f.root, value), /Invalid record path/);
    }
    fs.writeFileSync(path.join(outside, "private.txt"), "outside snapshot");
    fs.symlinkSync(outside, path.join(f.root, "external"), process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => recordPath(f.root, "external/private.txt"), /escapes repository/);
  } finally { f.close(); fs.rmSync(outside, { recursive: true, force: true }); }
});
