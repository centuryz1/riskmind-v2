import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import type { AppConfig } from "./config.ts";
import { discoverCapabilities, resolveCapabilities } from "./capabilities.ts";
import { GENERIC_RUNTIME_PROFILE, ProjectStorageError, assertMutableProject, isLegacyProject, listProjectFiles, projectPath, readJson, readProjectMetadata, writeJson, type ProjectMetadata, type ProjectFile } from "./project-storage.ts";
import { realPath, isWithin } from "../extensions/agent-workspace/guardrails.ts";

export class CaseServiceError extends ProjectStorageError {}
export interface FileInputSpec { path: string; originalName?: string }
interface InputFile {
    role: "dataset" | "dictionary" | "raw"; name: string; path: string; relPath: string;
    sourceName: string; sha256: string; sourceSha256: string; versionPath: string; size: number; createdAt: string;
}
interface InputManifest { files: InputFile[]; versions: InputFile[] }
const TABLE_EXTENSIONS = new Set([".csv", ".tsv", ".txt", ".xlsx", ".xlsm", ".xls", ".parquet", ".json"]);
function projectInstance(root: string): string {
    const file = fs.statSync(projectPath(root, "case.json"), { bigint: true });
    return crypto.createHash("sha256").update([file.dev, file.ino, file.birthtimeNs].join(":")).digest("hex");
}
function sha(file: string): string { return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
function safeName(raw: string): string { return path.basename(raw).replace(/[^\w\u4e00-\u9fff.-]+/g, "_").replace(/^\.+/, "") || "file"; }
export function sanitizeCaseId(raw: string): string { return raw.trim().replace(/[^\w\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || `project-${Date.now()}`; }

export class CaseService {
    constructor(private readonly config: AppConfig) { fs.mkdirSync(config.workbenchRoot, { recursive: true }); }
    caseRoot(caseId: string): string {
        if (!caseId || caseId !== path.basename(caseId) || caseId === "." || caseId === ".." || caseId.startsWith("_")) throw new CaseServiceError(400, "无效的项目名称");
        const base = realPath(this.config.workbenchRoot), root = realPath(path.resolve(base, caseId));
        if (root === base || !isWithin(root, base)) throw new CaseServiceError(403, "项目目录越界");
        return root;
    }
    private existing(caseId: string): string {
        const root = this.caseRoot(caseId);
        if (!fs.existsSync(projectPath(root, "case.json"))) throw new CaseServiceError(404, `项目不存在: ${caseId}`);
        return root;
    }
    assertMutable(caseId: string): string { const root = this.existing(caseId); assertMutableProject(root); return root; }
    assertRecyclable(caseId: string, ifMatch: string | undefined): string {
        const root = this.assertMutable(caseId);
        const entry = path.join(realPath(this.config.workbenchRoot), caseId);
        if (entry !== root || !fs.lstatSync(entry, { throwIfNoEntry: false })?.isDirectory()) {
            throw new CaseServiceError(403, "请选择工作台中的原始项目目录");
        }
        if (!ifMatch) throw new CaseServiceError(428, "请在项目列表中重新确认删除。");
        if (ifMatch !== JSON.stringify(projectInstance(root))) {
            throw new CaseServiceError(412, "项目已变更，请刷新列表后重新确认删除。");
        }
        return root;
    }

    recycle(caseId: string, ifMatch: string | undefined, sessionFilename?: string): void {
        const root = this.assertRecyclable(caseId, ifMatch);
        let source = root;
        if (sessionFilename !== undefined) {
            if (sessionFilename !== path.basename(sessionFilename) || !sessionFilename.endsWith(".jsonl")) {
                throw new CaseServiceError(400, "无效的对话文件");
            }
            source = path.join(root, "scratch", "sessions", sessionFilename);
            if (projectPath(root, path.relative(root, source)) !== source || !fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
                throw new CaseServiceError(403, "请选择当前项目中的对话文件");
            }
        }
        const trash = path.join(realPath(this.config.workbenchRoot), "_trash");
        const parent = sessionFilename === undefined ? path.join(trash, "projects") : path.join(trash, "conversations", caseId);
        if (realPath(parent) !== parent) throw new CaseServiceError(403, "回收目录不可使用链接");
        fs.mkdirSync(parent, { recursive: true });
        const entry = fs.mkdtempSync(path.join(parent, "deleted-"));
        try {
            fs.renameSync(source, path.join(entry, path.basename(source)));
        } catch (error) {
            fs.rmdirSync(entry);
            throw error;
        }
    }

    projectFile(caseId: string, relative: string): string { return projectPath(this.existing(caseId), relative); }
    private manifest(root: string): InputManifest { return readJson(projectPath(root, "manifests/input-files.json")) || { files: [], versions: [] }; }
    private async prepare(source: string, original?: string) {
        const full = path.resolve(source);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new CaseServiceError(400, `文件不存在: ${original || source}`);
        const sourceName = safeName(original || path.basename(full));
        const sourceSha256 = sha(full);
        let file = full, name = sourceName, cleanup = () => {};
        if (/\.(csv|tsv)\.gz$/i.test(name)) {
            fs.mkdirSync(this.config.uploadsRoot, { recursive: true });
            file = path.join(this.config.uploadsRoot, `${crypto.randomUUID()}_${name.slice(0, -3)}`);
            try { await pipeline(fs.createReadStream(full), zlib.createGunzip(), fs.createWriteStream(file)); }
            catch (error) { fs.rmSync(file, { force: true }); throw new CaseServiceError(400, `压缩表格解压失败: ${String(error)}`); }
            name = name.slice(0, -3);
            cleanup = () => fs.rmSync(file, { force: true });
        }
        if (!TABLE_EXTENSIONS.has(path.extname(name).toLowerCase())) { cleanup(); throw new CaseServiceError(400, `不支持的表格格式: ${name}`); }
        return { file, name, sourceName, sourceSha256, cleanup };
    }
    private registerInput(root: string, role: InputFile["role"], source: string, name: string, relative: string, sourceName = name, sourceSha256 = sha(source)): InputFile {
        const destination = projectPath(root, relative);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        const checksum = sha(source);
        const versionPath = `inputs/versions/${checksum}/${safeName(name)}`;
        const versionFile = projectPath(root, versionPath);
        fs.mkdirSync(path.dirname(versionFile), { recursive: true });
        if (!fs.existsSync(versionFile)) fs.copyFileSync(source, versionFile, fs.constants.COPYFILE_EXCL);
        if (path.resolve(source) !== destination) fs.copyFileSync(source, destination);
        const entry: InputFile = { role, name, path: relative, relPath: relative, sourceName, sourceSha256, sha256: checksum, versionPath, size: fs.statSync(destination).size, createdAt: new Date().toISOString() };
        const manifest = this.manifest(root);
        manifest.files = manifest.files.filter(item => role === "raw" ? item.path !== relative : item.role !== role);
        manifest.files.push(entry); manifest.versions.push(entry);
        writeJson(projectPath(root, "manifests/input-files.json"), manifest);
        return entry;
    }
    private selectProjectSource(root: string, relative: string): string {
        const full = projectPath(root, relative);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile() || !["scratch", "workspace"].includes(path.relative(root, full).split(path.sep)[0])) throw new CaseServiceError(400, "请选择当前项目 workspace/ 或 scratch/ 中的文件");
        return full;
    }
    private removeOldActive(root: string, role: "dataset" | "dictionary", keep: string): void {
        for (const item of this.manifest(root).files.filter(item => item.role === role && item.path !== keep)) {
            const old = projectPath(root, item.path);
            if (fs.existsSync(old) && fs.statSync(old).isFile()) fs.rmSync(old);
        }
    }
    async createCase(input: { caseId?: string; goal?: string; datasetPath?: string; datasetOriginalName?: string; dictionaryPath?: string; dictionaryOriginalName?: string; rawFiles?: FileInputSpec[]; label?: string; capabilityIds?: string[] }): Promise<{ caseId: string }> {
        const enabled = resolveCapabilities(discoverCapabilities(this.config.capabilityDir), input.capabilityIds ?? []);
        const stem = sanitizeCaseId(input.caseId || `project-${Date.now()}`);
        const preparation = await Promise.allSettled([input.datasetPath ? this.prepare(input.datasetPath, input.datasetOriginalName) : null, input.dictionaryPath ? this.prepare(input.dictionaryPath, input.dictionaryOriginalName) : null]);
        const prepared = preparation.map(result => result.status === "fulfilled" ? result.value : null);
        try {
            for (const result of preparation) if (result.status === "rejected") throw result.reason;
            for (const raw of input.rawFiles ?? []) if (!fs.existsSync(raw.path) || !fs.statSync(raw.path).isFile()) throw new CaseServiceError(400, "原始文件不存在");
            let caseId = stem, suffix = 1, root = this.caseRoot(caseId);
            for (;;) {
                try { fs.mkdirSync(root); break; }
                catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
                    caseId = `${stem}-${++suffix}`;
                    root = this.caseRoot(caseId);
                }
            }
            for (const dir of ["inputs/raw", "workspace", "scratch/charts", "scratch/sessions", "runtime", "manifests", "requests"]) fs.mkdirSync(projectPath(root, dir), { recursive: true });
            const meta: ProjectMetadata = { schema_version: "2.0", case_id: caseId, runtime_profile: GENERIC_RUNTIME_PROFILE, goal: input.goal?.trim() || "通用代码与数据分析", created_at: new Date().toISOString(), capability_ids: enabled.items.map(item => item.id) };
            writeJson(projectPath(root, "case.json"), meta);
            writeJson(projectPath(root, "manifests/input-files.json"), { files: [], versions: [] });
            for (const [index, role] of (["dataset", "dictionary"] as const).entries()) {
                const file = prepared[index];
                if (file) this.registerInput(root, role, file.file, file.name, `inputs/${role}${path.extname(file.name).toLowerCase()}`, file.sourceName, file.sourceSha256);
            }
            if (input.rawFiles?.length) await this.uploadRawFiles(caseId, input.rawFiles);
            return { caseId };
        } finally { for (const file of prepared) file?.cleanup(); }
    }
    async attachDataset(caseId: string, input: { datasetPath?: string; originalName?: string; scratchPath?: string; dictionaryPath?: string; dictionaryOriginalName?: string; label?: string }) {
        const root = this.assertMutable(caseId), source = input.scratchPath ? this.selectProjectSource(root, input.scratchPath) : input.datasetPath;
        if (!source) throw new CaseServiceError(400, "请选择输入表格");
        const file = await this.prepare(source, input.originalName);
        try {
            const relative = `inputs/dataset${path.extname(file.name).toLowerCase()}`;
            this.removeOldActive(root, "dataset", relative);
            const dataset = this.registerInput(root, "dataset", file.file, file.name, relative, file.sourceName, file.sourceSha256);
            if (input.dictionaryPath) await this.attachDictionary(caseId, { dictionaryPath: input.dictionaryPath, originalName: input.dictionaryOriginalName });
            return { dataset };
        } finally { file.cleanup(); }
    }
    async attachDictionary(caseId: string, input: { dictionaryPath?: string; originalName?: string; scratchPath?: string }) {
        const root = this.assertMutable(caseId), source = input.scratchPath ? this.selectProjectSource(root, input.scratchPath) : input.dictionaryPath;
        if (!source) throw new CaseServiceError(400, "请选择数据字典");
        const file = await this.prepare(source, input.originalName);
        try {
            const relative = `inputs/dictionary${path.extname(file.name).toLowerCase()}`;
            this.removeOldActive(root, "dictionary", relative);
            return { dictionary: this.registerInput(root, "dictionary", file.file, file.name, relative, file.sourceName, file.sourceSha256) };
        } finally { file.cleanup(); }
    }
    async uploadRawFiles(caseId: string, files: FileInputSpec[]): Promise<Array<{ name: string; relPath: string; size: number }>> {
        const root = this.assertMutable(caseId);
        if (!files.length) throw new CaseServiceError(400, "请选择输入文件");
        for (const item of files) if (!fs.existsSync(item.path) || !fs.statSync(item.path).isFile()) throw new CaseServiceError(400, "输入文件不存在");
        return files.map(item => { const name = safeName(item.originalName || path.basename(item.path)); return this.registerInput(root, "raw", item.path, name, `inputs/raw/${name}`); });
    }
    deleteRawFile(caseId: string, filename: string): { deleted: string } {
        const root = this.assertMutable(caseId);
        if (!filename || filename !== path.basename(filename)) throw new CaseServiceError(400, "无效的文件名");
        const relative = `inputs/raw/${filename}`, full = projectPath(root, relative);
        if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new CaseServiceError(404, "输入文件不存在");
        fs.rmSync(full);
        const manifest = this.manifest(root); manifest.files = manifest.files.filter(item => item.path !== relative);
        writeJson(projectPath(root, "manifests/input-files.json"), manifest);
        return { deleted: filename };
    }
    getCaseDetail(caseId: string) {
        const root = this.existing(caseId), meta = readProjectMetadata(root)!, legacy = isLegacyProject(root);
        const manifest = this.manifest(root);
        const allInputs = listProjectFiles(root, ["inputs"]).filter(item => !item.path.startsWith("inputs/versions/"));
        const input = (role: "dataset" | "dictionary"): InputFile | (ProjectFile & Partial<InputFile>) | null => manifest.files.find(item => item.role === role) || allInputs.find(item => item.path.startsWith(`inputs/${role}.`)) || null;
        const dataset = input("dataset"), dictionary = input("dictionary");
        const rawFiles = allInputs.filter(item => item.path.startsWith("inputs/raw/"));
        const artifacts = listProjectFiles(root, legacy ? ["workspace", "models", "reports", "delivery", "validation", "scoring", "experiments", "work"] : ["workspace"]);
        const rawCharts = readJson(projectPath(root, "scratch/charts/index.json"));
        const charts = (Array.isArray(rawCharts) ? rawCharts : []).map((chart: any) => ({ ...chart, url: `/api/v2/cases/${encodeURIComponent(caseId)}/charts/${encodeURIComponent(chart.filename)}` }));
        const cellPath = projectPath(root, "scratch/notebook_cells.jsonl");
        const cells: any[] = [];
        if (fs.existsSync(cellPath)) for (const line of fs.readFileSync(cellPath, "utf8").split(/\r?\n/)) { try { if (line.trim()) cells.push(JSON.parse(line)); } catch { /* Preserve readable history around a corrupt line. */ } }
        const capabilities = legacy ? [] : resolveCapabilities(discoverCapabilities(this.config.capabilityDir), meta.capability_ids).items.map(({ id, name, description }) => ({ id, name, description }));
        const snapshot = { exists: true, caseId, instanceId: legacy ? null : projectInstance(root), goal: meta.goal || "", createdAt: meta.created_at || "", runtimeProfile: meta.runtime_profile || "legacy", readOnly: legacy, hasDataset: Boolean(dataset), datasetName: dataset?.name || null, hasDictionary: Boolean(dictionary), dictionaryName: dictionary?.name || null, rawFileCount: rawFiles.length, rawFiles: rawFiles.map(item => item.name), chartCount: charts.length, cellCount: cells.length, artifactCount: artifacts.length };
        const report = artifacts.find(item => item.path.startsWith("reports/") && item.path.endsWith(".md"));
        const bundle = artifacts.find(item => item.path.startsWith("delivery/") && item.path.endsWith(".zip"));
        return { snapshot, dataFiles: { dataset, dictionary, rawFiles, scratchTables: listProjectFiles(root, ["scratch", "workspace"]).filter(item => TABLE_EXTENSIONS.has(path.extname(item.path))) }, charts, cells, artifacts, capabilities,
            delivery: { hasBundle: Boolean(bundle), bundleFilename: bundle?.name || null, bundleUrl: bundle?.url || null, reportMarkdown: report ? fs.readFileSync(projectPath(root, report.path), "utf8") : null } };
    }
    listCases() {
        return fs.readdirSync(this.config.workbenchRoot, { withFileTypes: true }).filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !entry.name.startsWith("_") && fs.existsSync(path.join(this.config.workbenchRoot, entry.name, "case.json")))
            .map(entry => this.getCaseDetail(entry.name).snapshot).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    }
    exportNotebook(caseId: string): { path: string; buffer: Buffer } {
        const root = this.existing(caseId);
        const result = spawnSync(this.config.pythonExe, ["-B", "-X", "utf8", this.config.notebookScriptPath, "--case-root", root, "--stdout"], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
        if (result.status !== 0) throw new CaseServiceError(500, `Notebook 导出失败: ${result.stderr}`);
        return { path: `${caseId}_project.ipynb`, buffer: Buffer.from(result.stdout, "utf8") };
    }
}
