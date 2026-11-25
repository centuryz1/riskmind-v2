import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";
import { isSplitLocked } from "./guardrails.ts";
import { type PendingConfirmation, readCaseSnapshot } from "./index.ts";
import { type CliEnvelope, type RiskMindCliConfig, runRiskMindCli } from "./riskmind-cli-runner.ts";
import type { AppConfig } from "./config.ts";

const ENGINE_TABLE_EXTS = new Set([".csv", ".tsv", ".txt", ".xlsx", ".xlsm", ".xls", ".parquet", ".json"]);
const SCRATCH_TABLE_EXTS = new Set([".csv", ".tsv", ".xlsx", ".xlsm", ".xls", ".parquet"]);
const CASE_SUBDIRS = [
	"inputs",
	"inputs/raw",
	"manifests",
	"decisions",
	"work",
	"experiments",
	"models",
	"validation",
	"delivery",
	"scoring",
	"reports",
	"logs",
	"requests",
	"scratch/charts",
	"scratch/sessions",
];

export class CaseServiceError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.name = "CaseServiceError";
		this.status = status;
	}
}

export interface FileInputSpec {
	path: string;
	originalName?: string;
}

function nowIso(): string {
	return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

function readJson(filePath: string): any | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		return JSON.parse(fs.readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
}

function writeJson(filePath: string, payload: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf-8");
}

async function sha256File(filePath: string): Promise<string> {
	return new Promise<string>((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		const stream = fs.createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

function sanitizeFileName(raw: string, fallback = "data.csv"): string {
	const base = path.basename(raw || fallback).replace(/[^\w\u4e00-\u9fff.-]+/g, "_");
	const trimmed = base.replace(/^\.+/, "");
	return trimmed || fallback;
}

export function sanitizeCaseId(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/[^\w\u4e00-\u9fff-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return cleaned || `case-${Date.now()}`;
}

export class CaseService {
	private readonly config: AppConfig;
	private readonly cliConfig: RiskMindCliConfig;

	constructor(config: AppConfig) {
		this.config = config;
		this.cliConfig = {
			pythonExe: config.pythonExe,
			riskmindSrcDir: config.riskmindSrcDir,
			workbenchRoot: config.workbenchRoot,
			modelingConfigPath: config.modelingConfigPath,
		};
	}

	caseRoot(caseId: string): string {
		const root = path.resolve(this.config.workbenchRoot, caseId);
		const rel = path.relative(path.resolve(this.config.workbenchRoot), root);
		if (rel.startsWith("..") || path.isAbsolute(rel) || !rel) {
			throw new CaseServiceError(400, `无效的项目名称: ${caseId}`);
		}
		return root;
	}

	private assertCaseExists(caseId: string): string {
		const root = this.caseRoot(caseId);
		if (!fs.existsSync(path.join(root, "case.json"))) {
			throw new CaseServiceError(404, `项目不存在: ${caseId}`);
		}
		return root;
	}

	private resolveScratchFile(caseRoot: string, scratchPath: string): string {
		const scratchRoot = path.resolve(caseRoot, "scratch");
		const candidate = path.isAbsolute(scratchPath)
			? path.resolve(scratchPath)
			: path.resolve(caseRoot, scratchPath);
		const rel = path.relative(scratchRoot, candidate);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new CaseServiceError(400, `仅允许从 scratch/ 目录中选择文件: ${scratchPath}`);
		}
		if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
			throw new CaseServiceError(404, `探索区文件不存在: ${scratchPath}`);
		}
		return candidate;
	}

	private async prepareTabularFileForEngine(
		sourcePath: string,
		originalName?: string,
	): Promise<{ path: string; suffix: string; sourceFileName: string; cleanup?: () => void }> {
		const resolved = path.resolve(sourcePath);
		if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
			throw new CaseServiceError(400, `文件不存在: ${originalName || sourcePath}`);
		}
		const displayName = path.basename(originalName || resolved);
		const lowDisplay = displayName.toLowerCase();
		const lowResolved = resolved.toLowerCase();

		if (lowDisplay.endsWith(".gz") || lowResolved.endsWith(".gz")) {
			const targetExt = lowDisplay.endsWith(".tsv.gz") || lowResolved.endsWith(".tsv.gz") ? ".tsv" : ".csv";
			fs.mkdirSync(this.config.uploadsRoot, { recursive: true });
			const stem = sanitizeFileName(displayName.replace(/\.gz$/i, "").replace(/\.(csv|tsv)$/i, ""), "dataset");
			const tmpPath = path.join(
				this.config.uploadsRoot,
				`_gunzip_${Date.now()}_${crypto.randomBytes(4).toString("hex")}_${stem}${targetExt}`,
			);
			try {
				await pipeline(fs.createReadStream(resolved), zlib.createGunzip(), fs.createWriteStream(tmpPath));
			} catch (err) {
				try {
					fs.rmSync(tmpPath, { force: true });
				} catch {
					// ignore
				}
				const msg = err instanceof Error ? err.message : String(err);
				throw new CaseServiceError(400, `解压 .gz 文件失败 (${displayName}): ${msg}`);
			}
			const cleanDisplay = displayName.toLowerCase().endsWith(".gz")
				? displayName.slice(0, -3).match(/\.(csv|tsv)$/i)
					? displayName.slice(0, -3)
					: `${displayName.slice(0, -3)}${targetExt}`
				: `${displayName}${targetExt}`;
			return {
				path: tmpPath,
				suffix: targetExt,
				sourceFileName: cleanDisplay,
				cleanup: () => {
					try {
						fs.rmSync(tmpPath, { force: true });
					} catch {
						// ignore
					}
				},
			};
		}

		const ext = path.extname(displayName).toLowerCase() || path.extname(resolved).toLowerCase();
		if (!ENGINE_TABLE_EXTS.has(ext)) {
			throw new CaseServiceError(
				400,
				`不支持的表格格式: ${ext || "(无后缀)"}。支持 CSV / CSV.GZ / Excel / Parquet / TSV / JSON。`,
			);
		}
		return {
			path: resolved,
			suffix: ext,
			sourceFileName: displayName,
		};
	}

	private async registerArtifact(
		caseRoot: string,
		role: string,
		filePath: string,
		command: string,
		replacePrefix?: string,
		extra?: Record<string, unknown>,
	): Promise<void> {
		const manifestPath = path.join(caseRoot, "manifests", "artifact-manifest.json");
		const meta = readJson(path.join(caseRoot, "case.json"));
		const manifest = readJson(manifestPath) || {
			schema_version: "1.0",
			case_id: meta?.case_id ?? path.basename(caseRoot),
			artifacts: [],
		};
		const relPosix = path.relative(caseRoot, filePath).replace(/\\/g, "/");
		const entry = {
			role,
			path: relPosix,
			sha256: await sha256File(filePath),
			size: fs.statSync(filePath).size,
			command,
			created_at: nowIso(),
			...(extra || {}),
		};
		const list: any[] = Array.isArray(manifest.artifacts) ? manifest.artifacts : [];
		manifest.artifacts = list.filter((item) => {
			if (item.path === relPosix) return false;
			if (replacePrefix && typeof item.path === "string" && item.path.startsWith(replacePrefix)) return false;
			return true;
		});
		manifest.artifacts.push(entry);
		manifest.artifacts.sort((a: any, b: any) => String(a.path).localeCompare(String(b.path)));
		writeJson(manifestPath, manifest);
	}

	private appendCaseLog(caseRoot: string, event: string, data: Record<string, unknown>): void {
		const logsDir = path.join(caseRoot, "logs");
		fs.mkdirSync(logsDir, { recursive: true });
		const line = JSON.stringify({ at: nowIso(), event, data });
		fs.appendFileSync(path.join(logsDir, "events.jsonl"), `${line}\n`, "utf-8");
	}

	private findInputFile(caseRoot: string, prefix: "dataset" | "dictionary"): string | null {
		const inputsDir = path.join(caseRoot, "inputs");
		if (!fs.existsSync(inputsDir)) return null;
		const matches = fs
			.readdirSync(inputsDir, { withFileTypes: true })
			.filter((e) => e.isFile() && e.name.toLowerCase().startsWith(prefix))
			.map((e) => path.join(inputsDir, e.name))
			.sort();
		return matches[0] ?? null;
	}

	private removeInputFiles(caseRoot: string, prefix: "dataset" | "dictionary"): void {
		const inputsDir = path.join(caseRoot, "inputs");
		if (!fs.existsSync(inputsDir)) return;
		for (const ent of fs.readdirSync(inputsDir, { withFileTypes: true })) {
			if (ent.isFile() && ent.name.toLowerCase().startsWith(prefix)) {
				fs.rmSync(path.join(inputsDir, ent.name), { force: true });
			}
		}
	}

	private generateUniqueCaseId(requested?: string): string {
		if (requested?.trim()) {
			return sanitizeCaseId(requested);
		}
		const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
		let candidate = sanitizeCaseId(`case-${stamp}`);
		if (fs.existsSync(path.join(this.config.workbenchRoot, candidate, "case.json"))) {
			candidate = sanitizeCaseId(`case-${stamp}-${crypto.randomBytes(2).toString("hex")}`);
		}
		return candidate;
	}

	private listScratchTables(caseRoot: string): Array<{ name: string; relPath: string; size: number; updatedAt: string }> {
		const scratchRoot = path.join(caseRoot, "scratch");
		if (!fs.existsSync(scratchRoot)) return [];
		const skippedDirs = new Set(["charts", "sessions", "logs"]);
		const found: Array<{ name: string; relPath: string; size: number; updatedAt: string }> = [];

		const scan = (dir: string, depth: number) => {
			if (depth > 2) return;
			for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, ent.name);
				if (ent.isDirectory()) {
					if (depth === 0 && skippedDirs.has(ent.name.toLowerCase())) continue;
					scan(full, depth + 1);
					continue;
				}
				if (!ent.isFile()) continue;
				const low = ent.name.toLowerCase();
				const ext = path.extname(low);
				if (SCRATCH_TABLE_EXTS.has(ext) || low.endsWith(".csv.gz") || low.endsWith(".tsv.gz")) {
					const stat = fs.statSync(full);
					found.push({
						name: ent.name,
						relPath: path.relative(caseRoot, full).replace(/\\/g, "/"),
						size: stat.size,
						updatedAt: stat.mtime.toISOString(),
					});
				}
			}
		};
		scan(scratchRoot, 0);
		found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return found;
	}

	listCases() {
		if (!fs.existsSync(this.config.workbenchRoot)) return [];
		const entries = fs.readdirSync(this.config.workbenchRoot, { withFileTypes: true });
		const items = [];
		for (const ent of entries) {
			if (!ent.isDirectory() || ent.name.startsWith("_")) continue;
			const root = path.join(this.config.workbenchRoot, ent.name);
			if (!fs.existsSync(path.join(root, "case.json"))) continue;
			const meta = readJson(path.join(root, "case.json"));
			const snap = readCaseSnapshot(root);
			items.push({
				...snap,
				createdAt: meta?.created_at ?? "",
			});
		}
		items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
		return items;
	}

	async createCase(input: {
		caseId?: string;
		goal?: string;
		datasetPath?: string;
		datasetOriginalName?: string;
		dictionaryPath?: string;
		dictionaryOriginalName?: string;
		rawFiles?: FileInputSpec[];
		label?: string;
	}): Promise<{ caseId: string; envelope: CliEnvelope | null }> {
		const caseId = this.generateUniqueCaseId(input.caseId);
		const root = this.caseRoot(caseId);
		if (fs.existsSync(path.join(root, "case.json"))) {
			throw new CaseServiceError(409, `项目已存在: ${caseId}`);
		}

		// Mode 1: Full case initialization when a formal wide table is provided upfront
		if (input.datasetPath) {
			const preparedDataset = await this.prepareTabularFileForEngine(input.datasetPath, input.datasetOriginalName);
			let preparedDict: { path: string; suffix: string; sourceFileName: string; cleanup?: () => void } | null = null;
			try {
				if (input.dictionaryPath) {
					preparedDict = await this.prepareTabularFileForEngine(
						input.dictionaryPath,
						input.dictionaryOriginalName,
					);
				}
				const cliArgs = [
					"case",
					"init",
					"--case-id",
					caseId,
					"--goal",
					input.goal?.trim() || "风控宽表探索与评分卡建模",
					"--dataset",
					preparedDataset.path,
				];
				if (preparedDict) {
					cliArgs.push("--dictionary", preparedDict.path);
				}
				if (input.label) {
					cliArgs.push("--label", input.label);
				}
				const res = await runRiskMindCli(this.cliConfig, cliArgs);
				if (res.exitCode !== 0 || res.envelope?.status === "FAILED") {
					const msg =
						res.envelope?.errors?.[0]?.message || res.rawStderr || res.rawStdout || "创建案件失败";
					throw new CaseServiceError(400, msg);
				}

				for (const sub of ["inputs/raw", "scratch/charts", "scratch/sessions"]) {
					fs.mkdirSync(path.join(root, sub), { recursive: true });
				}

				// Preserve clean user-facing filenames in dataset-version.json
				const dvPath = path.join(root, "manifests", "dataset-version.json");
				const dv = readJson(dvPath);
				if (dv) {
					let changed = false;
					if (preparedDataset.sourceFileName && dv.source_file_name !== preparedDataset.sourceFileName) {
						dv.source_file_name = preparedDataset.sourceFileName;
						changed = true;
					}
					if (preparedDict && dv.dictionary && dv.dictionary.name !== preparedDict.sourceFileName) {
						dv.dictionary.name = preparedDict.sourceFileName;
						changed = true;
					}
					if (changed) writeJson(dvPath, dv);
				}

				if (input.rawFiles && input.rawFiles.length > 0) {
					await this.uploadRawFiles(caseId, input.rawFiles);
				}
				return { caseId, envelope: res.envelope };
			} finally {
				preparedDataset.cleanup?.();
				preparedDict?.cleanup?.();
			}
		}

		// Mode 2: Draft project without a wide table (for direct Q&A, methodology design, or raw multi-table prep)
		for (const sub of CASE_SUBDIRS) {
			fs.mkdirSync(path.join(root, sub), { recursive: true });
		}
		const goal = input.goal?.trim() || "风控建模讨论与数据探索";
		writeJson(path.join(root, "case.json"), {
			schema_version: "1.0",
			case_id: caseId,
			created_at: nowIso(),
			goal,
			phase: "DRAFT",
			config_fingerprint: "",
			active_dataset_sha256: null,
			active_plan_sha256: null,
			selected_model_id: null,
			artifact_manifest: "manifests/artifact-manifest.json",
			warnings: [],
		});
		writeJson(path.join(root, "manifests", "artifact-manifest.json"), {
			schema_version: "1.0",
			case_id: caseId,
			artifacts: [],
		});
		this.appendCaseLog(root, "case.draft_created", { case_id: caseId, goal });

		if (input.dictionaryPath) {
			await this.attachDictionary(caseId, {
				dictionaryPath: input.dictionaryPath,
				originalName: input.dictionaryOriginalName,
			});
		}
		if (input.rawFiles && input.rawFiles.length > 0) {
			await this.uploadRawFiles(caseId, input.rawFiles);
		}
		return { caseId, envelope: null };
	}

	async attachDataset(
		caseId: string,
		input: {
			datasetPath?: string;
			originalName?: string;
			scratchPath?: string;
			dictionaryPath?: string;
			dictionaryOriginalName?: string;
			label?: string;
		},
	): Promise<{ caseId: string; datasetName: string; sha256: string; replaced: boolean }> {
		const root = this.assertCaseExists(caseId);
		if (isSplitLocked(root)) {
			throw new CaseServiceError(
				409,
				"当前项目已完成样本切分与留出集锁定，禁止替换建模宽表；如需使用新宽表请新建项目。",
			);
		}

		let sourcePath = "";
		let displayName = input.originalName;
		if (input.scratchPath) {
			sourcePath = this.resolveScratchFile(root, input.scratchPath);
			displayName = displayName || path.basename(sourcePath);
		} else if (input.datasetPath) {
			sourcePath = path.resolve(input.datasetPath);
			displayName = displayName || path.basename(sourcePath);
		} else {
			throw new CaseServiceError(400, "请提供建模宽表文件、预设数据集或探索区宽表路径");
		}

		const hadDataset = Boolean(this.findInputFile(root, "dataset"));
		const prepared = await this.prepareTabularFileForEngine(sourcePath, displayName);
		try {
			fs.mkdirSync(path.join(root, "inputs"), { recursive: true });
			fs.mkdirSync(path.join(root, "manifests"), { recursive: true });

			this.removeInputFiles(root, "dataset");
			const destPath = path.join(root, "inputs", `dataset${prepared.suffix}`);
			fs.copyFileSync(prepared.path, destPath);
			const datasetSha = await sha256File(destPath);
			const stat = fs.statSync(destPath);

			// Clear stale pre-split audit & confirmation files if replacing an earlier dataset
			if (hadDataset) {
				for (const stale of [
					path.join(root, "work", "data-audit", "report.json"),
					path.join(root, "decisions", "data-confirmation.json"),
					path.join(root, "scratch", "pending_confirmation.json"),
				]) {
					if (fs.existsSync(stale)) fs.rmSync(stale, { force: true });
				}
			}

			// Preserve existing dictionary metadata if already attached
			let dictionaryInfo: { path: string; sha256: string; name: string } | null = null;
			const existingDv = readJson(path.join(root, "manifests", "dataset-version.json"));
			const existingArtifacts = readJson(path.join(root, "manifests", "artifact-manifest.json"));
			const dictArt = Array.isArray(existingArtifacts?.artifacts)
				? existingArtifacts.artifacts.find((a: any) => a.role === "dictionary")
				: null;
			const existingDictFile = this.findInputFile(root, "dictionary");
			if (existingDictFile) {
				dictionaryInfo = {
					path: path.relative(root, existingDictFile).replace(/\\/g, "/"),
					sha256: await sha256File(existingDictFile),
					name: String(existingDv?.dictionary?.name || dictArt?.name || path.basename(existingDictFile)),
				};
			}

			const dvPayload = {
				schema_version: "1.0",
				case_id: caseId,
				created_at: nowIso(),
				source_file_name: prepared.sourceFileName,
				source_suffix: prepared.suffix,
				path: `inputs/dataset${prepared.suffix}`,
				sha256: datasetSha,
				size: stat.size,
				declared_label: input.label ?? null,
				dictionary: dictionaryInfo,
			};
			writeJson(path.join(root, "manifests", "dataset-version.json"), dvPayload);

			const meta = readJson(path.join(root, "case.json")) || {
				schema_version: "1.0",
				case_id: caseId,
				created_at: nowIso(),
				goal: "风控宽表探索与评分卡建模",
			};
			meta.phase = "CREATED";
			meta.active_dataset_sha256 = datasetSha;
			meta.active_plan_sha256 = null;
			meta.selected_model_id = null;
			meta.artifact_manifest = "manifests/artifact-manifest.json";
			writeJson(path.join(root, "case.json"), meta);

			await this.registerArtifact(root, "dataset", destPath, "dataset attach", "inputs/dataset");
			this.appendCaseLog(root, "dataset.attached", {
				case_id: caseId,
				source_file_name: prepared.sourceFileName,
				dataset_sha256: datasetSha,
				from_scratch: input.scratchPath ?? null,
				replaced: hadDataset,
			});

			if (input.dictionaryPath) {
				await this.attachDictionary(caseId, {
					dictionaryPath: input.dictionaryPath,
					originalName: input.dictionaryOriginalName,
				});
			}

			return {
				caseId,
				datasetName: prepared.sourceFileName,
				sha256: datasetSha,
				replaced: hadDataset,
			};
		} finally {
			prepared.cleanup?.();
		}
	}

	async attachDictionary(
		caseId: string,
		input: {
			dictionaryPath?: string;
			originalName?: string;
			scratchPath?: string;
		},
	): Promise<{ caseId: string; dictionaryName: string; sha256: string }> {
		const root = this.assertCaseExists(caseId);
		let sourcePath = "";
		let displayName = input.originalName;
		if (input.scratchPath) {
			sourcePath = this.resolveScratchFile(root, input.scratchPath);
			displayName = displayName || path.basename(sourcePath);
		} else if (input.dictionaryPath) {
			sourcePath = path.resolve(input.dictionaryPath);
			displayName = displayName || path.basename(sourcePath);
		} else {
			throw new CaseServiceError(400, "请提供数据字典文件");
		}

		const prepared = await this.prepareTabularFileForEngine(sourcePath, displayName);
		try {
			fs.mkdirSync(path.join(root, "inputs"), { recursive: true });
			this.removeInputFiles(root, "dictionary");
			const destPath = path.join(root, "inputs", `dictionary${prepared.suffix}`);
			fs.copyFileSync(prepared.path, destPath);
			const dictSha = await sha256File(destPath);
			const dictInfo = {
				path: `inputs/dictionary${prepared.suffix}`,
				sha256: dictSha,
				name: prepared.sourceFileName,
			};

			const dvPath = path.join(root, "manifests", "dataset-version.json");
			const dv = readJson(dvPath);
			if (dv) {
				dv.dictionary = dictInfo;
				writeJson(dvPath, dv);
			}

			await this.registerArtifact(root, "dictionary", destPath, "dictionary attach", "inputs/dictionary", {
				name: prepared.sourceFileName,
			});
			this.appendCaseLog(root, "dictionary.attached", {
				case_id: caseId,
				name: prepared.sourceFileName,
				sha256: dictSha,
			});

			return {
				caseId,
				dictionaryName: prepared.sourceFileName,
				sha256: dictSha,
			};
		} finally {
			prepared.cleanup?.();
		}
	}

	async uploadRawFiles(
		caseId: string,
		files: FileInputSpec[],
	): Promise<Array<{ name: string; relPath: string; size: number }>> {
		const root = this.assertCaseExists(caseId);
		if (isSplitLocked(root)) {
			throw new CaseServiceError(
				409,
				"当前项目已完成样本切分与留出集锁定，禁止继续上传原始数据表。",
			);
		}
		if (!files || files.length === 0) {
			throw new CaseServiceError(400, "请至少选择一个原始数据文件");
		}
		const rawDir = path.join(root, "inputs", "raw");
		fs.mkdirSync(rawDir, { recursive: true });

		const uploaded: Array<{ name: string; relPath: string; size: number }> = [];
		for (const item of files) {
			const src = path.resolve(item.path);
			if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
				throw new CaseServiceError(400, `上传的原始文件不存在: ${item.originalName || item.path}`);
			}
			const safeName = sanitizeFileName(item.originalName || path.basename(src), "raw_table.csv");
			const dest = path.join(rawDir, safeName);
			fs.copyFileSync(src, dest);
			const stat = fs.statSync(dest);
			uploaded.push({
				name: safeName,
				relPath: `inputs/raw/${safeName}`,
				size: stat.size,
			});
		}

		this.appendCaseLog(root, "raw_files.uploaded", {
			case_id: caseId,
			files: uploaded.map((u) => u.name),
		});
		return uploaded;
	}

	deleteRawFile(caseId: string, filename: string): { deleted: string } {
		const root = this.assertCaseExists(caseId);
		if (isSplitLocked(root)) {
			throw new CaseServiceError(
				409,
				"当前项目已完成样本切分与留出集锁定，禁止修改原始数据目录。",
			);
		}
		const rawDir = path.resolve(root, "inputs", "raw");
		const safeName = path.basename(filename);
		const target = path.resolve(rawDir, safeName);
		const rel = path.relative(rawDir, target);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
			throw new CaseServiceError(400, `无效的文件名: ${filename}`);
		}
		if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
			throw new CaseServiceError(404, `原始文件不存在: ${safeName}`);
		}
		fs.rmSync(target, { force: true });
		this.appendCaseLog(root, "raw_files.deleted", { case_id: caseId, name: safeName });
		return { deleted: safeName };
	}

	getCaseDetail(caseId: string) {
		const root = this.assertCaseExists(caseId);
		const snapshot = readCaseSnapshot(root);
		const datasetVersion = readJson(path.join(root, "manifests", "dataset-version.json"));
		const audit = readJson(path.join(root, "work", "data-audit", "report.json"));
		const split = readJson(path.join(root, "manifests", "split-manifest.json"));
		const plan = readJson(path.join(root, "manifests", "plan.json"));
		const dataConf = readJson(path.join(root, "decisions", "data-confirmation.json"));
		const planConf = readJson(path.join(root, "decisions", "plan-confirmation.json"));
		const ootConf = readJson(path.join(root, "decisions", "oot-confirmation.json"));
		const validation = readJson(path.join(root, "validation", "report.json"));

		// Data files inventory (dataset, dictionary, raw tables, scratch candidate tables)
		const dictFile = this.findInputFile(root, "dictionary");
		const rawDir = path.join(root, "inputs", "raw");
		const rawFiles = fs.existsSync(rawDir)
			? fs
					.readdirSync(rawDir, { withFileTypes: true })
					.filter((e) => e.isFile())
					.map((e) => {
						const full = path.join(rawDir, e.name);
						const st = fs.statSync(full);
						return {
							name: e.name,
							relPath: `inputs/raw/${e.name}`,
							size: st.size,
							updatedAt: st.mtime.toISOString(),
						};
					})
					.sort((a, b) => a.name.localeCompare(b.name))
			: [];

		const dataFiles = {
			dataset:
				snapshot.hasDataset && datasetVersion
					? {
							name: String(datasetVersion.source_file_name || path.basename(datasetVersion.path || "dataset")),
							path: String(datasetVersion.path || ""),
							size: Number(datasetVersion.size || 0),
							sha256: String(datasetVersion.sha256 || snapshot.datasetSha),
						}
					: null,
			dictionary: dictFile
				? {
						name: String(snapshot.dictionaryName || datasetVersion?.dictionary?.name || path.basename(dictFile)),
						path: path.relative(root, dictFile).replace(/\\/g, "/"),
						size: fs.statSync(dictFile).size,
					}
				: null,
			rawFiles,
			scratchTables: this.listScratchTables(root),
		};

		// Charts
		const rawCharts = readJson(path.join(root, "scratch", "charts", "index.json")) || [];
		const charts = Array.isArray(rawCharts)
			? rawCharts.map((c: any) => ({
					...c,
					url: `/api/v2/cases/${encodeURIComponent(caseId)}/charts/${encodeURIComponent(c.filename)}`,
				}))
			: [];

		// Unified Experiments Ledger (Exploratory + Formal)
		const experiments: any[] = [];
		const expDir = path.join(root, "experiments");
		if (fs.existsSync(expDir)) {
			for (const ent of fs.readdirSync(expDir, { withFileTypes: true })) {
				if (!ent.isDirectory()) continue;
				const m = readJson(path.join(expDir, ent.name, "metrics.json"));
				const cfg = readJson(path.join(expDir, ent.name, "config.json"));
				if (!m) continue;
				const modelId = m.model_id ?? ent.name;
				const isFrozen = fs.existsSync(path.join(root, "models", modelId, "bundle", "manifest.json"));
				experiments.push({
					experiment_id: m.experiment_id ?? ent.name,
					model_id: modelId,
					name: m.experiment_id ?? ent.name,
					kind: "FORMAL",
					algorithm: cfg?.model_spec?.algorithm ?? "WOE_LR",
					oof: m.oof_metrics ?? {},
					development: m.development_metrics ?? {},
					feature_count: Array.isArray(cfg?.features) ? cfg.features.length : null,
					frozen: isFrozen,
					selected: snapshot.selectedModelId === modelId,
					created_at: cfg?.training?.created_at ?? "",
				});
			}
		}
		const exploratory = readJson(path.join(root, "scratch", "exploratory_experiments.json")) || [];
		if (Array.isArray(exploratory)) {
			for (const e of exploratory) {
				experiments.push({ ...e, kind: "EXPLORATORY", frozen: false, selected: false });
			}
		}

		// Notebook cells
		const cells: any[] = [];
		const cellsPath = path.join(root, "scratch", "notebook_cells.jsonl");
		if (fs.existsSync(cellsPath)) {
			for (const line of fs.readFileSync(cellsPath, "utf-8").split(/\r?\n/)) {
				if (!line.trim()) continue;
				try {
					cells.push(JSON.parse(line));
				} catch {
					// skip corrupt line
				}
			}
		}

		// Delivery artifacts
		const deliveryDir = path.join(root, "delivery");
		const zips = fs.existsSync(deliveryDir)
			? fs.readdirSync(deliveryDir).filter((f) => f.endsWith(".zip"))
			: [];
		const reportsDir = path.join(root, "reports");
		let reportMarkdown: string | null = null;
		let modelCardMarkdown: string | null = null;
		if (fs.existsSync(reportsDir)) {
			const mdFiles = fs.readdirSync(reportsDir).filter((f) => f.endsWith(".md"));
			const reportFile = mdFiles.find((f) => f.includes("report")) || mdFiles[0];
			const cardFile = mdFiles.find((f) => f.includes("card"));
			if (reportFile) reportMarkdown = fs.readFileSync(path.join(reportsDir, reportFile), "utf-8");
			if (cardFile) modelCardMarkdown = fs.readFileSync(path.join(reportsDir, cardFile), "utf-8");
		}

		// Scoring history
		const scoringDir = path.join(root, "scoring");
		const scoringFiles = fs.existsSync(scoringDir)
			? fs
					.readdirSync(scoringDir)
					.filter((f) => f.endsWith(".csv"))
					.sort()
					.reverse()
					.map((filename) => ({
						filename,
						url: `/api/v2/cases/${encodeURIComponent(caseId)}/scoring/${encodeURIComponent(filename)}`,
					}))
			: [];

		return {
			snapshot,
			datasetVersion,
			dataFiles,
			auditSummary: audit
				? {
						rows: audit.rows,
						columnCount: audit.column_count,
						mappingSuggestion: audit.mapping_suggestion,
						qualityWarnings: audit.quality_warnings ?? [],
					}
				: null,
			splitSummary: split
				? {
						rows: split.rows,
						badRate: split.label?.positive_rate,
						subjectIsolation: split.subject_isolation,
					}
				: null,
			planSummary: plan
				? {
						algorithm: plan.model_spec?.algorithm,
						featureCount: Array.isArray(plan.features) ? plan.features.length : 0,
						features: plan.features ?? [],
						foldCount: plan.fold_count,
					}
				: null,
			confirmations: { data: dataConf, plan: planConf, oot: ootConf },
			validation,
			charts,
			experiments,
			cells,
			delivery: {
				hasBundle: zips.length > 0,
				bundleFilename: zips[0] ?? null,
				bundleUrl: zips[0]
					? `/api/v2/cases/${encodeURIComponent(caseId)}/delivery/bundle`
					: null,
				reportMarkdown,
				modelCardMarkdown,
			},
			scoringFiles,
		};
	}

	async submitConfirmation(
		caseId: string,
		body: {
			kind: "data" | "plan" | "oot";
			approved: boolean;
			label?: string;
			subject_id?: string;
			observation_date?: string;
			model_id?: string;
			note?: string;
		},
	): Promise<{ ok: boolean; kind: string; envelope?: CliEnvelope | null; message: string }> {
		const root = this.assertCaseExists(caseId);
		const pendingPath = path.join(root, "scratch", "pending_confirmation.json");
		const existing = readJson(pendingPath) as PendingConfirmation | null;

		if (!body.approved) {
			if (existing) {
				existing.status = "REJECTED";
				fs.writeFileSync(pendingPath, JSON.stringify(existing, null, 2), "utf-8");
			}
			return { ok: true, kind: body.kind, message: `用户已拒绝 ${body.kind} 确认` };
		}

		if (body.kind === "oot") {
			const snap = readCaseSnapshot(root);
			const modelId = body.model_id || snap.selectedModelId;
			fs.mkdirSync(path.join(root, "decisions"), { recursive: true });
			fs.writeFileSync(
				path.join(root, "decisions", "oot-confirmation.json"),
				JSON.stringify(
					{
						schema_version: "1.0",
						kind: "oot",
						case_id: caseId,
						model_id: modelId,
						dataset_sha256: snap.datasetSha,
						confirmed_by: "user_web",
						confirmed_at: new Date().toISOString(),
						note: body.note ?? "",
					},
					null,
					2,
				),
				"utf-8",
			);
			if (existing) {
				existing.status = "CONFIRMED";
				fs.writeFileSync(pendingPath, JSON.stringify(existing, null, 2), "utf-8");
			}
			return {
				ok: true,
				kind: "oot",
				message: `已批准解锁 OOT 独立验证（模型: ${modelId ?? "默认选中模型"}）。`,
			};
		}

		const cliArgs = ["case", "confirm", "--case-id", caseId, "--kind", body.kind];
		if (body.label) cliArgs.push("--label", body.label);
		if (body.subject_id) cliArgs.push("--subject-id", body.subject_id);
		if (body.observation_date) cliArgs.push("--observation-date", body.observation_date);
		if (body.note) cliArgs.push("--note", body.note);

		const res = await runRiskMindCli(this.cliConfig, cliArgs);
		if (res.exitCode !== 0 || res.envelope?.status === "FAILED") {
			const msg =
				res.envelope?.errors?.[0]?.message || res.rawStderr || res.rawStdout || "提交确认失败";
			throw new CaseServiceError(400, msg);
		}
		if (existing) {
			existing.status = "CONFIRMED";
			fs.writeFileSync(pendingPath, JSON.stringify(existing, null, 2), "utf-8");
		}
		return {
			ok: true,
			kind: body.kind,
			envelope: res.envelope,
			message: `已完成 ${body.kind} 确认并绑定当前 SHA。`,
		};
	}

	exportNotebook(caseId: string): { path: string; buffer: Buffer } {
		const root = this.assertCaseExists(caseId);
		const outPath = path.join(root, "scratch", `${caseId}_exploration.ipynb`);
		const res = spawnSync(
			this.config.pythonExe,
			["-X", "utf8", this.config.notebookScriptPath, "--case-root", root, "--output", outPath],
			{ encoding: "utf-8" },
		);
		if (res.status !== 0 || !fs.existsSync(outPath)) {
			throw new Error(`Notebook 导出失败: ${res.stderr || res.stdout}`);
		}
		return { path: outPath, buffer: fs.readFileSync(outPath) };
	}

	async scoreNewTable(caseId: string, inputPath: string, modelId?: string, originalName?: string) {
		this.assertCaseExists(caseId);
		const prepared = await this.prepareTabularFileForEngine(inputPath, originalName);
		try {
			const cliArgs = ["score", "run", "--case-id", caseId, "--input", prepared.path];
			if (modelId) cliArgs.push("--model-id", modelId);
			const res = await runRiskMindCli(this.cliConfig, cliArgs);
			if (res.exitCode !== 0 || res.envelope?.status === "FAILED") {
				const msg =
					res.envelope?.errors?.[0]?.message || res.rawStderr || res.rawStdout || "新表评分失败";
				throw new CaseServiceError(400, msg);
			}
			return res.envelope;
		} finally {
			prepared.cleanup?.();
		}
	}
}
