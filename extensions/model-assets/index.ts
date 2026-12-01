import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../../server/config.ts";
import type { CaseService } from "../../server/case-service.ts";
import { ProjectStorageError } from "../../server/project-storage.ts";
import { AssetsService } from "../riskmind-modeling/assets-service.ts";
import { discoverPresets } from "../riskmind-modeling/config.ts";
import { ModelAssetProjects } from "./project-reader.ts";

export interface ModelAssetsReader {
  read(url: URL): Promise<unknown>;
  dispose(): void;
}

export function hasModelAssetsConfig(repoRoot: string): boolean {
  const configFile = path.join(repoRoot, "config/model-assets.local.json");
  if (!fs.existsSync(configFile)) return false;
  try {
    const local = JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, "")) as { sourceRoot?: string; pythonExe?: string };
    return Boolean(typeof local?.sourceRoot === "string" && local.sourceRoot.trim() && typeof local?.pythonExe === "string" && local.pythonExe.trim());
  } catch {
    return false;
  }
}

export function createModelAssets(config: AppConfig, projects: CaseService): ModelAssetsReader {
  const configFile = path.join(config.repoRoot, "config/model-assets.local.json");
  let sourceError = "";
  if (!fs.existsSync(configFile)) sourceError = "尚未配置模型资产来源";
  let local: { sourceRoot?: string; pythonExe?: string };
  try {
    const value = sourceError ? {} : JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid model assets configuration");
    local = value;
  }
  catch { local = {}; sourceError = "模型资产来源配置无法读取"; }
  if (!sourceError && (typeof local.sourceRoot !== "string" || !local.sourceRoot.trim() || typeof local.pythonExe !== "string" || !local.pythonExe.trim())) sourceError = "模型资产来源缺少目录或 Python 配置";
  const sourceRoot = typeof local.sourceRoot === "string" && local.sourceRoot.trim() ? path.resolve(config.repoRoot, local.sourceRoot) : undefined;
  if (!sourceError && (!sourceRoot || !fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory())) sourceError = "模型资产来源目录不存在";
  const reader = new ModelAssetProjects(projects);
  const service = new AssetsService({ v1Root: sourceError ? undefined : sourceRoot, pythonExe: typeof local.pythonExe === "string" && local.pythonExe.trim() ? local.pythonExe : config.pythonExe,
    assetsBridgeScriptPath: fileURLToPath(new URL("../../python_worker/assets_bridge.py", import.meta.url)),
    presets: discoverPresets() }, reader);
  return {
    async read(url) {
      const route = url.pathname.slice("/api/v2/model-assets/".length);
      const q = url.searchParams;
      const str = (key: string) => q.get(key) || "";
      const params = Object.fromEntries(q.entries());
      switch (route) {
        case "summary": return service.getSummary();
        case "projects": return service.getProjects();
        case "projects/detail": return str("caseId") ? { detail: reader.getCaseDetail(str("caseId")) }
          : service.getHistoricalProjectDetail(str("store"), str("projectId"), str("snapshotId"));
        case "indicators": return service.listIndicators({ ...params, limit: Number(str("limit")) || undefined, offset: Number(str("offset")) || undefined });
        case "indicators/detail": return service.getIndicatorDetail(str("field"));
        case "algorithms": return service.getAlgorithms();
        case "samples": return service.getSamples();
        case "results": return service.getResults();
        case "results/v1-detail": return service.getV1ResultDetail(str("store"), str("runId"), str("revision"));
        case "results/v1-report": return service.getV1ResultReport(str("store"), str("runId"), str("revision"));
        case "kb/taxonomy": return service.getKbTaxonomy();
        case "kb/packages": return service.listKbPackages({ ...params, limit: Number(str("limit")) || undefined, offset: Number(str("offset")) || undefined });
        case "kb/package": return service.getKbPackageDetail(str("id"));
        case "kb/record": return service.getKbRecordDetail(str("id"));
        case "kb/docs": return service.listKbDocs(params);
        case "kb/doc": return service.getKbDocDetail(str("path"));
        case "kb/experience-cards": return service.listExperienceCards(params);
        default: throw new ProjectStorageError(404, "模型资产读取接口不存在");
      }
    },
    dispose: () => service.dispose(),
  };
}
