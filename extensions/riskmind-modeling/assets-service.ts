import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { CaseServiceError } from "../../server/case-service.ts";
import type { SampleDatasetPreset } from "../../server/config.ts";
import { currentModelSummary } from "../model-assets/current-results.ts";

export interface ModelAssetsConfig {
	pythonExe: string;
	assetsBridgeScriptPath: string;
	v1Root?: string;
	presets: SampleDatasetPreset[];
}

export interface ModelAssetProjectReader {
	caseRoot(caseId: string): string;
	listCases(): any[];
	getCaseDetail(caseId: string): any;
}

interface PendingBridgeReq {
	resolve: (val: any) => void;
	reject: (err: Error) => void;
	timer?: NodeJS.Timeout;
}

function readJsonSafe(filePath: string): any | null {
	try {
		if (!fs.existsSync(filePath)) return null;
		return JSON.parse(fs.readFileSync(filePath, "utf-8"));
	} catch {
		return null;
	}
}

function normalizeAlgoKey(raw: string): string {
	const up = String(raw || "")
		.trim()
		.toUpperCase()
		.replace(/[\s-]+/g, "_");
	if (up === "LGBM" || up === "LIGHT_GBM") return "LIGHTGBM";
	if (up === "XGB") return "XGBOOST";
	if (up === "LOGISTIC" || up === "LOGISTIC_REGRESSION") return "LR";
	return up;
}

class V1BridgeClient {
	private proc: ChildProcessWithoutNullStreams | null = null;
	private readyPromise: Promise<void> | null = null;
	private pending = new Map<string, PendingBridgeReq>();
	private queue: Promise<unknown> = Promise.resolve();
	private readonly pythonExe: string;
	private readonly bridgeScript: string;
	private readonly v1Root: string;

	constructor(pythonExe: string, bridgeScript: string, v1Root: string) {
		this.pythonExe = pythonExe;
		this.bridgeScript = bridgeScript;
		this.v1Root = v1Root;
	}

	private async ensureStarted(): Promise<void> {
		if (this.proc && !this.proc.killed && this.readyPromise) {
			return this.readyPromise;
		}
		this.readyPromise = new Promise<void>((resolve, reject) => {
			const child = spawn(
				this.pythonExe,
				["-B", "-X", "utf8", this.bridgeScript, "--v1-root", this.v1Root],
				{
					env: {
						...process.env,
						PYTHONUTF8: "1",
						PYTHONDONTWRITEBYTECODE: "1",
						PYTHONIOENCODING: "utf-8",
					},
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			this.proc = child;
			let ready = false;
			let stderrTail = "";

			const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
			rl.on("line", (line) => {
				const trimmed = line.trim();
				if (!trimmed) return;
				let msg: any;
				try {
					msg = JSON.parse(trimmed);
				} catch {
					return;
				}
				if (msg.type === "ready" && !ready) {
					ready = true;
					resolve();
					return;
				}
				if (msg.id && this.pending.has(msg.id)) {
					const req = this.pending.get(msg.id)!;
					this.pending.delete(msg.id);
					if (req.timer) clearTimeout(req.timer);
					if (msg.ok === false) {
						const status = typeof msg.status === "number" ? msg.status : 500;
						req.reject(new CaseServiceError(status, msg.error || "资产库查询失败"));
					} else {
						req.resolve(msg.data);
					}
				}
			});

			child.stderr.on("data", (chunk) => {
				stderrTail = (stderrTail + chunk.toString("utf-8")).slice(-2000);
			});

			child.on("error", (err) => {
				if (!ready) {
					ready = true;
					reject(err);
				}
				this.failPending(err);
				this.proc = null;
				this.readyPromise = null;
			});

			child.on("exit", (code, sig) => {
				const err = new Error(
					`Assets bridge exited (code=${code}, signal=${sig})${stderrTail ? `: ${stderrTail}` : ""}`,
				);
				if (!ready) {
					ready = true;
					reject(err);
				}
				this.failPending(err);
				this.proc = null;
				this.readyPromise = null;
			});
		});
		return this.readyPromise;
	}

	private failPending(err: Error): void {
		for (const [id, req] of this.pending.entries()) {
			if (req.timer) clearTimeout(req.timer);
			req.reject(err);
			this.pending.delete(id);
		}
	}

	async call<T = any>(op: string, params: Record<string, unknown> = {}, timeoutMs = 25_000): Promise<T> {
		const task = this.queue.then(async () => {
			await this.ensureStarted();
			const child = this.proc;
			if (!child || child.killed) {
				throw new Error("Assets bridge is not running");
			}
			const id = crypto.randomUUID();
			return new Promise<T>((resolve, reject) => {
				const timer = setTimeout(() => {
					this.pending.delete(id);
					this.dispose();
					reject(new Error(`资产库查询超时 (${op})`));
				}, timeoutMs);
				this.pending.set(id, { resolve, reject, timer });
				child.stdin.write(`${JSON.stringify({ id, op, params })}\n`, "utf-8");
			});
		});
		this.queue = task.catch(() => {});
		return task;
	}

	dispose(): void {
		if (this.proc && !this.proc.killed) {
			try {
				this.proc.kill("SIGKILL");
			} catch {
				try {
					this.proc.kill();
				} catch {
					// ignore
				}
			}
		}
		this.proc = null;
		this.readyPromise = null;
	}
}

export class AssetsService {
	private readonly config: ModelAssetsConfig;
	private readonly caseService: ModelAssetProjectReader;
	private readonly bridge: V1BridgeClient | null;
	private sampleNotesCache: Map<string, any> | null = null;

	constructor(config: ModelAssetsConfig, caseService: ModelAssetProjectReader) {
		this.config = config;
		this.caseService = caseService;
		this.bridge =
			config.v1Root && fs.existsSync(config.assetsBridgeScriptPath)
				? new V1BridgeClient(config.pythonExe, config.assetsBridgeScriptPath, config.v1Root)
				: null;
	}

	private loadV1SampleNotes(): Map<string, any> {
		if (this.sampleNotesCache) return this.sampleNotesCache;
		const map = new Map<string, any>();
		if (this.config.v1Root) {
			const libPath = path.join(this.config.v1Root, "config", "samples", "library.json");
			const parsed = readJsonSafe(libPath);
			if (Array.isArray(parsed?.samples)) {
				for (const item of parsed.samples) {
					if (item?.file) map.set(String(item.file).toLowerCase(), item);
					if (item?.id) map.set(String(item.id).toLowerCase(), item);
				}
			}
		}
		this.sampleNotesCache = map;
		return map;
	}

	private collectV2LiveOverview() {
		const cases = this.caseService.listCases();
		let casesWithData = 0;
		let casesWithResults = 0;
		let projectIndicatorCount = 0;
		for (const c of cases) {
			if (c.hasDataset) casesWithData += 1;
			if (c.formalExpCount > 0 || c.exploratoryExpCount > 0 || c.validated) casesWithResults += 1;
			const audit = readJsonSafe(path.join(this.caseService.caseRoot(c.caseId), "work", "data-audit", "report.json"));
			if (Array.isArray(audit?.columns)) projectIndicatorCount += audit.columns.length;
		}
		return {
			casesTotal: cases.length,
			casesWithData,
			casesWithResults,
			projectIndicatorCount,
		};
	}

	async getSummary() {
		const live = this.collectV2LiveOverview();
		let v1 = {
			v1Available: false,
			indicatorsTotal: 0,
			indicatorsTested: 0,
			indicatorsSelected: 0,
			algorithmsTotal: 0,
			algorithmsReady: 0,
			v1ResultsTotal: 0,
			projectsTotal: 0,
			projectsWithData: 0,
			kbPackagesTotal: 0,
			kbRecordsTotal: 0,
			kbDocsTotal: 0,
			experienceCardsTotal: 0,
		};
		if (this.bridge) {
			try {
				v1 = await this.bridge.call("summary");
			} catch {
				// Graceful degradation if v1 bridge fails
			}
		}
		return {
			v1Available: v1.v1Available,
			counts: {
				indicators: v1.indicatorsTotal || live.projectIndicatorCount,
				indicatorsGlobal: v1.indicatorsTotal,
				indicatorsTested: v1.indicatorsTested,
				indicatorsSelected: v1.indicatorsSelected,
				indicatorsProject: live.projectIndicatorCount,
				algorithms: v1.algorithmsTotal,
				algorithmsReady: v1.algorithmsReady,
				samples: this.config.presets.length + live.casesWithData + v1.projectsWithData,
				samplesCatalog: this.config.presets.length,
				samplesProject: live.casesWithData,
				projects: live.casesTotal + v1.projectsTotal,
				projectsHistorical: v1.projectsTotal,
				results: live.casesWithResults + v1.v1ResultsTotal,
				resultsV2: live.casesWithResults,
				resultsV1: v1.v1ResultsTotal,
				knowledge: v1.kbPackagesTotal + v1.kbDocsTotal + v1.experienceCardsTotal,
				kbPackages: v1.kbPackagesTotal,
				kbRecords: v1.kbRecordsTotal,
				kbDocs: v1.kbDocsTotal,
				experienceCards: v1.experienceCardsTotal,
			},
		};
	}

	async getProjects() {
		const live = this.caseService.listCases().map((c) => {
			const detail = this.caseService.getCaseDetail(c.caseId);
			return {
				source: "v2", project_id: c.caseId, caseId: c.caseId, name: c.caseId,
				goal: c.goal, status: c.hasDataset ? "READY" : "PENDING", phase: c.phase,
				snapshot_id: detail.dataFiles.dataset?.sha256 || "", snapshot_count: c.hasDataset ? 1 : 0,
				indicator_count: detail.auditSummary?.columnCount || 0,
				sample_count: detail.auditSummary?.rows ?? null,
				dataset_name: detail.dataFiles.dataset?.name || "", dictionary_name: detail.dataFiles.dictionary?.name || "",
				updated_at: c.createdAt, version_count: c.splitLocked ? 1 : 0,
			};
		});
		const archived = this.bridge ? await this.bridge.call("projects_list") : { items: [] };
		const items = [...live, ...(archived.items || [])];
		return { items, total: items.length };
	}

	async getHistoricalProjectDetail(store: string, projectId: string, snapshotId = "") {
		if (!this.bridge) throw new CaseServiceError(404, "历史项目库不可用");
		if (!store || !projectId) throw new CaseServiceError(400, "缺少项目或来源");
		return this.bridge.call("project_detail", { store, projectId, snapshotId });
	}

	// ---- 1. Indicator Pool -----------------------------------------------
	async listIndicators(params: {
		scope?: string;
		caseId?: string;
		q?: string;
		domain?: string;
		filter?: string;
		sort?: string;
		limit?: number;
		offset?: number;
	}) {
		const scope = (params.scope || "global").toLowerCase();
		if (scope === "project") {
			return this.listV2ProjectIndicators(params);
		}
		if (!this.bridge) {
			return {
				scope: "global",
				available: false,
				total: 0,
				global_total: 0,
				tested_count: 0,
				selected_count: 0,
				psi_warn_count: 0,
				domains: [],
				items: [],
			};
		}
		const res = await this.bridge.call("indicators_list", params);
		return { scope: "global", ...res };
	}

	private listV2ProjectIndicators(params: {
		caseId?: string;
		q?: string;
		filter?: string;
		sort?: string;
		limit?: number;
		offset?: number;
	}) {
		const q = String(params.q || "").trim().toLowerCase();
		const targetCase = String(params.caseId || "").trim();
		const flt = String(params.filter || "all").toLowerCase();
		const limit = Math.max(1, Math.min(Number(params.limit || 50), 200));
		const offset = Math.max(0, Number(params.offset || 0));

		const cases = this.caseService.listCases();
		const projects: Array<{ caseId: string; columnCount: number; hasFeatureAnalysis: boolean }> = [];
		const allItems: any[] = [];

		for (const c of cases) {
			const root = this.caseService.caseRoot(c.caseId);
			const audit = readJsonSafe(path.join(root, "work", "data-audit", "report.json"));
			const featAnalysis = readJsonSafe(path.join(root, "work", "features", "analysis.json"));
			const plan = readJsonSafe(path.join(root, "manifests", "plan.json"));
			const cols: any[] = Array.isArray(audit?.columns) ? audit.columns : [];
			if (cols.length === 0) continue;

			const selectedSet = new Set<string>(Array.isArray(plan?.features) ? plan.features : []);
			const featMap = new Map<string, any>();
			const featList = Array.isArray(featAnalysis?.features)
				? featAnalysis.features
				: Array.isArray(featAnalysis?.items)
					? featAnalysis.items
					: [];
			for (const f of featList) {
				const name = f?.name || f?.feature || f?.column;
				if (name) featMap.set(String(name), f);
			}

			projects.push({
				caseId: c.caseId,
				columnCount: cols.length,
				hasFeatureAnalysis: featMap.size > 0,
			});

			if (targetCase && c.caseId !== targetCase) continue;
			for (const col of cols) {
				const fieldName = String(col.name || "");
				const f = featMap.get(fieldName);
				const iv = typeof f?.iv === "number" ? f.iv : null;
				const missingRate = typeof col.missing_rate === "number" ? col.missing_rate : null;
				const meaning = String(col.meaning || col.description || "");
				const selected = selectedSet.has(fieldName);
				const item = {
					case_id: c.caseId,
					field_name: fieldName,
					indicator_name: meaning || fieldName,
					domain: c.caseId,
					data_type: String(col.kind || col.dtype || ""),
					missing_rate: missingRate,
					unique_count: col.unique_count ?? null,
					iv,
					psi: typeof f?.psi === "number" ? f.psi : null,
					decision: String(f?.decision || f?.status || ""),
					reason: String(f?.reason || ""),
					selected,
					tested: iv !== null,
					has_meaning: Boolean(meaning),
				};
				if (flt === "selected" && !item.selected) continue;
				if (flt === "tested" && !item.tested) continue;
				if (flt === "missing_warn" && (item.missing_rate === null || item.missing_rate < 0.3)) continue;
				if (q && !`${item.field_name} ${item.indicator_name} ${item.case_id}`.toLowerCase().includes(q)) continue;
				allItems.push(item);
			}
		}

		allItems.sort((a, b) => {
			if (params.sort === "missing") return (b.missing_rate ?? -1) - (a.missing_rate ?? -1);
			if (params.sort === "name") return a.field_name.localeCompare(b.field_name);
			return (b.selected ? 1 : 0) - (a.selected ? 1 : 0) || (b.iv ?? -1) - (a.iv ?? -1);
		});

		const sliced = allItems.slice(offset, offset + limit);
		return {
			scope: "project",
			available: true,
			total: allItems.length,
			global_total: allItems.length,
			projects,
			offset,
			limit,
			has_more: offset + sliced.length < allItems.length,
			items: sliced,
		};
	}

	async getIndicatorDetail(fieldName: string) {
		if (!fieldName.trim()) throw new CaseServiceError(400, "缺少指标字段名 field");
		if (!this.bridge) throw new CaseServiceError(404, "未挂载企业指标底库");
		return this.bridge.call("indicator_detail", { field: fieldName.trim() });
	}

	// ---- 2. Algorithm Library --------------------------------------------
	async getAlgorithms() {
		let base: any = {
			available: false,
			algorithms: [],
			count: 0,
			ready_count: 0,
			implemented_count: 0,
			primary_candidates: [],
			stats: {},
		};
		if (this.bridge) {
			try {
				base = await this.bridge.call("algorithms_catalog");
			} catch {
				// fallback empty
			}
		}

		// Clone stats & merge live v2 workbench experiments
		const mergedStats: Record<string, any> = {};
		for (const [k, v] of Object.entries<any>(base.stats || {})) {
			mergedStats[k] = {
				uses: Number(v.uses || 0),
				best_cv_auc: v.best_cv_auc ?? null,
				best_cv_ks: v.best_cv_ks ?? null,
				experiments: Array.isArray(v.experiments) ? [...v.experiments] : [],
			};
		}

		for (const c of this.caseService.listCases()) {
			try {
				const detail = this.caseService.getCaseDetail(c.caseId);
				for (const exp of detail.experiments || []) {
					const algoKey = normalizeAlgoKey(exp.algorithm || "WOE_LR");
					if (!algoKey) continue;
					if (!mergedStats[algoKey]) {
						mergedStats[algoKey] = { uses: 0, best_cv_auc: null, best_cv_ks: null, experiments: [] };
					}
					const bucket = mergedStats[algoKey];
					bucket.uses += 1;
					const auc = typeof exp.oof?.auc === "number" ? exp.oof.auc : null;
					const ks = typeof exp.oof?.ks === "number" ? exp.oof.ks : null;
					if (auc !== null && (bucket.best_cv_auc === null || auc > bucket.best_cv_auc)) {
						bucket.best_cv_auc = auc;
					}
					if (ks !== null && (bucket.best_cv_ks === null || ks > bucket.best_cv_ks)) {
						bucket.best_cv_ks = ks;
					}
					bucket.experiments.unshift({
						source: exp.kind === "FORMAL" ? "v2:正式" : "v2:探索",
						project_name: c.caseId,
						run_id: exp.experiment_id,
						experiment_id: exp.name || exp.experiment_id,
						algorithm: algoKey,
						cv_auc: auc,
						cv_ks: ks,
						n_features: exp.feature_count ?? null,
						date: String(exp.created_at || "").slice(0, 10),
					});
					if (bucket.experiments.length > 20) bucket.experiments.length = 20;
				}
			} catch {
				// skip broken case
			}
		}

		const familyMap = new Map<string, { family: string; total: number; ready: number }>();
		const algorithms = (base.algorithms || []).map((card: any) => {
			const fam = String(card.family || "other");
			const cur = familyMap.get(fam) || { family: fam, total: 0, ready: 0 };
			cur.total += 1;
			if (card.availability?.status === "READY") cur.ready += 1;
			familyMap.set(fam, cur);

			const st = mergedStats[String(card.name || "").toUpperCase()] || {
				uses: 0,
				best_cv_auc: null,
				best_cv_ks: null,
				experiments: [],
			};
			return {
				...card,
				usage: st,
			};
		});

		return {
			available: Boolean(base.available),
			count: algorithms.length,
			ready_count: Number(base.ready_count || 0),
			implemented_count: Number(base.implemented_count || 0),
			families: Array.from(familyMap.values()),
			algorithms,
		};
	}

	// ---- 3. Sample Library -----------------------------------------------
	async getSamples() {
		const v1Notes = this.loadV1SampleNotes();
		const catalog = this.config.presets.map((p) => {
			let fileSize = 0;
			try {
				fileSize = fs.statSync(p.datasetPath).size;
			} catch {
				fileSize = 0;
			}
			const fileName = path.basename(p.datasetPath);
			const matchedNote =
				v1Notes.get(fileName.toLowerCase()) ||
				(p.id === "skd-real" ? v1Notes.get("kq-tax-2024") : null);
			return {
				id: p.id,
				name: p.name,
				description: p.description,
				defaultGoal: p.defaultGoal,
				segment: p.segment || matchedNote?.seg || "风控宽表",
				purpose: p.purpose || matchedNote?.purpose || "评分卡建模",
				rowsHint: p.rowsHint ?? null,
				colsHint: p.colsHint ?? null,
				source: p.source || "本地样例",
				tags: p.tags || matchedNote?.tags || [],
				fileName,
				datasetPath: p.datasetPath,
				dictionaryPath: p.dictionaryPath || null,
				format: fileName.toLowerCase().endsWith(".csv.gz")
					? "CSV.GZ"
					: path.extname(fileName).replace(".", "").toUpperCase(),
				fileSize,
				hasDictionary: Boolean(p.dictionaryPath),
				dictionaryName: p.dictionaryPath ? path.basename(p.dictionaryPath) : null,
				hasScoringSample: Boolean(p.scoringSamplePath),
				notes: matchedNote?.notes || null,
				sourcesDetail: Array.isArray(matchedNote?.source) ? matchedNote.source : null,
			};
		});

		const projects = this.caseService.listCases().map((c) => {
			const detail = this.caseService.getCaseDetail(c.caseId);
			return {
				caseId: c.caseId,
				goal: c.goal,
				phase: c.phase,
				createdAt: c.createdAt,
				hasDataset: c.hasDataset,
				datasetName: detail.dataFiles.dataset?.name || null,
				datasetSize: detail.dataFiles.dataset?.size || 0,
				datasetSha: detail.dataFiles.dataset?.sha256 || "",
				hasDictionary: c.hasDictionary,
				dictionaryName: detail.dataFiles.dictionary?.name || null,
				rawFileCount: c.rawFileCount,
				rows: detail.auditSummary?.rows ?? null,
				columnCount: detail.auditSummary?.columnCount ?? null,
				splitLocked: c.splitLocked,
				validated: c.validated,
			};
		});

		const historical = (await this.getProjects()).items.filter((p) => p.source === "v1");
		return {
			catalog,
			projects,
			historical,
			counts: {
				catalog: catalog.length,
				projectsTotal: projects.length,
				projectsWithData: projects.filter((p) => p.hasDataset).length,
				historical: historical.length,
			},
		};
	}

	// ---- 4. Model Results ------------------------------------------------
	async getResults() {
		const v2Items: any[] = [];
		for (const c of this.caseService.listCases()) {
			try {
				const d = this.caseService.getCaseDetail(c.caseId);
				const hasAnyResult =
					(d.experiments?.length || 0) > 0 ||
					(d.research?.runs?.length || 0) > 0 ||
					Boolean(d.validation) ||
					Boolean(d.delivery?.hasBundle);
				if (!hasAnyResult) continue;

				const formal = (d.experiments || []).filter((e: any) => e.kind === "FORMAL");
				const exploratory = (d.experiments || []).filter((e: any) => e.kind === "EXPLORATORY");
				const sortedFormal = [...formal].sort((a, b) => (b.oof?.auc ?? -1) - (a.oof?.auc ?? -1));
				const sortedExp = [...exploratory].sort((a, b) => (b.oof?.auc ?? -1) - (a.oof?.auc ?? -1));
				const selectedId = d.validation?.model?.model_id || d.snapshot.selectedModelId;
				const best = selectedId
					? (d.experiments || []).find((e: any) => e.model_id === selectedId) || null
					: sortedFormal[0] || sortedExp[0] || null;
				const valMetrics = d.validation?.metrics || d.validation?.holdout_metrics || null;
				const savedPsi = d.validation?.stability?.pd_psi ?? d.validation?.stability?.detail?.pd_psi ?? d.validation?.psi?.score_psi ?? d.validation?.stability?.score_psi;
				const valPsi = typeof savedPsi === "number" ? savedPsi : savedPsi?.psi ?? null;

				v2Items.push({
					source: "v2",
					caseId: c.caseId,
					goal: c.goal,
					phase: c.phase,
					datasetName: d.dataFiles.dataset?.name || null,
					selectedModelId: d.snapshot.selectedModelId,
					validatedModelId: selectedId,
					primaryAlgorithm: d.validation?.model?.algorithm || best?.algorithm || "—",
					formalCount: formal.length,
					exploratoryCount: exploratory.length,
					bestOofAuc: best?.oof?.auc ?? null,
					bestOofKs: best?.oof?.ks ?? null,
					valAuc: valMetrics?.auc ?? null,
					valKs: valMetrics?.ks ?? null,
					valSampleCount: valMetrics?.sample_count ?? null,
					valPsi,
					featureCount: best?.feature_count ?? d.planSummary?.featureCount ?? null,
					validated: d.snapshot.validated,
					models: (d.currentModels || []).map(currentModelSummary),
					featureLabels: d.featureLabels || {},
					research: d.research ? { championRunId: d.research.championRunId, runCount: d.research.runs.length } : null,
					resultWarnings: d.resultWarnings || [],
					hasBundle: Boolean(d.delivery?.hasBundle),
					bundleUrl: d.delivery?.bundleUrl || null,
					hasReport: Boolean(d.delivery?.reportMarkdown),
					reportMarkdown: d.delivery?.reportMarkdown || null,
					experiments: (d.experiments || []).filter((e: any) => !e.family),
					scoringFiles: d.scoringFiles || [],
					createdAt: c.createdAt,
				});
			} catch {
				// skip broken case
			}
		}

		let v1Items: any[] = [];
		if (this.bridge) {
			try {
				const res = await this.bridge.call("v1_results");
				v1Items = Array.isArray(res?.items) ? res.items : [];
			} catch {
				v1Items = [];
			}
		}

		return {
			v2: v2Items,
			v1: v1Items,
			counts: {
				v2: v2Items.length,
				v1: v1Items.length,
				total: v2Items.length + v1Items.length,
			},
		};
	}

	async getV1ResultReport(store: string, runId: string, revision = "") {
		if (!store || !runId) throw new CaseServiceError(400, "缺少 store 或 runId 参数");
		if (!this.bridge) throw new CaseServiceError(404, "未启用 v1 历史资产库");
		return this.bridge.call("v1_result_report", { store, runId, revision });
	}

	async getV1ResultDetail(store: string, runId: string, revision: string) {
		if (!store || !runId || !revision) throw new CaseServiceError(400, "缺少归档模型版本");
		if (!this.bridge) throw new CaseServiceError(404, "未启用历史资产库");
		return this.bridge.call("v1_result_detail", { store, runId, revision });
	}

	// ---- 5. Knowledge & Experience Library -------------------------------
	async getKbTaxonomy() {
		if (!this.bridge) return { topics: [], subtopics: [], natures: [], domains: [] };
		return this.bridge.call("kb_taxonomy");
	}

	async listKbPackages(params: {
		topic?: string;
		subtopic?: string;
		nature?: string;
		domain?: string;
		q?: string;
		limit?: number;
		offset?: number;
	}) {
		if (!this.bridge) {
			return {
				available: false,
				items: [],
				total: 0,
				facets: { topics: [], subtopics: [], natures: [], domains: [] },
			};
		}
		return this.bridge.call("kb_packages", params);
	}

	async getKbPackageDetail(id: string) {
		if (!id.trim()) throw new CaseServiceError(400, "缺少知识包 ID");
		if (!this.bridge) throw new CaseServiceError(404, "知识库不可用");
		return this.bridge.call("kb_package_detail", { id: id.trim() });
	}

	async getKbRecordDetail(id: string) {
		if (!id.trim()) throw new CaseServiceError(400, "缺少知识记录 ID");
		if (!this.bridge) throw new CaseServiceError(404, "知识库不可用");
		return this.bridge.call("kb_record_detail", { id: id.trim() });
	}

	async listKbDocs(params: { q?: string; category?: string }) {
		if (!this.bridge) return { total: 0, global_total: 0, categories: [], items: [] };
		return this.bridge.call("kb_docs", params);
	}

	async getKbDocDetail(relPath: string) {
		if (!relPath.trim()) throw new CaseServiceError(400, "缺少文档路径");
		if (!this.bridge) throw new CaseServiceError(404, "文档库不可用");
		return this.bridge.call("kb_doc_detail", { path: relPath.trim() });
	}

	async listExperienceCards(params: { status?: string; q?: string }) {
		if (!this.bridge) return { total: 0, items: [] };
		return this.bridge.call("experience_cards", params);
	}

	dispose(): void {
		this.bridge?.dispose();
	}
}
