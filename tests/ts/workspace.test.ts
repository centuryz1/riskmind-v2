import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-workspace-"));
const project = path.join(root, "project");
const resources = path.join(root, "enabled-resource");
const other = path.join(root, "other-project");
for (const dir of [project, resources, other, path.join(project, "workspace"), path.join(project, "scratch"), path.join(project, "inputs")]) fs.mkdirSync(dir, { recursive: true });
const moduleUrl = new URL("../../extensions/agent-workspace/guardrails.ts", import.meta.url);
async function guards(): Promise<any> {
  assert.equal(fs.existsSync(moduleUrl), true, "generic workspace guards must be available");
  return import(moduleUrl.href);
}
after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
const options = { caseRoot: project, resourceRoots: [resources] };

test("project source and result files are writable independently of modeling stages", async () => {
  const g = await guards();
  for (const file of ["workspace/src/model.py", "workspace/models/model.json", "workspace/reports/result.md", "scratch/notes.md"]) assert.equal(g.assertWorkspaceWriteAllowed(options, file).allowed, true, file);
});
test("user input and host records cannot be overwritten", async () => {
  const g = await guards();
  for (const file of ["inputs/dataset.csv", "runtime/agent-interactions.json", "case.json", "requests/chat-attachments/index.json", "scratch/sessions/history.jsonl", "scratch/notebook_cells.jsonl", "scratch/charts/index.json"]) assert.equal(g.assertWorkspaceWriteAllowed(options, file).allowed, false, file);
});
test("ordinary project files are not classified by holdout names or split markers", async () => {
  const g = await guards();
  fs.mkdirSync(path.join(project, "manifests"), { recursive: true });
  fs.writeFileSync(path.join(project, "manifests/split-manifest.json"), "{}");
  for (const file of ["inputs/dataset.csv", "inputs/raw/events.csv", "workspace/evaluation.parquet", "workspace/models/model.json"]) assert.equal(g.assertWorkspaceReadAllowed(options, file).allowed, true, file);
});
test("only explicitly enabled resources are readable and none are writable", async () => {
  const g = await guards();
  assert.equal(g.assertWorkspaceReadAllowed(options, path.join(resources, "SKILL.md")).allowed, true);
  assert.equal(g.assertWorkspaceReadAllowed({ ...options, resourceRoots: [] }, path.join(resources, "SKILL.md")).allowed, false);
  assert.equal(g.assertWorkspaceWriteAllowed(options, path.join(resources, "script.py")).allowed, false);
  assert.equal(g.assertWorkspaceReadAllowed(options, path.join(other, "secret.csv")).allowed, false);
});
test("directory links cannot escape project or resource boundaries", async () => {
  const g = await guards();
  fs.symlinkSync(other, path.join(project, "workspace/escaped"), "junction");
  fs.symlinkSync(other, path.join(resources, "escaped"), "junction");
  assert.equal(g.assertWorkspaceWriteAllowed(options, "workspace/escaped/result.md").allowed, false);
  assert.equal(g.assertWorkspaceReadAllowed(options, path.join(resources, "escaped/secret.csv")).allowed, false);
});

test("absolute project junction aliases preserve writable and protected path semantics", async () => {
  const g = await guards();
  const alias = path.join(root, "project-alias");
  fs.symlinkSync(project, alias, "junction");
  fs.mkdirSync(path.join(project, "runtime"), { recursive: true });
  fs.symlinkSync(path.join(project, "workspace"), path.join(project, "inputs/writable-link"), "junction");
  fs.symlinkSync(project, path.join(project, "inputs/project-link"), "junction");
  fs.symlinkSync(path.join(project, "runtime"), path.join(project, "workspace/host-link"), "junction");
  for (const aliased of [options, { ...options, caseRoot: alias }]) {
  for (const file of ["workspace/src/alias.py", "scratch/notes.txt"]) {
    const checked = g.assertWorkspaceWriteAllowed(aliased, path.join(alias, file));
    assert.equal(checked.allowed, true, file);
    fs.mkdirSync(path.dirname(checked.resolvedPath), { recursive: true });
    fs.writeFileSync(checked.resolvedPath, "alias-result");
    assert.equal(fs.readFileSync(path.join(project, file), "utf8"), "alias-result");
  }
  for (const file of ["inputs/dataset.csv", "inputs/writable-link/forged.txt", "inputs/project-link/workspace/forged.txt", "runtime/state.json", "scratch/sessions/forged.jsonl", "workspace/host-link/state.json"]) {
    assert.equal(g.assertWorkspaceWriteAllowed(aliased, path.join(alias, file)).allowed, false, file);
  }
  }
});

test("dangling directory links are denied before an output path is authorized", async () => {
  const g = await guards();
  const missing = path.join(other, "not-created");
  fs.symlinkSync(missing, path.join(project, "workspace/dangling"), "junction");
  assert.equal(g.assertWorkspaceWriteAllowed(options, "workspace/dangling/result.txt").allowed, false);
  assert.equal(g.assertWorkspaceReadAllowed(options, "workspace/dangling/result.txt").allowed, false);
  assert.equal(fs.existsSync(missing), false);
});
test("sensitive output is redacted and long output is retained outside writable records", async () => {
  const g = await guards();
  const output = g.sanitizeToolOutput("13812345678 11010119900101123X\n" + "row\n".repeat(250), project, "python_exec");
  assert.equal(output.redactedCount, 2);
  assert.equal(output.truncated, true);
  assert.equal(output.text.includes("13812345678"), false);
  assert.equal(fs.existsSync(output.savedFullPath), true);
  assert.equal(g.assertWorkspaceWriteAllowed(options, output.savedFullPath).allowed, false);
});
