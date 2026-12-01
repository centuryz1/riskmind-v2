import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const DEMO_CASE_IDS = ["供应链订单贷-演示", "微业贷-演示", "票税贷-演示", "科企贷-演示"];
const SUPPLEMENTAL_PATHS = [
  "workbench/111", "workbench/DS1浏览器评分卡", "workbench/建模", "workbench/project-1795656998396",
  "workbench/scorecard-ds1-smoke-20261201", "evals/archive/20261130-agent-task-eval",
  // Retain the original demo uploads explicitly; new temporary uploads are not
  // release evidence and must not enter future snapshots automatically.
  "workbench/_uploads/1796105192035_1_DS1_贷前准入_数据宽表.csv",
  "workbench/_uploads/1796105192037_2_DS1_贷前准入_数据字典.xlsx",
  "workbench/_uploads/1796105192038_3_DS1_贷前准入_数据说明.xlsx",
];
const RUNTIME_FILES = new Set(["research-state.json", "telemetry-history.json"]);
const RUNTIME_DIRECTORIES = new Set(["vknow-experience-cards", "tool-output"]);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));

export interface DemoFile { path: string; bytes: number; sha256: string }
export interface DemoCase {
  id: string;
  path: string;
  synthetic: true;
  research_run_count: number;
  champion_run_id: string | null;
  chart_count: number;
  sessions: Array<{ path: string; id: string; source_cwd: string; source_parent_session?: string }>;
}
export interface DemoModel { path: string; case_path: string; project_path: string; model_type: string; model_sha256: string }
export interface DemoManifest {
  schema_version: 1;
  demo_date: string;
  captured_at: string;
  release_tag: string;
  source: { base_commit: string; note: string };
  cases: DemoCase[];
  supplemental_paths: string[];
  models: DemoModel[];
  files: DemoFile[];
}

/** No absolute paths, traversals or links outside the selected repository. */
export function recordPath(root: string, relative: string): string {
  if (typeof relative !== "string" || !relative || relative.includes("\\") || path.posix.isAbsolute(relative)
      || /^[A-Za-z]:/.test(relative) || relative.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error(`Invalid record path: ${relative}`);
  }
  const resolvedRoot = fs.realpathSync(root);
  const file = path.resolve(resolvedRoot, ...relative.split("/"));
  const rel = path.relative(resolvedRoot, file);
  if (rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`Record escapes repository: ${relative}`);
  if (fs.existsSync(file)) {
    const actual = path.relative(resolvedRoot, fs.realpathSync(file));
    if (actual.startsWith(`..${path.sep}`) || path.isAbsolute(actual)) throw new Error(`Record link escapes repository: ${relative}`);
  }
  return file;
}

function includeRecord(relative: string): boolean {
  const parts = relative.split("/");
  if (parts.some(part => ["__pycache__", ".cache", "node_modules", ".pytest_cache"].includes(part))) return false;
  if (/\.(?:db(?:-shm|-wal)?|log|pyc|lock|pending|tmp)$/.test(relative)) return false;
  if (relative.startsWith("workbench/")) {
    const runtime = parts.indexOf("runtime");
    if (runtime >= 0 && parts[runtime + 1] && !(RUNTIME_FILES.has(parts[runtime + 1]) || RUNTIME_DIRECTORIES.has(parts[runtime + 1]))) return false;
    if (parts.includes("evaluations") || relative.includes("/scratch/tmp/")) return false;
  }
  return true;
}

export function listRecords(root: string, prefixes: string[]): string[] {
  const found = new Set<string>();
  const visit = (relative: string) => {
    const file = recordPath(root, relative);
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`Snapshot requires ordinary files: ${relative}`);
    if (!includeRecord(relative)) return;
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(file).sort()) visit(`${relative}/${name}`);
    } else if (stat.isFile()) found.add(relative);
  };
  for (const prefix of prefixes) visit(prefix);
  return [...found].sort();
}

export function captureDemoManifest(root: string, caseIds = DEMO_CASE_IDS, supplementalPaths = SUPPLEMENTAL_PATHS): DemoManifest {
  const prefixes = [...caseIds.map(id => `workbench/${id}`), ...supplementalPaths];
  const paths = listRecords(root, prefixes);
  const files = paths.map(relative => {
    const bytes = fs.readFileSync(recordPath(root, relative));
    return { path: relative, bytes: bytes.length, sha256: sha256(bytes) };
  });
  const cases: DemoCase[] = caseIds.map(id => {
    const prefix = `workbench/${id}`;
    const state = readJson(recordPath(root, `${prefix}/runtime/research-state.json`));
    return {
      id, path: prefix, synthetic: true, research_run_count: state.runs.length, champion_run_id: state.championRunId,
      chart_count: readJson(recordPath(root, `${prefix}/scratch/charts/index.json`)).length,
      sessions: paths.filter(file => file.startsWith(`${prefix}/scratch/sessions/`) && file.endsWith(".jsonl")).map(file => {
        const header = JSON.parse(fs.readFileSync(recordPath(root, file), "utf8").split(/\r?\n/)[0]);
        return { path: file, id: header.id, source_cwd: header.cwd,
          ...(header.parentSession ? { source_parent_session: header.parentSession } : {}) };
      }),
    };
  });
  const models = paths.filter(file => file.endsWith("/freeze.json")).map(file => {
    const modelPath = path.posix.dirname(file);
    const casePath = file.split("/").slice(0, 2).join("/");
    const projectPath = `${file.split("/").slice(0, 4).join("/")}/project.json`;
    const frozen = readJson(recordPath(root, file));
    const model = readJson(recordPath(root, `${modelPath}/manifest.json`));
    return { path: modelPath, case_path: casePath, project_path: projectPath,
      model_type: model.model_type, model_sha256: frozen.model_sha256 };
  });
  return {
    schema_version: 1, demo_date: "2026-12-02", captured_at: new Date().toISOString(), release_tag: "demo-2026-12-02-ready",
    source: { base_commit: "1eeb01fdfbd1a564cb5108f86439ea347372f0b5",
      note: "The ready release includes result UI, reliability and evidence corrections after the preserved baseline. Original transcripts and frozen models are retained; historical QA is separate from release validation." },
    cases, supplemental_paths: supplementalPaths, models, files,
  };
}

export function verifyDemoManifest(root: string, manifest: DemoManifest): { files: number; cases: number; runs: number; sessions: number; models: number } {
  if (manifest.schema_version !== 1 || !Array.isArray(manifest.files) || !Array.isArray(manifest.cases)
      || !Array.isArray(manifest.models) || !Array.isArray(manifest.supplemental_paths)) throw new Error("Unsupported demo manifest");
  if (!manifest.cases.length || new Set(manifest.cases.map(entry => entry.id)).size !== manifest.cases.length) throw new Error("Missing or duplicate demo cases");
  const samePaths = (actual: string[], expected: string[], label: string) => {
    if (new Set(expected).size !== expected.length || JSON.stringify([...actual].sort()) !== JSON.stringify([...expected].sort())) {
      throw new Error(`Incomplete ${label} inventory`);
    }
  };
  const inventory = listRecords(root, [...manifest.cases.map(entry => entry.path), ...manifest.supplemental_paths]);
  samePaths(inventory, manifest.files.map(file => file.path), "record");
  samePaths(inventory.filter(file => file.endsWith("/freeze.json")).map(file => path.posix.dirname(file)), manifest.models.map(model => model.path), "model");
  const records = new Map<string, DemoFile>();
  for (const item of manifest.files) {
    if (records.has(item.path) || !/^[0-9a-f]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.bytes) || item.bytes < 0) {
      throw new Error(`Invalid or duplicate file record: ${item.path}`);
    }
    const bytes = fs.readFileSync(recordPath(root, item.path));
    if (bytes.length !== item.bytes || sha256(bytes) !== item.sha256) throw new Error(`Demo record SHA256 mismatch: ${item.path}`);
    records.set(item.path, item);
  }
  const requireRecord = (relative: string) => {
    if (!records.has(relative)) throw new Error(`Referenced evidence is missing from the snapshot: ${relative}`);
    return recordPath(root, relative);
  };
  const requireCaseRecord = (prefix: string, relative: string) => requireRecord(`${prefix}/${relative}`);
  let runs = 0, sessions = 0;
  for (const entry of manifest.cases) {
    if (entry.path !== `workbench/${entry.id}`) throw new Error(`Case directory mismatch: ${entry.id}`);
    const metadata = readJson(requireCaseRecord(entry.path, "case.json"));
    if (metadata.case_id !== entry.id) throw new Error(`Case ID mismatch: ${entry.id}`);
    const state = readJson(requireCaseRecord(entry.path, "runtime/research-state.json"));
    if (state.runs.length !== entry.research_run_count || state.championRunId !== entry.champion_run_id) throw new Error(`Research summary mismatch: ${entry.id}`);
    const ids = new Set(state.runs.map((run: any) => run.id));
    if (ids.size !== state.runs.length || !ids.has(state.championRunId)) throw new Error(`Invalid research lineage: ${entry.id}`);
    for (const run of state.runs) {
      if (run.parentId && !ids.has(run.parentId)) throw new Error(`Missing parent for ${entry.id}/${run.id}`);
      if (!run.artifactPaths?.length) throw new Error(`No evidence bound to ${entry.id}/${run.id}`);
      for (const file of run.artifactPaths) requireCaseRecord(entry.path, file);
      for (const name of run.chartFilenames ?? []) requireCaseRecord(entry.path, `scratch/charts/${name}`);
    }
    const inputs = readJson(requireCaseRecord(entry.path, "manifests/input-files.json"));
    for (const item of inputs.files) {
      const relative = item.relPath ?? item.path;
      if (sha256(fs.readFileSync(requireCaseRecord(entry.path, relative))) !== item.sha256) throw new Error(`Input provenance mismatch: ${entry.id}/${relative}`);
    }
    for (const item of inputs.versions ?? []) {
      if (sha256(fs.readFileSync(requireCaseRecord(entry.path, item.versionPath))) !== item.sourceSha256) throw new Error(`Input version provenance mismatch: ${entry.id}/${item.versionPath}`);
    }
    const charts = readJson(requireCaseRecord(entry.path, "scratch/charts/index.json"));
    if (charts.length !== entry.chart_count) throw new Error(`Chart count mismatch: ${entry.id}`);
    for (const chart of charts) requireCaseRecord(entry.path, chart.rel_path ?? `scratch/charts/${chart.filename}`);
    samePaths(inventory.filter(file => file.startsWith(`${entry.path}/scratch/sessions/`) && file.endsWith(".jsonl")), entry.sessions.map(session => session.path), `session for ${entry.id}`);
    for (const session of entry.sessions) {
      const header = JSON.parse(fs.readFileSync(requireRecord(session.path), "utf8").split(/\r?\n/)[0]);
      if (header.id !== session.id || header.cwd !== session.source_cwd || header.parentSession !== session.source_parent_session) throw new Error(`Original session provenance mismatch: ${session.path}`);
    }
    const evidence = readJson(requireCaseRecord(entry.path, "workspace/research/evidence-index.json"));
    if (!Array.isArray(evidence.bindings)) throw new Error(`Missing evidence bindings: ${entry.id}`);
    samePaths(evidence.bindings.map((binding: any) => binding.run_id), state.runs.map((run: any) => run.id), `evidence binding for ${entry.id}`);
    for (const binding of evidence.bindings) {
      if (!ids.has(binding.run_id)) throw new Error(`Unknown evidence run: ${entry.id}/${binding.run_id}`);
      for (const item of binding.evidence) {
        const file = requireCaseRecord(entry.path, item.path);
        if (item.lines) {
          const lineCount = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
          if (item.lines.some((line: number) => !Number.isSafeInteger(line) || line < 1 || line > lineCount)) throw new Error(`Evidence line is missing: ${item.path}`);
        }
      }
    }
    const report = fs.readFileSync(requireCaseRecord(entry.path, "workspace/research/review-report.md"), "utf8");
    const reportChampion = report.match(/^- \*\*基准编号\*\*：`([^`]+)`/m)?.[1];
    if (reportChampion !== state.championRunId) throw new Error(`Research report champion mismatch: ${entry.id}`);
    requireCaseRecord(entry.path, "runtime/telemetry-history.json");
    runs += state.runs.length;
    sessions += entry.sessions.length;
  }
  for (const model of manifest.models) {
    if (model.case_path !== model.path.split("/").slice(0, 2).join("/")
        || model.project_path !== `${model.path.split("/").slice(0, 4).join("/")}/project.json`) throw new Error(`Model project binding mismatch: ${model.path}`);
    const frozen = readJson(requireRecord(`${model.path}/freeze.json`));
    if (frozen.model_sha256 !== model.model_sha256) throw new Error(`Frozen model ID mismatch: ${model.path}`);
    for (const [name, expected] of Object.entries(frozen.artifact_sha256)) {
      if (sha256(fs.readFileSync(requireRecord(`${model.path}/${name}`))) !== expected) throw new Error(`Frozen model artifact mismatch: ${model.path}/${name}`);
    }
    requireRecord(model.project_path);
    requireRecord(`${model.path}/development-predictions.csv`);
    requireRecord(`${model.path}/development-verification.json`);
  }
  return { files: records.size, cases: manifest.cases.length, runs, sessions, models: manifest.models.length };
}

export function verifyReleaseLayout(manifest: DemoManifest): void {
  if (JSON.stringify(manifest.cases.map(entry => entry.id).sort()) !== JSON.stringify([...DEMO_CASE_IDS].sort())
      || JSON.stringify([...manifest.supplemental_paths].sort()) !== JSON.stringify([...SUPPLEMENTAL_PATHS].sort())) {
    throw new Error("Release manifest must contain all four demo cases and the supplemental archive");
  }
  for (const entry of manifest.cases) {
    const families = manifest.models.filter(model => model.case_path === entry.path).map(model => model.model_type).sort();
    if (JSON.stringify(families) !== JSON.stringify(["woe_lr", "xgboost"])) throw new Error(`Both frozen model families are required: ${entry.id}`);
  }
}

function verifyModels(root: string) {
  const python = process.env.RISKMIND_V2_PYTHON || [".venv/Scripts/python.exe", ".venv/bin/python"]
    .map(relative => path.join(root, relative)).find(file => fs.existsSync(file)) || "python";
  const result = spawnSync(python, ["-B", "-X", "utf8", path.join(root, "scripts/verify-demo-models.py"), "--repo-root", root],
    { cwd: root, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("Frozen model and prediction verification failed");
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const manifestFile = path.join(root, "demo/manifest.json");
  try {
    const args = process.argv.slice(2);
    if (args.length && !(args.length === 1 && args[0] === "--capture")) throw new Error("Usage: npm run demo:verify | npm run demo:capture");
    if (args[0] === "--capture") {
      const manifest = captureDemoManifest(root);
      verifyReleaseLayout(manifest);
      verifyDemoManifest(root, manifest);
      fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
      fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
      console.log(`Captured ${manifest.files.length} demo records. Review the manifest and Git diff before publishing.`);
    } else {
      const manifest = readJson(manifestFile);
      verifyReleaseLayout(manifest);
      const result = verifyDemoManifest(root, manifest);
      verifyModels(root);
      console.log(`Demo records verified: ${result.cases} cases, ${result.runs} research runs, ${result.sessions} sessions, ${result.models} frozen models, ${result.files} files.`);
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
}
