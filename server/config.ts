import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { loadVKnowConfig, type VKnowConfig } from "../extensions/vknow/index.ts";

process.env.PI_OFFLINE ||= "1";
process.env.PI_SKIP_VERSION_CHECK ||= "1";
process.env.PI_TELEMETRY ||= "0";
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Input presets can be supplied explicitly by a host; none are auto-discovered.
export interface SampleDatasetPreset {
    id: string; name: string; description: string; datasetPath: string;
    dictionaryPath?: string; scoringSamplePath?: string; defaultGoal: string;
    segment?: string; purpose?: string; rowsHint?: number; colsHint?: number; source?: string; tags?: string[];
}
export interface AppConfig {
    host: string; port: number; repoRoot: string; workbenchRoot: string; uploadsRoot: string;
    agentDir: string; pythonExe: string; workerScriptPath: string; notebookScriptPath: string;
    capabilityDir: string; additionalSkillPaths: string[]; webDir: string; presets: SampleDatasetPreset[];
    vknow?: VKnowConfig;
}
function pythonExecutable(): string {
    const explicit = process.env.RISKMIND_V2_PYTHON;
    if (explicit) {
        const resolved = path.resolve(explicit);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error(`RISKMIND_V2_PYTHON 指向不存在的可执行文件: ${explicit}`);
        return resolved;
    }
    for (const candidate of [path.join(REPO_ROOT, ".venv/Scripts/python.exe"), path.join(REPO_ROOT, ".venv/bin/python")]) if (fs.existsSync(candidate)) return candidate;
    return "python";
}
export function loadAppConfig(): AppConfig {
    const pythonExe = pythonExecutable();
    const workbenchRoot = path.resolve(process.env.RISKMIND_V2_WORKBENCH || path.join(REPO_ROOT, "workbench"));
    const uploadsRoot = path.join(workbenchRoot, "_uploads");
    fs.mkdirSync(uploadsRoot, { recursive: true });
    const additionalSkillPaths = (process.env.RISKMIND_V2_SKILLS || "").split(path.delimiter).filter(Boolean).map(p => path.resolve(p));
    for (const item of additionalSkillPaths) if (!fs.existsSync(item)) throw new Error(`RISKMIND_V2_SKILLS 路径不存在: ${item}`);
    return { host: process.env.RISKMIND_V2_HOST || "127.0.0.1", port: Number(process.env.RISKMIND_V2_PORT || 8820), repoRoot: REPO_ROOT, workbenchRoot, uploadsRoot,
        agentDir: process.env.PI_CODING_AGENT_DIR || getAgentDir(), pythonExe,
        workerScriptPath: path.join(REPO_ROOT, "python_worker/project_kernel.py"), notebookScriptPath: path.join(REPO_ROOT, "python_worker/project_notebook_export.py"),
        capabilityDir: path.resolve(process.env.RISKMIND_V2_CAPABILITIES || path.join(REPO_ROOT, "capabilities")), additionalSkillPaths,
        webDir: path.join(REPO_ROOT, "server/web"), presets: [], vknow: loadVKnowConfig(REPO_ROOT) };
}
