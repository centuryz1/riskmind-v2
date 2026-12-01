import * as fs from "node:fs";
import * as path from "node:path";
import type { CaseService } from "../../server/case-service.ts";
import { projectPath, readJson } from "../../server/project-storage.ts";
import type { ModelAssetProjectReader } from "../riskmind-modeling/assets-service.ts";
import { currentModelSummary, readCurrentModelAssets, readProjectDictionary } from "./current-results.ts";

/** Read existing aggregate model records without constructing the old runtime. */
export class ModelAssetProjects implements ModelAssetProjectReader {
  constructor(private readonly projects: CaseService) {}

  caseRoot(caseId: string): string { return this.projects.caseRoot(caseId); }

  listCases() {
    return this.projects.listCases().map((project) => this.getCaseDetail(project.caseId).snapshot);
  }

  getCaseDetail(caseId: string) {
    const current = this.projects.getCaseDetail(caseId);
    const root = this.caseRoot(caseId);
    const read = (relative: string): any => readJson(projectPath(root, relative));
    const metadata = read("case.json");
    const datasetVersion = read("manifests/dataset-version.json");
    const audit = read("work/data-audit/report.json");
    const plan = read("manifests/plan.json");
    const split = read("manifests/split-manifest.json");
    const validation = read("validation/report.json");
    const selectedModelId = metadata?.selected_model_id ?? validation?.model?.model_id ?? null;
    const currentModels = readCurrentModelAssets(root, current.artifacts);
    const experiments: any[] = [];
    const experimentsRoot = projectPath(root, "experiments");
    if (fs.existsSync(experimentsRoot)) {
      for (const entry of fs.readdirSync(experimentsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        const metrics = read(`experiments/${entry.name}/metrics.json`);
        const config = read(`experiments/${entry.name}/config.json`);
        if (!metrics) continue;
        const modelId = metrics.model_id ?? entry.name;
        const features = Array.isArray(config?.features) ? config.features : [];
        experiments.push({
          experiment_id: metrics.experiment_id ?? entry.name, model_id: modelId,
          name: metrics.experiment_id ?? entry.name, kind: "FORMAL",
          algorithm: config?.model_spec?.algorithm ?? metrics.algorithm ?? "—",
          oof: metrics.oof_metrics ?? {}, development: metrics.development_metrics ?? {},
          feature_count: config?.features ? features.length : null, selected_features: features,
          frozen: fs.existsSync(projectPath(root, `models/${modelId}/bundle/manifest.json`)),
          selected: selectedModelId === modelId, created_at: config?.training?.created_at ?? "",
          diagnostics: read(`experiments/${entry.name}/diagnostics.json`) ?? metrics.diagnostics,
        });
      }
    }
    const exploratory = read("scratch/exploratory_experiments.json");
    if (Array.isArray(exploratory)) experiments.push(...exploratory.map((item) => ({ ...item, kind: "EXPLORATORY", frozen: false, selected: false })));
    experiments.push(...currentModels.models.map(currentModelSummary));
    const snapshot = { ...current.snapshot, phase: metadata?.phase ?? "",
      selectedModelId, validated: Boolean(validation), splitLocked: Boolean(split),
      formalExpCount: experiments.filter((item) => item.kind === "FORMAL").length,
      exploratoryExpCount: experiments.filter((item) => item.kind === "EXPLORATORY").length };
    const features = read("work/features/analysis.json");
    const featureItems = Array.isArray(features?.features) ? features.features : Array.isArray(features?.items) ? features.items : [];
    const dictionary = readProjectDictionary(root);
    const mergedFeatures = new Map<string, any>();
    for (const [field, meta] of dictionary.entries()) mergedFeatures.set(field, meta);
    for (const feature of featureItems) {
      const id = feature.feature_id || feature.name || feature.feature || feature.column;
      if (!id) continue;
      mergedFeatures.set(id, { ...(mergedFeatures.get(id) || {}), ...feature, feature_id: id });
    }
    return {
      ...current, snapshot, datasetVersion, validation, experiments,
      dataFiles: { ...current.dataFiles, dataset: datasetVersion ? {
        ...current.dataFiles.dataset, name: datasetVersion.source_file_name || current.dataFiles.dataset?.name || path.basename(datasetVersion.path || "dataset"),
        path: datasetVersion.path, size: datasetVersion.size, sha256: datasetVersion.sha256,
      } : current.dataFiles.dataset },
      auditSummary: audit ? { rows: audit.rows, columnCount: audit.column_count ?? audit.columns?.length } : null,
      planSummary: plan ? { algorithm: plan.model_spec?.algorithm, features: plan.features ?? [], featureCount: plan.features?.length ?? 0 } : null,
      splitSummary: split ? { rows: split.rows, badRate: split.label?.positive_rate } : null,
      features: [...mergedFeatures.values()],
      featureLabels: currentModels.featureLabels,
      currentModels: currentModels.models, research: currentModels.research, resultWarnings: currentModels.warnings,
      records: [], frozen_models: currentModels.models.filter((model) => model.frozen).map((model) => ({
        algorithm: model.algorithm, model_sha: model.model_sha256,
        experiment: { experiment_id: model.model_id, algorithm: model.algorithm, selected_features: model.selected_features,
          params: model.params }, features: model.feature_details,
      })), scoringFiles: current.artifacts.filter((file) => file.path.startsWith("scoring/") && file.name.endsWith(".csv")),
    };
  }
}
