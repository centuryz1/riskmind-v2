import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { projectPath, readJson, type ProjectFile } from "../../server/project-storage.ts";

const array = (value: any): any[] => Array.isArray(value) ? value : [];
const finite = (value: any) => typeof value === "number" && Number.isFinite(value);
const canonical = (value: any): string => JSON.stringify(value && typeof value === "object"
  ? Array.isArray(value) ? value.map((item) => JSON.parse(canonical(item)))
    : Object.fromEntries(Object.keys(value).filter((key) => value[key] !== undefined).sort().map((key) => [key, JSON.parse(canonical(value[key]))])) : value ?? null);
const digest = (value: string | Buffer) => crypto.createHash("sha256").update(value).digest("hex");

/** Resolve saved references inside this project, including references from a relocated workbench. */
function savedPath(root: string, reference: any): string | null {
  if (typeof reference !== "string" || !reference) return null;
  let relative = reference.replace(/\\/g, "/");
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative)) {
    const local = root.replace(/\\/g, "/").replace(/\/$/, "");
    if (relative.toLowerCase().startsWith(`${local.toLowerCase()}/`)) relative = relative.slice(local.length + 1);
    else {
      const marker = `/workbench/${path.basename(root)}/`;
      const start = relative.lastIndexOf(marker);
      if (start < 0) return null;
      relative = relative.slice(start + marker.length);
    }
  }
  try { return projectPath(root, relative); } catch { return null; }
}

function fileHash(root: string, reference: any): string | null {
  const file = savedPath(root, reference);
  try { return file && fs.statSync(file).isFile() ? digest(fs.readFileSync(file)) : null; } catch { return null; }
}

function readSaved(root: string, reference: any): any {
  const file = savedPath(root, reference);
  return file ? readJson(file) : null;
}

export function metricSummary(metrics: any): any {
  if (!metrics || typeof metrics !== "object") return null;
  const values = Object.fromEntries(["auc", "ks", "pr_auc", "brier", "rows", "sample_count", "bad_rate", "event_rate"]
    .filter((key) => finite(metrics[key])).map((key) => [key, metrics[key]]));
  return Object.keys(values).length ? { ...values, sample_count: values.sample_count ?? values.rows,
    event_rate: values.event_rate ?? values.bad_rate } : null;
}

// Prediction exports can contain quoted identifiers. Only aggregate diagnostics leave the reader.
function csvRecords(text: string): string[][] {
  const rows: string[][] = [], row: string[] = [];
  let cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n")) {
      row.push(cell.replace(/\r$/, "")); cell = "";
      if (char === "\n") { rows.push([...row]); row.length = 0; }
    } else cell += char;
  }
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  if (quoted) throw new Error("预测文件的 CSV 格式不完整");
  return rows;
}

function predictionDiagnostics(root: string, reference: any, expected: any): any {
  const file = savedPath(root, reference);
  if (!file || fs.statSync(file).size > 20_000_000) return {};
  const [headers, ...records] = csvRecords(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  const label = headers?.indexOf("actual_label"), probability = headers?.indexOf("bad_probability");
  if (label == null || label < 0 || probability == null || probability < 0) return {};
  const pairs = records.filter((row) => row.some(Boolean)).map((row) => {
    if (!row[label]?.trim() || !row[probability]?.trim()) throw new Error("预测文件存在缺失标签或概率");
    return { y: Number(row[label]), p: Number(row[probability]) };
  });
  if (!pairs.length || pairs.some((row) => ![0, 1].includes(row.y) || !finite(row.p) || row.p < 0 || row.p > 1))
    throw new Error("预测文件的标签或概率无效");
  const bad = pairs.reduce((sum, row) => sum + row.y, 0), good = pairs.length - bad;
  if (!bad || !good) return {};
  if (finite(expected?.rows ?? expected?.sample_count) && pairs.length !== (expected.rows ?? expected.sample_count))
    throw new Error("预测样本数与回执不一致");
  pairs.sort((a, b) => b.p - a.p);
  const points = [{ fpr: 0, tpr: 0, pop_rate: 0, cum_bad_rate: 0, cum_good_rate: 0 }];
  let tp = 0, fp = 0, auc = 0, ks = 0, peak = 0;
  for (let i = 0; i < pairs.length;) {
    const score = pairs[i].p;
    do { tp += pairs[i].y; fp += 1 - pairs[i].y; i++; } while (i < pairs.length && pairs[i].p === score);
    const point = { fpr: fp / good, tpr: tp / bad, pop_rate: i / pairs.length, cum_bad_rate: tp / bad, cum_good_rate: fp / good };
    const previous = points.at(-1)!;
    auc += (point.fpr - previous.fpr) * (point.tpr + previous.tpr) / 2;
    if (Math.abs(point.tpr - point.fpr) > ks) { ks = Math.abs(point.tpr - point.fpr); peak = points.length; }
    points.push(point);
  }
  if ((finite(expected?.auc) && Math.abs(expected.auc - auc) > 1e-8) || (finite(expected?.ks) && Math.abs(expected.ks - ks) > 1e-8))
    throw new Error("预测指标与回执不一致");
  const plotted = points.filter((_, index) => index === 0 || index === points.length - 1 || index === peak || index % Math.max(1, Math.ceil(points.length / 100)) === 0);
  const deciles = [];
  const binCount = Math.min(10, pairs.length);
  for (let i = 0; i < binCount; i++) {
    const part = pairs.slice(Math.floor(i * pairs.length / binCount), Math.floor((i + 1) * pairs.length / binCount));
    if (!part.length) continue;
    const events = part.reduce((sum, row) => sum + row.y, 0);
    deciles.push({ decile: i + 1, sample_count: part.length, bad_count: events, bad_rate: events / part.length,
      mean_pd: part.reduce((sum, row) => sum + row.p, 0) / part.length, lift: events / part.length / (bad / pairs.length) });
  }
  return { roc_curve: plotted, ks_curve: { points: plotted, max_ks: ks, max_ks_pop_rate: points[peak].pop_rate },
    deciles, calibration: deciles.map((row) => ({ mean_pd: row.mean_pd, event_rate: row.bad_rate })),
    brier: pairs.reduce((sum, row) => sum + (row.p - row.y) ** 2, 0) / pairs.length };
}

export function currentModelSummary(model: any): any {
  return { ...model, train: metricSummary(model.train), development: metricSummary(model.development),
    evaluations: model.evaluations.map((evaluation: any) => ({ ...evaluation, metrics: metricSummary(evaluation.metrics),
      stability: evaluation.stability?.pd_psi ? { pd_psi: { psi: evaluation.stability.pd_psi.psi } } : {} })),
    feature_details: undefined, artifacts: undefined, reportMarkdown: undefined };
}

export function readCurrentModelAssets(root: string, artifacts: ProjectFile[]) {
  const models: any[] = [], warnings: string[] = [];
  for (const [family, algorithm] of [["scorecard", "WOE_LR"], ["xgboost", "XGBOOST"]]) {
    const project = readSaved(root, `workspace/${family}/project.json`);
    if (!project?.versions || typeof project.versions !== "object" || Array.isArray(project.versions)) continue;
    for (const [revision, raw] of Object.entries(project.versions)) {
      const version: any = raw;
      if (!version || typeof version !== "object") continue;
      const candidates = [version.baseline, ...array(version.comparisons)];
      for (const [index, entry] of candidates.entries()) {
        if (!entry || typeof entry.path !== "string") continue;
        const full = savedPath(root, entry.path);
        if (!full) { warnings.push(`${family} ${revision.slice(0, 8)}：模型路径无效`); continue; }
        const relative = path.relative(projectPath(root, "."), full).replace(/\\/g, "/");
        const read = (name: string) => readSaved(root, `${relative}/${name}`);
        const manifest = read("manifest.json"), freeze = read("freeze.json"), experiment = read("experiment.json");
        const evidenceWarnings: string[] = [];
        let frozen = false;
        const modelSha = entry.model_sha256 || freeze?.model_sha256 || null;
        if (manifest && freeze && modelSha) {
          const hashes = Object.fromEntries(["manifest.json", "preprocess.json", "model.json"].map((name) => [name, fileHash(root, `${relative}/${name}`)]));
          frozen = Object.values(hashes).every(Boolean) && canonical(hashes) === canonical(freeze.artifact_sha256)
            && digest(canonical(hashes)) === modelSha && freeze.model_sha256 === modelSha
            && experiment?.model_sha256 === modelSha && canonical(manifest.features) === canonical(entry.features)
            && canonical(manifest.params) === canonical(entry.params);
        }
        if (!frozen) evidenceWarnings.push(entry.error || "冻结模型文件缺失或校验不一致");
        const terms = version.terms || {};
        const scopeFingerprint = terms.target && terms.label_definition && terms.sample_unit && terms.prediction_time
          ? digest(canonical(Object.fromEntries(["target", "label_definition", "sample_unit", "prediction_time", "performance_window"]
            .map((key) => [key, terms[key] ?? null])))) : null;
        const features = array(manifest?.features || entry.features);
        const details = read(family === "scorecard" ? "scorecard_details.json" : "xgboost_details.json");
        const featureDetails = family === "scorecard" ? array(details?.features).map((feature) => ({ ...feature,
          feature_id: feature.feature, coefficient: feature.coef, bins: array(feature.bins).map((bin) => ({ ...bin,
            bin_id: bin.bin, label: bin.bin, sample_count: bin.total })) }))
          : array(details?.feature_importance).map((feature) => ({ ...feature, feature_id: feature.feature, importance: feature.gain }));
        const development = frozen ? metricSummary(manifest.validation_metrics) : null;
        const train = frozen ? metricSummary(manifest.training_metrics) : null;
        const receipt = read("development-verification.json");
        const sameReceipt = index !== 0 || !version.verification || canonical(receipt) === canonical(version.verification);
        const verified = Boolean(frozen && receipt?.model_sha256 === modelSha && sameReceipt
          && receipt.validation_sha256 === version.splits?.validation?.sha256
          && fileHash(root, receipt.predictions) === receipt.predictions_sha256
          && fileHash(root, version.splits?.validation?.path) === receipt.validation_sha256);
        const evaluations: any[] = [];
        const enrich = (metrics: any, reference: any, allowed: boolean) => {
          if (!allowed) return metrics;
          try { return { ...metrics, ...predictionDiagnostics(root, reference, metrics) }; }
          catch (error) { evidenceWarnings.push(error instanceof Error ? error.message : "预测诊断无法读取"); return metrics; }
        };
        if (development) evaluations.push({ id: "development", label: "开发验证", verified,
          metrics: enrich(development, receipt?.predictions, verified), sampleFingerprint: manifest.inputs?.validation?.sha256 || null,
          samplePath: version.splits?.validation?.path || null, window: manifest.inputs?.validation?.time || null,
          predictionsPath: verified ? receipt.predictions : null, stability: {} });
        const savedOot = read("oot-report.json");
        const stateOot = index === 0 ? version.oot_evaluation : null;
        const oot = savedOot || stateOot;
        if (frozen && oot?.model_sha256 === modelSha && (!stateOot || stateOot.model_sha256 === modelSha)
          && oot.target === manifest.target && metricSummary(oot.metrics)) {
          const ootReceipt = readSaved(root, oot.receipt_path);
          const ootVerified = Boolean(ootReceipt?.model_sha256 === modelSha && ootReceipt.input_sha256 === oot.input_sha256
            && canonical(ootReceipt.metrics) === canonical(oot.metrics) && ootReceipt.prediction_sha256 === oot.prediction_sha256
            && fileHash(root, oot.prediction_path) === oot.prediction_sha256
            && fileHash(root, oot.oot_path) === oot.input_sha256);
          if (!ootVerified) evidenceWarnings.push("OOT 回执或样本尚未核验一致");
          const psi = oot.psi;
          evaluations.push({ id: "oot", label: "独立 OOT", verified: ootVerified,
            metrics: enrich(metricSummary(oot.metrics), oot.prediction_path, ootVerified), sampleFingerprint: oot.input_sha256 || null,
            samplePath: oot.oot_path || null, window: oot.window || null,
            predictionsPath: ootVerified ? path.relative(projectPath(root, "."), savedPath(root, oot.prediction_path)!).replace(/\\/g, "/") : null,
            stability: psi ? { pd_psi: { ...psi, bins: array(psi.bins).map((bin, i) => ({ ...bin, bin_id: bin.bin_id || `B${i + 1}` })) } } : {} });
        } else if (oot) evidenceWarnings.push("OOT 记录与所选模型不一致");
        const reportPath = `workspace/${family}/report_${revision.slice(0, 8)}.md`;
        const report = artifacts.find((file) => file.path === reportPath);
        const modelArtifacts = artifacts.filter((file) => file.path.startsWith(`${relative}/`) || file.path === reportPath
          || (index === 0 && file.path.startsWith(`workspace/${family}/`) && file.name.endsWith(`_${revision.slice(0, 8)}.csv`)));
        models.push({ model_id: `${family}:${revision}:${path.basename(full)}`, experiment_id: `${family}:${revision}:${path.basename(full)}`,
          algorithm, kind: "FORMAL", family, revision, baseline: index === 0, activeScope: revision === project.active,
          title: index === 0 ? "基线" : entry.question || `对照方案 ${index}`, question: entry.question || null,
          model_sha256: modelSha, modelPath: relative, frozen, verified, evidenceWarnings,
          selected_features: features, feature_count: features.length, feature_details: featureDetails, params: manifest?.params || entry.params || {},
          terms, scopeFingerprint, train, development, oof: {}, evaluations, created_at: manifest?.frozen_at || "",
          reportPath: report?.path || null, reportMarkdown: report ? fs.readFileSync(projectPath(root, report.path), "utf8") : null,
          artifacts: modelArtifacts });
      }
    }
  }
  const research = readSaved(root, "runtime/research-state.json");
  return { models, warnings, research: research && Array.isArray(research.runs) ? {
    championRunId: research.championRunId, evalProtocol: research.evalProtocol,
    runs: research.runs, beliefs: array(research.beliefs), updatedAt: research.updatedAt,
  } : null };
}
