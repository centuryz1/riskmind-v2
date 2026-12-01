import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { assertMutableProject, ProjectStorageError, projectPath, readJson } from "./project-storage.ts";

export type ExperimentKind = "anchor" | "diagnostic" | "ablation" | "falsification";
export type ControlAxis = "data" | "split" | "features" | "encoding" | "model" | "eval_protocol" | "postprocess" | "composite";
export type RunDecision = "candidate" | "promoted" | "discarded" | "diagnostic_done" | "falsified" | "archived";
export type CriticVerdict = "pending" | "passed" | "warn" | "rejected";
export type AutonomyMode = "copilot" | "stage_cruise";
export type GuardrailCategory = "leakage" | "stability" | "interpretability" | "performance" | "semantic" | "custom";

export interface GuardrailRule {
	id: string;
	name: string;
	category: GuardrailCategory;
	expression?: string;
	description: string;
	source: "system" | "user" | "agent";
	active: boolean;
	addedAt: string;
}

export interface EvalProtocol {
	version: number;
	primaryMetric: string;
	secondaryMetrics: string[];
	ootLocked: boolean;
	notes: string;
	updatedAt: string;
}

export interface CriticAudit {
	verdict: CriticVerdict;
	checkedAt: string;
	singleVariableOk: boolean;
	leakageOk: boolean;
	guardrailsPassed: number;
	guardrailsTotal: number;
	guardrailFailures: string[];
	warnings: string[];
	antiPatternHits: string[];
	summary: string;
}

export interface BootstrapCi {
	metric: string;
	delta: number;
	ciLow: number;
	ciHigh: number;
	significant: boolean;
}

export interface ExperimentDiff {
	featuresAdded?: string[];
	featuresRemoved?: string[];
	paramsChanged?: Record<string, { from: unknown; to: unknown }>;
	codeNote?: string;
}

export interface ExperimentRun {
	id: string;
	title: string;
	parentId: string | null;
	kind: ExperimentKind;
	changedAxis: ControlAxis;
	changeSummary: string;
	hypothesis: string;
	evalProtocolVersion: number;
	metrics: Record<string, number | boolean | string | null>;
	deltaVsParent?: Record<string, number>;
	bootstrapCi?: BootstrapCi;
	diff?: ExperimentDiff;
	artifactPaths?: string[];
	chartFilenames?: string[];
	critic: CriticAudit;
	decision: RunDecision;
	decisionReason?: string;
	createdAt: string;
}

export interface ResearchBelief {
	id: string;
	kind: "verified" | "anti_pattern" | "open_anomaly";
	title: string;
	detail: string;
	evidenceRunIds: string[];
	code?: string;
	status: "active" | "resolved" | "superseded";
	createdAt: string;
}

export interface ExperimentProposal {
	id: string;
	title: string;
	parentId: string | null;
	kind: ExperimentKind;
	changedAxis: ControlAxis;
	changeSummary: string;
	hypothesis: string;
	estimatedMinutes?: number;
	recommended?: boolean;
	selected: boolean;
	status: "pending" | "accepted" | "rejected" | "completed";
}

export interface ProposalBatch {
	id: string;
	summary: string;
	proposals: ExperimentProposal[];
	status: "pending" | "submitted" | "dismissed";
	userNote?: string;
	createdAt: string;
	submittedAt?: string;
	submissionId?: string;
}

export interface ProposalSubmissionReceipt {
	batchId: string;
	submissionId: string;
	previous: ProposalBatch;
	submitted: ProposalBatch;
}

export interface ResearchState {
	schemaVersion: 1;
	autonomyMode: AutonomyMode;
	championRunId: string | null;
	evalProtocol: EvalProtocol;
	guardrails: GuardrailRule[];
	runs: ExperimentRun[];
	beliefs: ResearchBelief[];
	proposalBatches: ProposalBatch[];
	updatedAt: string;
}

export interface BuiltinAntiPattern {
	code: string;
	title: string;
	consequence: string;
	rule: string;
}

export interface CriticFlags {
	entityOverlap?: number;
	timeLeakage?: boolean;
	inFoldReselection?: boolean;
	ootUsedForTuning?: boolean;
	pureBadSlices?: number;
	antiPatternHits?: string[];
	preserveLeakageFailure?: boolean;
}

export const BUILTIN_ANTI_PATTERNS: BuiltinAntiPattern[] = [
	{
		code: "AP-01",
		title: "筛选前就用全量 VIF 一刀切剔除特征",
		consequence: "容易误删同时与多个字段相关的核心特征，导致 AUC 明显下降（约 0.008+）",
		rule: "先在全量特征中做 L1 正向初筛，再按标准化贡献排序去重，最后在精简后的子集里检查 VIF",
	},
	{
		code: "AP-02",
		title: "保留受业务制度或口径调整影响的失效字段（如作废/红冲）",
		consequence: "跨时间分布剧烈波动，导致模型和单特征 PSI 显著升高",
		rule: "清洗阶段提前排除受历史制度或口径变更影响的失效字段",
	},
	{
		code: "AP-03",
		title: "放宽训练期跨时间与跨客群的 PSI 稳定性过滤",
		consequence: "个别切片看似略有提升，但主力客群和跨期验证效果整体变差",
		rule: "保持跨时间与跨客群的 PSI 双重稳定性过滤条件",
	},
	{
		code: "AP-04",
		title: "分箱过细（超过 6 箱或单箱占比低于 3%）",
		consequence: "开发集指标虚高，在时间外样本上反而容易过拟合掉点",
		rule: "评分卡控制适度分箱粒度（不超过 5 箱，单箱占比不低于 5%）",
	},
	{
		code: "AP-05",
		title: "把孤立的远期单月字段直接放入模型",
		consequence: "业务上不好解释，容易受季节或节假日波动影响，泛化能力差",
		rule: "单月字段只用于计算平滑趋势、斜率或回撤等衍生特征，不直接入模",
	},
	{
		code: "AP-06",
		title: "缺乏真实数据时使用违背业务直觉的替代指标",
		consequence: "出现“盈利越高反而风险越大”等反转现象，上线或跨期表现大幅下滑",
		rule: "替代指标必须确认业务方向与真实风险逻辑一致，方向相反的一律剔除",
	},
	{
		code: "AP-07",
		title: "未确认样本偏差前盲目对大机构样本降权",
		consequence: "会放大小样本机构的随机波动，导致各机构平均表现下降",
		rule: "未经对比实验验证前，不对自然样本分布强行加权或降权",
	},
	{
		code: "AP-08",
		title: "保留零好样本的纯坏样本异常切片",
		consequence: "少量纯坏异常切片就会拉低交叉验证分数，并导致评分基准偏差",
		rule: "按机构、渠道和时间窗口排查纯坏样本切片，确认异常后记录并剔除",
	},
	{
		code: "AP-09",
		title: "把样本极少或表现期未成熟的近期数据并入 OOT 评估",
		consequence: "会稀释主要评估指标，引入样本结构偏差",
		rule: "样本不足或表现期尚未成熟的近期数据，单独作为参考对照展示",
	},
	{
		code: "AP-10",
		title: "用全量样本选好的固定特征直接跑交叉验证（M1 陷阱）",
		consequence: "折间存在信息泄露，导致开发期 AUC 虚高（约 +0.006），误导方案选择",
		rule: "交叉验证每一折内部都要重新完成分箱、稳定性过滤、特征筛选与建模",
	},
];

const DEFAULT_GUARDRAILS: Omit<GuardrailRule, "addedAt">[] = [
	{
		id: "gr-mono",
		name: "分箱严格单调",
		category: "interpretability",
		expression: "non_monotonic_count == 0",
		description: "数值特征分箱后的违约率须单调递增或递减，避免锯齿状过拟合",
		source: "system",
		active: true,
	},
	{
		id: "gr-neg-coef",
		name: "无负系数",
		category: "interpretability",
		expression: "neg_coef_count == 0",
		description: "逻辑回归系数须与 WOE 风险方向一致，避免业务解释反转",
		source: "system",
		active: true,
	},
	{
		id: "gr-vif",
		name: "共线性控制 (VIF ≤ 5)",
		category: "stability",
		expression: "max_vif <= 5",
		description: "入模特征最大 VIF 不超过 5.0，防止强相关特征互相抵消",
		source: "system",
		active: true,
	},
	{
		id: "gr-psi",
		name: "特征稳定性 (PSI < 0.10)",
		category: "stability",
		expression: "max_feature_psi < 0.1",
		description: "入模特征跨期最大 PSI 须小于 0.10",
		source: "system",
		active: true,
	},
	{
		id: "gr-gap",
		name: "防过拟合 (训练与验证差 ≤ 0.05)",
		category: "performance",
		expression: "train_val_gap <= 0.05",
		description: "训练集与验证集的区分度差距须控制在 0.05 以内",
		source: "system",
		active: true,
	},
];

function nowIso(): string {
	return new Date().toISOString();
}

function defaultState(): ResearchState {
	const ts = nowIso();
	return {
		schemaVersion: 1,
		autonomyMode: "copilot",
		championRunId: null,
		evalProtocol: {
			version: 1,
			primaryMetric: "oof_auc",
			secondaryMetrics: ["oof_ks", "group_auc", "top10_lift", "train_val_gap", "worst_slice_ks"],
			ootLocked: true,
			notes: "开发期使用实体级零重叠交叉验证与时间切片评估；独立 OOT 默认锁定待收敛后开启。",
			updatedAt: ts,
		},
		guardrails: DEFAULT_GUARDRAILS.map((g) => ({ ...g, addedAt: ts })),
		runs: [],
		beliefs: [],
		proposalBatches: [],
		updatedAt: ts,
	};
}

const VALID_KINDS = new Set<ExperimentKind>(["anchor", "diagnostic", "ablation", "falsification"]);
const VALID_AXES = new Set<ControlAxis>(["data", "split", "features", "encoding", "model", "eval_protocol", "postprocess", "composite"]);

function slugifyId(prefix: string): string {
	return `${prefix}-${randomUUID().slice(0, 8)}`;
}

export function evaluateGuardrailExpression(
	expression: string,
	metrics: Record<string, number | boolean | string | null>,
): { evaluated: boolean; passed: boolean; actual?: number } {
	const m = /^\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*(==|!=|<=|<|>=|>)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(expression);
	if (!m) return { evaluated: false, passed: true };
	const [, key, op, numStr] = m;
	const raw = metrics[key];
	if (typeof raw !== "number" || !Number.isFinite(raw)) {
		return { evaluated: false, passed: true };
	}
	const rhs = Number(numStr);
	let passed = true;
	switch (op) {
		case "==":
			passed = Math.abs(raw - rhs) <= 1e-12;
			break;
		case "!=":
			passed = Math.abs(raw - rhs) > 1e-12;
			break;
		case "<=":
			passed = raw <= rhs + 1e-12;
			break;
		case "<":
			passed = raw < rhs;
			break;
		case ">=":
			passed = raw >= rhs - 1e-12;
			break;
		case ">":
			passed = raw > rhs;
			break;
	}
	return { evaluated: true, passed, actual: raw };
}

export function computeDeltaMetrics(
	metrics: Record<string, number | boolean | string | null>,
	parentMetrics?: Record<string, number | boolean | string | null>,
): Record<string, number> | undefined {
	if (!parentMetrics) return undefined;
	const delta: Record<string, number> = {};
	for (const [k, v] of Object.entries(metrics)) {
		const pv = parentMetrics[k];
		if (typeof v === "number" && Number.isFinite(v) && typeof pv === "number" && Number.isFinite(pv)) {
			delta[k] = Number((v - pv).toFixed(6));
		}
	}
	return Object.keys(delta).length ? delta : undefined;
}

export function runCriticAudit(
	run: Pick<
		ExperimentRun,
		"id" | "kind" | "changedAxis" | "evalProtocolVersion" | "metrics" | "deltaVsParent" | "bootstrapCi"
	>,
	parent: ExperimentRun | null,
	state: ResearchState,
	flags: CriticFlags = {},
): CriticAudit {
	const warnings: string[] = [];
	const guardrailFailures: string[] = [];
	const antiPatternHits = new Set<string>(flags.antiPatternHits || []);

	const singleVariableOk = run.changedAxis !== "composite";
	if (!singleVariableOk) {
		warnings.push("同时调整了多项条件（composite），难以判断具体哪一项起作用，建议拆分验证");
	}

	let leakageOk = true;
	const entityOverlap = flags.entityOverlap ?? (typeof run.metrics.entity_overlap === "number" ? run.metrics.entity_overlap : 0);
	const timeLeakage = flags.timeLeakage ?? (run.metrics.time_leakage === true);
	const inFoldReselection = flags.inFoldReselection ?? (typeof run.metrics.in_fold_reselection === "boolean" ? run.metrics.in_fold_reselection : true);
	const ootUsedForTuning = flags.ootUsedForTuning ?? (run.metrics.oot_used_for_tuning === true);
	const pureBadSlices = flags.pureBadSlices ?? (typeof run.metrics.pure_bad_slices === "number" ? run.metrics.pure_bad_slices : 0);

	if (entityOverlap > 0) {
		leakageOk = false;
		guardrailFailures.push(`发现同一主体同时出现在训练集和验证集（${entityOverlap} 条），存在数据泄露`);
	}
	if (timeLeakage) {
		leakageOk = false;
		guardrailFailures.push("发现时间泄露（未来信息进入了训练过程或样本时间切分倒挂）");
	}
	if (inFoldReselection === false) {
		leakageOk = false;
		antiPatternHits.add("AP-10");
		guardrailFailures.push("触发 AP-10：交叉验证折内未重新做特征筛选和分箱，开发指标存在虚高");
	}
	if (ootUsedForTuning) {
		leakageOk = false;
		guardrailFailures.push("开发调参阶段使用了时间外样本（OOT），影响了最终验证的客观性");
	}
	if (flags.preserveLeakageFailure && leakageOk) {
		leakageOk = false;
		guardrailFailures.push("存在未解决的数据或流程泄露风险");
	}
	if (pureBadSlices > 0) {
		antiPatternHits.add("AP-08");
		warnings.push(`注意 AP-08：数据中仍有 ${pureBadSlices} 个纯坏样本异常切片`);
	}
	if (typeof run.metrics.bins === "number" && run.metrics.bins > 6) {
		antiPatternHits.add("AP-04");
		warnings.push(`注意 AP-04：分箱数（${run.metrics.bins} 箱）偏多，容易过拟合`);
	}

	const activeRules = state.guardrails.filter((g) => g.active);
	let guardrailsTotal = 0;
	let guardrailsPassed = 0;
	for (const rule of activeRules) {
		if (!rule.expression) continue;
		const res = evaluateGuardrailExpression(rule.expression, run.metrics);
		if (!res.evaluated) continue;
		guardrailsTotal++;
		if (res.passed) {
			guardrailsPassed++;
		} else {
			if (run.kind === "diagnostic") {
				warnings.push(`未满足「${rule.name}」（实测 ${res.actual}）`);
			} else {
				guardrailFailures.push(`未通过「${rule.name}」: ${rule.expression}（实测 ${res.actual}）`);
			}
		}
	}

	const primaryKey = state.evalProtocol.primaryMetric;
	const primaryDelta = run.deltaVsParent?.[primaryKey];
	if (run.bootstrapCi && run.bootstrapCi.significant === false && typeof primaryDelta === "number" && primaryDelta > 0) {
		warnings.push(`主指标 ${primaryKey} 仅微增 ${primaryDelta >= 0 ? "+" : ""}${primaryDelta.toFixed(4)}，未通过 95% Bootstrap 显著性检验（可能属于正常波动）`);
	}

	if (parent && run.evalProtocolVersion !== parent.evalProtocolVersion) {
		warnings.push(`评估口径已更新（v${parent.evalProtocolVersion} → v${run.evalProtocolVersion}），请确认指标可比性`);
	}

	if (typeof primaryDelta === "number" && primaryDelta > 0.0005 && run.deltaVsParent) {
		const groupDelta = run.deltaVsParent.group_auc ?? run.deltaVsParent.bank_auc;
		const worstSliceDelta = run.deltaVsParent.worst_slice_ks;
		if ((typeof groupDelta === "number" && groupDelta < -0.003) || (typeof worstSliceDelta === "number" && worstSliceDelta < -0.005)) {
			warnings.push("主指标小幅上升，但分组表现或最差时间切片明显下滑，存在“拆东墙补西墙”风险");
		}
		const gapDelta = run.deltaVsParent.train_val_gap;
		if (typeof gapDelta === "number" && gapDelta > 0.015) {
			warnings.push(`训练与验证指标差距扩大 +${gapDelta.toFixed(4)}，过拟合风险上升`);
		}
	}

	let verdict: CriticVerdict = "passed";
	if (!leakageOk || guardrailFailures.length > 0) {
		verdict = "rejected";
	} else if (warnings.length > 0 || antiPatternHits.size > 0) {
		verdict = "warn";
	}

	const summaryParts: string[] = [];
	if (!leakageOk) summaryParts.push("防泄露拦截");
	else if (guardrailFailures.length) summaryParts.push(`${guardrailFailures.length} 项标准未通过`);
	else if (warnings.length) summaryParts.push(`已通过，有 ${warnings.length} 项提醒`);
	else summaryParts.push("校验全部通过");

	return {
		verdict,
		checkedAt: nowIso(),
		singleVariableOk,
		leakageOk,
		guardrailsPassed,
		guardrailsTotal,
		guardrailFailures,
		warnings,
		antiPatternHits: [...antiPatternHits],
		summary: summaryParts.join("；"),
	};
}

export interface RecordExperimentInput {
	id?: string;
	title: string;
	parentId?: string | null;
	kind: ExperimentKind;
	changedAxis: ControlAxis;
	changeSummary: string;
	hypothesis: string;
	metrics: Record<string, number | boolean | string | null>;
	bootstrapCi?: BootstrapCi;
	diff?: ExperimentDiff;
	artifactPaths?: string[];
	chartFilenames?: string[];
	flags?: CriticFlags;
	autoPromote?: boolean;
}

export class ResearchStateStore {
	private readonly caseRoot: string;
	private readonly filePath: string;

	constructor(caseRoot: string) {
		this.caseRoot = caseRoot;
		this.filePath = projectPath(caseRoot, "runtime/research-state.json");
	}

	hasState(): boolean {
		return fs.existsSync(this.filePath);
	}

	read(): ResearchState {
		if (!fs.existsSync(this.filePath)) {
			return defaultState();
		}
		const raw = readJson(this.filePath) as Partial<ResearchState> | null;
		if (!raw || raw.schemaVersion !== 1) {
			throw new ProjectStorageError(500, "无法解析项目研究状态 runtime/research-state.json");
		}
		const base = defaultState();
		return {
			...base,
			...raw,
			evalProtocol: { ...base.evalProtocol, ...raw.evalProtocol, ootLocked: raw.evalProtocol?.ootLocked !== false },
			guardrails: Array.isArray(raw.guardrails) ? raw.guardrails : base.guardrails,
			runs: Array.isArray(raw.runs) ? raw.runs : [],
			beliefs: Array.isArray(raw.beliefs) ? raw.beliefs : [],
			proposalBatches: Array.isArray(raw.proposalBatches) ? raw.proposalBatches : [],
		};
	}

	private write(state: ResearchState): ResearchState {
		assertMutableProject(this.caseRoot);
		state.updatedAt = nowIso();
		fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
		const temp = `${this.filePath}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temp, JSON.stringify(state, null, 2) + "\n", "utf8");
			fs.renameSync(temp, this.filePath);
		} finally {
			if (fs.existsSync(temp)) fs.unlinkSync(temp);
		}
		return state;
	}

	private nextRunId(state: ResearchState, kind: ExperimentKind): string {
		const prefix = kind === "diagnostic" ? "D" : kind === "falsification" ? "F" : "EXP";
		const existing = new Set(state.runs.map((r) => r.id));
		let idx = 1;
		for (;;) {
			const candidate = `${prefix}${String(idx).padStart(2, "0")}`;
			if (!existing.has(candidate)) return candidate;
			idx++;
		}
	}

	recordRun(input: RecordExperimentInput): { state: ResearchState; run: ExperimentRun } {
		assertMutableProject(this.caseRoot);
		if (!VALID_KINDS.has(input.kind)) throw new ProjectStorageError(400, `无效的实验类型: ${input.kind}`);
		if (!VALID_AXES.has(input.changedAxis)) throw new ProjectStorageError(400, `无效的控制变量轴: ${input.changedAxis}`);
		if (!input.title?.trim() || !input.changeSummary?.trim() || !input.hypothesis?.trim()) {
			throw new ProjectStorageError(400, "实验登记必须包含标题、变量改动说明与验证假设");
		}

		const state = this.read();
		const artifactPaths = [...new Set(input.artifactPaths?.map((file) => this.runArtifact(file)))];
		const chartFilenames = [...new Set(input.chartFilenames?.map((name) => {
			if (name !== path.posix.basename(name) || name !== path.win32.basename(name) || !/\.(?:png|jpe?g|webp)$/i.test(name)) {
				throw new ProjectStorageError(400, `无效的实验图表文件名: ${name}`);
			}
			this.runArtifact(`scratch/charts/${name}`);
			return name;
		}))];
		const id = input.id?.trim() || this.nextRunId(state, input.kind);
		if (state.runs.some((r) => r.id === id)) {
			throw new ProjectStorageError(409, `实验编号已存在: ${id}`);
		}
		const suppliedParentId = input.parentId?.trim() ?? input.parentId;
		const resolvedParentId = suppliedParentId === undefined ? state.championRunId
			: suppliedParentId === "null" && !state.runs.some((run) => run.id === suppliedParentId) ? null
			: suppliedParentId;
		const parent = resolvedParentId ? state.runs.find((r) => r.id === resolvedParentId) || null : null;
		if (resolvedParentId && !parent) {
			throw new ProjectStorageError(404, `指定的父实验节点不存在: ${resolvedParentId}`);
		}

		const metrics = { ...(input.metrics || {}) };
		const deltaVsParent = computeDeltaMetrics(metrics, parent?.metrics);
		const draftRun: ExperimentRun = {
			id,
			title: input.title.trim(),
			parentId: parent ? parent.id : null,
			kind: input.kind,
			changedAxis: input.changedAxis,
			changeSummary: input.changeSummary.trim(),
			hypothesis: input.hypothesis.trim(),
			evalProtocolVersion: state.evalProtocol.version,
			metrics,
			...(deltaVsParent ? { deltaVsParent } : {}),
			...(input.bootstrapCi ? { bootstrapCi: input.bootstrapCi } : {}),
			...(input.diff ? { diff: input.diff } : {}),
			...(artifactPaths.length ? { artifactPaths } : {}),
			...(chartFilenames.length ? { chartFilenames } : {}),
			critic: {
				verdict: "pending",
				checkedAt: nowIso(),
				singleVariableOk: true,
				leakageOk: true,
				guardrailsPassed: 0,
				guardrailsTotal: 0,
				guardrailFailures: [],
				warnings: [],
				antiPatternHits: [],
				summary: "",
			},
			decision: input.kind === "diagnostic" ? "diagnostic_done" : "candidate",
			createdAt: nowIso(),
		};
		draftRun.critic = runCriticAudit(draftRun, parent, state, input.flags);

		if (
			draftRun.critic.leakageOk &&
			draftRun.kind === "anchor" &&
			!state.championRunId &&
			draftRun.critic.verdict !== "rejected"
		) {
			draftRun.decision = "promoted";
			draftRun.decisionReason = "首版基线自动设为当前采用模型";
			state.championRunId = draftRun.id;
		} else if (input.autoPromote && draftRun.critic.verdict !== "rejected" && draftRun.kind !== "diagnostic") {
			if (state.championRunId) {
				const prev = state.runs.find((r) => r.id === state.championRunId);
				if (prev && prev.decision === "promoted") prev.decision = "archived";
			}
			draftRun.decision = "promoted";
			draftRun.decisionReason = "通过各项验收标准，设为当前采用模型";
			state.championRunId = draftRun.id;
		}

		state.runs.push(draftRun);
		this.write(state);
		return { state, run: draftRun };
	}

	promoteRun(runId: string, reason?: string, force = false): { state: ResearchState; run: ExperimentRun } {
		assertMutableProject(this.caseRoot);
		if (typeof force !== "boolean") throw new ProjectStorageError(400, "force 必须是布尔值");
		const state = this.read();
		const target = state.runs.find((r) => r.id === runId);
		if (!target) throw new ProjectStorageError(404, `实验不存在: ${runId}`);
		if (!target.critic.leakageOk) {
			throw new ProjectStorageError(409, `版本 ${runId} 存在防泄露拦截，不能设为采用模型`);
		}
		if (target.critic.verdict === "rejected" && !force) {
			throw new ProjectStorageError(409, `版本 ${runId} 未通过验收标准（${target.critic.guardrailFailures.join("；")}），如需强制晋升请手动确认`);
		}
		if (target.kind === "diagnostic") {
			throw new ProjectStorageError(400, "原因分析记录不能作为模型版本采用");
		}
		if (state.championRunId && state.championRunId !== target.id) {
			const prev = state.runs.find((r) => r.id === state.championRunId);
			if (prev && prev.decision === "promoted") prev.decision = "archived";
		}
		target.decision = "promoted";
		target.decisionReason = reason?.trim() || "经对比确认，设为当前采用模型";
		state.championRunId = target.id;
		this.write(state);
		return { state, run: target };
	}

	discardRun(
		runId: string,
		reason: string,
		recordBelief?: { title?: string; kind?: "anti_pattern" | "verified"; code?: string },
	): { state: ResearchState; run: ExperimentRun } {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const target = state.runs.find((r) => r.id === runId);
		if (!target) throw new ProjectStorageError(404, `实验不存在: ${runId}`);
		const cleanReason = reason?.trim() || "效果未达预期或破坏稳定性";
		if (state.championRunId === target.id) {
			const fallback = [...state.runs].reverse().find((r) => r.id !== target.id && r.decision === "archived");
			if (fallback) {
				fallback.decision = "promoted";
				state.championRunId = fallback.id;
			} else {
				state.championRunId = null;
			}
		}
		target.decision = target.kind === "falsification" ? "falsified" : "discarded";
		target.decisionReason = cleanReason;
		if (recordBelief) {
			state.beliefs.push({
				id: slugifyId("bel"),
				kind: recordBelief.kind || "anti_pattern",
				title: recordBelief.title?.trim() || `${target.id} 证伪结论：${target.title}`,
				detail: cleanReason,
				evidenceRunIds: [target.id],
				...(recordBelief.code ? { code: recordBelief.code } : {}),
				status: "active",
				createdAt: nowIso(),
			});
		}
		this.write(state);
		return { state, run: target };
	}

	private reauditAll(state: ResearchState): void {
		const byId = new Map(state.runs.map((r) => [r.id, r]));
		for (const run of state.runs) {
			const parent = run.parentId ? byId.get(run.parentId) || null : null;
			run.critic = runCriticAudit(run, parent, state, {
				antiPatternHits: run.critic.antiPatternHits,
				preserveLeakageFailure: !run.critic.leakageOk,
			});
		}
	}

	addGuardrail(input: {
		id?: string;
		name: string;
		category?: GuardrailCategory;
		expression?: string;
		description?: string;
		source?: "system" | "user" | "agent";
	}): { state: ResearchState; rule: GuardrailRule } {
		assertMutableProject(this.caseRoot);
		if (!input.name?.trim()) throw new ProjectStorageError(400, "红线名称不能为空");
		const state = this.read();
		const rule: GuardrailRule = {
			id: input.id?.trim() || slugifyId("gr"),
			name: input.name.trim(),
			category: input.category || "custom",
			...(input.expression?.trim() ? { expression: input.expression.trim() } : {}),
			description: input.description?.trim() || input.name.trim(),
			source: input.source || "user",
			active: true,
			addedAt: nowIso(),
		};
		state.guardrails.push(rule);
		this.reauditAll(state);
		this.write(state);
		return { state, rule };
	}

	toggleGuardrail(ruleId: string, active: boolean): ResearchState {
		assertMutableProject(this.caseRoot);
		if (typeof active !== "boolean") throw new ProjectStorageError(400, "active 必须是布尔值");
		const state = this.read();
		const rule = state.guardrails.find((g) => g.id === ruleId);
		if (!rule) throw new ProjectStorageError(404, `红线规则不存在: ${ruleId}`);
		rule.active = Boolean(active);
		this.reauditAll(state);
		return this.write(state);
	}

	removeGuardrail(ruleId: string): ResearchState {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const before = state.guardrails.length;
		state.guardrails = state.guardrails.filter((g) => g.id !== ruleId);
		if (state.guardrails.length === before) throw new ProjectStorageError(404, `红线规则不存在: ${ruleId}`);
		this.reauditAll(state);
		return this.write(state);
	}

	updateEvalProtocol(patch: Partial<Pick<EvalProtocol, "primaryMetric" | "secondaryMetrics" | "notes">>): ResearchState {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		state.evalProtocol = {
			...state.evalProtocol,
			...(patch.primaryMetric ? { primaryMetric: patch.primaryMetric } : {}),
			...(Array.isArray(patch.secondaryMetrics) ? { secondaryMetrics: patch.secondaryMetrics } : {}),
			...(patch.notes !== undefined ? { notes: patch.notes } : {}),
			version: state.evalProtocol.version + 1,
			updatedAt: nowIso(),
		};
		return this.write(state);
	}

	setAutonomyMode(mode: AutonomyMode): ResearchState {
		assertMutableProject(this.caseRoot);
		if (mode !== "copilot" && mode !== "stage_cruise") {
			throw new ProjectStorageError(400, `无效的巡航模式: ${mode}`);
		}
		const state = this.read();
		state.autonomyMode = mode;
		return this.write(state);
	}

	setOotLocked(locked: boolean, reason?: string): ResearchState {
		assertMutableProject(this.caseRoot);
		if (typeof locked !== "boolean") throw new ProjectStorageError(400, "ootLocked 必须是布尔值");
		const state = this.read();
		state.evalProtocol.ootLocked = locked;
		state.evalProtocol.updatedAt = nowIso();
		if (typeof reason === "string" && reason.trim()) {
			state.evalProtocol.notes = reason.trim();
		}
		return this.write(state);
	}

	private runArtifact(rawPath: string): string {
		const relative = path.posix.normalize(rawPath.trim().replace(/\\/g, "/"));
		if (relative === "." || relative === ".." || relative.startsWith("../") || path.posix.isAbsolute(relative) || /^[a-z]:/i.test(relative)) {
			throw new ProjectStorageError(400, `实验产物需使用项目相对路径: ${rawPath}`);
		}
		const file = projectPath(this.caseRoot, relative);
		if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
			throw new ProjectStorageError(400, `实验产物尚未落盘: ${relative}。请先生成文件，或删去这个引用后重新登记。`);
		}
		return relative;
	}

	upsertBelief(input: {
		id?: string;
		kind: "verified" | "anti_pattern" | "open_anomaly";
		title: string;
		detail: string;
		evidenceRunIds?: string[];
		code?: string;
		status?: "active" | "resolved" | "superseded";
	}): { state: ResearchState; belief: ResearchBelief } {
		assertMutableProject(this.caseRoot);
		if (!input.title?.trim() || !input.detail?.trim()) throw new ProjectStorageError(400, "认知标题和详情不能为空");
		const state = this.read();
		const existing = input.id ? state.beliefs.find((b) => b.id === input.id) : undefined;
		if (existing) {
			existing.kind = input.kind;
			existing.title = input.title.trim();
			existing.detail = input.detail.trim();
			existing.evidenceRunIds = input.evidenceRunIds ?? existing.evidenceRunIds;
			if (input.code !== undefined) existing.code = input.code;
			if (input.status !== undefined) existing.status = input.status;
			this.write(state);
			return { state, belief: existing };
		}
		const belief: ResearchBelief = {
			id: input.id?.trim() || slugifyId("bel"),
			kind: input.kind,
			title: input.title.trim(),
			detail: input.detail.trim(),
			evidenceRunIds: input.evidenceRunIds || [],
			...(input.code ? { code: input.code } : {}),
			status: input.status || "active",
			createdAt: nowIso(),
		};
		state.beliefs.push(belief);
		this.write(state);
		return { state, belief };
	}

	resolveBelief(beliefId: string, status: "resolved" | "superseded" | "active" = "resolved"): ResearchState {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const belief = state.beliefs.find((b) => b.id === beliefId);
		if (!belief) throw new ProjectStorageError(404, `认知条目不存在: ${beliefId}`);
		belief.status = status;
		return this.write(state);
	}

	createProposalBatch(input: {
		summary: string;
		proposals: Array<{
			id?: string;
			title: string;
			parentId?: string | null;
			kind: ExperimentKind;
			changedAxis: ControlAxis;
			changeSummary: string;
			hypothesis: string;
			estimatedMinutes?: number;
			recommended?: boolean;
		}>;
	}): { state: ResearchState; batch: ProposalBatch } {
		assertMutableProject(this.caseRoot);
		if (!input.summary?.trim() || !Array.isArray(input.proposals) || input.proposals.length < 1 || input.proposals.length > 6) {
			throw new ProjectStorageError(400, "提案批次必须包含摘要与 1–6 条待选方案");
		}
		const state = this.read();
		for (const pending of state.proposalBatches.filter((b) => b.status === "pending")) {
			pending.status = "dismissed";
		}
		const batch: ProposalBatch = {
			id: slugifyId("prop"),
			summary: input.summary.trim(),
			proposals: input.proposals.map((p, index) => {
				if (!VALID_KINDS.has(p.kind) || !VALID_AXES.has(p.changedAxis)) {
					throw new ProjectStorageError(400, `提案 #${index + 1} 类型或变量轴无效`);
				}
				return {
					id: p.id?.trim() || `opt-${index + 1}`,
					title: p.title.trim(),
					parentId: p.parentId === undefined ? state.championRunId : p.parentId,
					kind: p.kind,
					changedAxis: p.changedAxis,
					changeSummary: p.changeSummary.trim(),
					hypothesis: p.hypothesis.trim(),
					...(typeof p.estimatedMinutes === "number" ? { estimatedMinutes: p.estimatedMinutes } : {}),
					recommended: Boolean(p.recommended),
					selected: Boolean(p.recommended),
					status: "pending",
				};
			}),
			status: "pending",
			createdAt: nowIso(),
		};
		state.proposalBatches.push(batch);
		this.write(state);
		return { state, batch };
	}

	submitProposalBatch(
		batchId: string,
		selectedIds: string[],
		userNote?: string,
	): { state: ResearchState; batch: ProposalBatch; instruction: string; receipt: ProposalSubmissionReceipt } {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const batch = state.proposalBatches.find((b) => b.id === batchId);
		if (!batch) throw new ProjectStorageError(404, `提案批次不存在: ${batchId}`);
		if (batch.status !== "pending") throw new ProjectStorageError(409, "该提案批次已处理，无需重复提交");
		const picked = new Set(selectedIds);
		if (picked.size === 0 && !userNote?.trim()) {
			throw new ProjectStorageError(400, "请至少勾选 1 个实验方案或填写自定义要求");
		}
		const previous = structuredClone(batch);
		for (const item of batch.proposals) {
			item.selected = picked.has(item.id);
			item.status = item.selected ? "accepted" : "rejected";
		}
		batch.status = "submitted";
		batch.userNote = userNote?.trim() || undefined;
		batch.submittedAt = nowIso();
		batch.submissionId = randomUUID();
		this.write(state);

		const selectedItems = batch.proposals.filter((p) => p.selected);
		const lines = ["我已确认本轮控制变量实验方案，请按以下选中项依次严格单变量执行，并调用 research_record_experiment 写入实验台："];
		selectedItems.forEach((p, idx) => {
			lines.push(
				`${idx + 1}. [${p.id}] ${p.title}（基于 ${p.parentId || "初始基准"}｜类型=${p.kind}｜仅改轴=${p.changedAxis}｜改动：${p.changeSummary}｜假设：${p.hypothesis}）`,
			);
		});
		if (batch.userNote) lines.push(`补充指示：${batch.userNote}`);
		return { state, batch, instruction: lines.join("\n"), receipt: {
			batchId: batch.id, submissionId: batch.submissionId, previous, submitted: structuredClone(batch),
		} };
	}

	rollbackProposalSubmission(receipt: ProposalSubmissionReceipt): ResearchState {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const index = state.proposalBatches.findIndex(batch => batch.id === receipt.batchId);
		const batch = state.proposalBatches[index];
		// Restore only the submission this request made; other writers keep their latest state.
		if (!batch || batch.submissionId !== receipt.submissionId || JSON.stringify(batch) !== JSON.stringify(receipt.submitted)) return state;
		const previous = structuredClone(receipt.previous);
		if (state.proposalBatches.slice(index + 1).length) {
			previous.status = "dismissed";
			for (const item of previous.proposals) if (item.status === "pending") item.status = "rejected";
		}
		state.proposalBatches[index] = previous;
		return this.write(state);
	}

	dismissProposalBatch(batchId: string): ResearchState {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const batch = state.proposalBatches.find((b) => b.id === batchId);
		if (!batch) throw new ProjectStorageError(404, `提案批次不存在: ${batchId}`);
		batch.status = "dismissed";
		for (const p of batch.proposals) {
			if (p.status === "pending") p.status = "rejected";
		}
		return this.write(state);
	}

	compareRuns(runIdA: string, runIdB: string) {
		const state = this.read();
		const runA = state.runs.find((r) => r.id === runIdA);
		const runB = state.runs.find((r) => r.id === runIdB);
		if (!runA || !runB) {
			throw new ProjectStorageError(404, `未找到对比实验: ${!runA ? runIdA : runIdB}`);
		}
		const keys = Array.from(new Set([...Object.keys(runA.metrics), ...Object.keys(runB.metrics)]));
		const metricDiffs = keys.map((key) => {
			const a = runA.metrics[key] ?? null;
			const b = runB.metrics[key] ?? null;
			const delta = typeof a === "number" && typeof b === "number" && Number.isFinite(a) && Number.isFinite(b)
				? Number((b - a).toFixed(6))
				: null;
			return { key, a, b, delta };
		});
		const featsA = runA.diff?.featuresAdded || [];
		const featsB = runB.diff?.featuresAdded || [];
		return {
			runA,
			runB,
			sameProtocol: runA.evalProtocolVersion === runB.evalProtocolVersion,
			metricDiffs,
			featureDiff: {
				onlyInA: featsA.filter((f) => !featsB.includes(f)),
				onlyInB: featsB.filter((f) => !featsA.includes(f)),
			},
		};
	}

	generateReviewReport(caseId: string): { reportPath: string; markdown: string } {
		assertMutableProject(this.caseRoot);
		const state = this.read();
		const champion = state.runs.find((r) => r.id === state.championRunId) || null;
		const primary = state.evalProtocol.primaryMetric;
		const lines: string[] = [
			`# 控制变量实验总账与风控评审报告（${caseId}）`,
			"",
			`> 生成时间：${nowIso()} ｜ 评估协议：v${state.evalProtocol.version}（主指标 \`${primary}\`，独立 OOT ${state.evalProtocol.ootLocked ? "已锁定保护" : "已解封"}）`,
			"",
			"## 1. 生产硬红线清单",
			"",
			"| 规则 | 类别 | 表达式 | 状态 | 说明 |",
			"| --- | --- | --- | --- | --- |",
			...state.guardrails.map((g) => `| ${g.name} | ${g.category} | \`${g.expression || "-"}\` | ${g.active ? "生效" : "停用"} | ${g.description} |`),
			"",
			"## 2. 全链路控制变量实验总账",
			"",
			"| 版本 | 父节点 | 类型 | 控制轴 | 关键改动 | 主指标 | 相对父节点 Δ | Critic 审计 | 决策 |",
			"| --- | --- | --- | --- | --- | ---: | ---: | --- | --- |",
		];

		for (const r of state.runs) {
			const val = r.metrics[primary];
			const d = r.deltaVsParent?.[primary];
			const valStr = typeof val === "number" ? val.toFixed(4) : String(val ?? "-");
			const dStr = typeof d === "number" ? `${d >= 0 ? "+" : ""}${d.toFixed(4)}` : "-";
			const isChamp = r.id === state.championRunId ? " ★" : "";
			const criticText = r.critic.verdict === "passed" ? "✓ 通过" : r.critic.verdict === "warn" ? `⚠ 告警(${r.critic.warnings.length})` : `✕ 拦截(${r.critic.guardrailFailures.length})`;
			lines.push(`| ${r.id}${isChamp} | ${r.parentId || "-"} | ${r.kind} | ${r.changedAxis} | ${r.changeSummary} | ${valStr} | ${dStr} | ${criticText} | ${r.decision} |`);
		}

		lines.push("", "## 3. 当前研究基准（Champion）", "", "实验台选择用于后续研究；冻结模型及独立 OOT 验证以模型项目回执为准。");
		if (champion) {
			lines.push(
				"",
				`- **基准编号**：\`${champion.id}\` — ${champion.title}`,
				`- **验证假设**：${champion.hypothesis}`,
				`- **Critic 体检**：${champion.critic.summary}（红线 ${champion.critic.guardrailsPassed}/${champion.critic.guardrailsTotal}）`,
				`- **核心指标**：${Object.entries(champion.metrics).map(([k, v]) => `\`${k}=${typeof v === "number" ? v.toFixed(4) : v}\``).join(" · ")}`,
			);
			if (champion.decisionReason) lines.push(`- **晋升依据**：${champion.decisionReason}`);
		} else {
			lines.push("", "- 尚未确立 Champion 基准模型。");
		}

		const verified = state.beliefs.filter((b) => b.kind === "verified");
		const antiPatterns = state.beliefs.filter((b) => b.kind === "anti_pattern");
		const anomalies = state.beliefs.filter((b) => b.kind === "open_anomaly" && b.status === "active");

		lines.push("", "## 4. 证据绑定认知与已证伪反模式");
		if (verified.length) {
			lines.push("", "### 已验证结论", ...verified.map((b) => `- **${b.title}**（证据：${b.evidenceRunIds.join(", ") || "无"}）：${b.detail}`));
		}
		if (antiPatterns.length) {
			lines.push("", "### 已证伪路线 / 避坑记录", ...antiPatterns.map((b) => `- **${b.title}**${b.code ? ` [${b.code}]` : ""}（证据：${b.evidenceRunIds.join(", ") || "无"}）：${b.detail}`));
		}
		if (anomalies.length) {
			lines.push("", "### 待解异常问题", ...anomalies.map((b) => `- **${b.title}**：${b.detail}`));
		}
		if (!verified.length && !antiPatterns.length && !anomalies.length) {
			lines.push("", "- 暂无额外认知沉淀。");
		}

		// Embed review/diagnostic charts from scratch/charts/index.json
		let embeddedCharts: { filename: string; title?: string; caption?: string; category?: string }[] = [];
		try {
			const chartIndexPath = projectPath(this.caseRoot, "scratch/charts/index.json");
			if (fs.existsSync(chartIndexPath)) {
				const rawIndex = readJson(chartIndexPath);
				if (Array.isArray(rawIndex)) {
					const available = rawIndex.filter((chart) => {
						const name = chart?.filename;
						if (typeof name !== "string" || name !== path.posix.basename(name) || name !== path.win32.basename(name) || !/\.(?:png|jpe?g|webp)$/i.test(name)) return false;
						try { this.runArtifact(`scratch/charts/${name}`); return true; } catch { return false; }
					});
					const explicitNames = new Set<string>([
						...(champion?.chartFilenames || []).map((n) => path.basename(n)),
						...(champion?.artifactPaths || [])
							.filter((p) => /\.(png|jpe?g|webp)$/i.test(p))
							.map((p) => path.basename(p)),
					]);
					const tagged = available.filter((c) => explicitNames.has(c.filename));
					const fallback = available.filter(
						(c) => c.category === "review" || c.category === "diagnostic" || /scorecard|ceiling|forest/i.test(c.filename),
					);
					embeddedCharts = (tagged.length ? tagged : fallback.length ? fallback : available).slice(0, 6);
				}
			}
		} catch {
			// Ignore unreadable chart index when generating markdown report.
		}

		if (embeddedCharts.length) {
			lines.push("", "## 5. 核心诊断与评审图表");
			for (const chart of embeddedCharts) {
				const title = chart.title || chart.filename;
				lines.push("", `![${title}](../../scratch/charts/${encodeURIComponent(chart.filename)})`);
				if (chart.caption) lines.push(`> ${chart.caption}`);
			}
		}

		lines.push(
			"",
			`## ${embeddedCharts.length ? "6" : "5"}. 风控评审高频答辩 Q&A`,
			"",
			`- **为什么选 \`${champion?.id || "当前方案"}\`？**：该版本在评估协议 v${state.evalProtocol.version} 下相对父节点严格控制变量推进，且通过全部生效红线校验。`,
			`- **如何防止过拟合与数据泄露？**：Critic 引擎强制核验折内重选（AP-10）、实体隔离与时间边界，并监控 Train-Val Gap 与时间切片稳定性。`,
			`- **哪些方案被淘汰及原因？**：${state.runs.filter((r) => r.decision === "discarded" || r.decision === "falsified").map((r) => `\`${r.id}\`（${r.decisionReason || r.critic.summary}）`).join("；") || "暂无被淘汰候选方案。"}`,
		);

		const markdown = lines.join("\n") + "\n";
		const rel = "workspace/research/review-report.md";
		const full = projectPath(this.caseRoot, rel);
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, markdown, "utf8");
		return { reportPath: rel, markdown };
	}

	formatPromptSummary(): string {
		const state = this.read();
		const primary = state.evalProtocol.primaryMetric;
		const champ = state.runs.find((r) => r.id === state.championRunId);
		const recent = state.runs.slice(-6);
		const activeRules = state.guardrails.filter((g) => g.active);
		const openAnomalies = state.beliefs.filter((b) => b.kind === "open_anomaly" && b.status === "active");
		const antiPatterns = state.beliefs.filter((b) => b.kind === "anti_pattern");
		const pendingBatch = state.proposalBatches.find((b) => b.status === "pending");

		const lines = [
			`研究状态（协议 v${state.evalProtocol.version}｜主指标=${primary}｜模式=${state.autonomyMode}｜独立OOT=${state.evalProtocol.ootLocked ? "锁定" : "已解封"}）`,
			champ
				? `当前 Champion：${champ.id}（${champ.title}）| ${primary}=${champ.metrics[primary] ?? "-"} | Critic=${champ.critic.verdict}`
				: "当前 Champion：尚未确立（请先建 Anchor 基准实验）",
			`生效红线(${activeRules.length})：${activeRules.map((g) => g.expression || g.name).join("；")}`,
		];
		if (recent.length) {
			lines.push("近期实验：");
			for (const r of recent) {
				const d = r.deltaVsParent?.[primary];
				const dStr = typeof d === "number" ? ` Δ${d >= 0 ? "+" : ""}${d.toFixed(4)}` : "";
				lines.push(`- ${r.id}(${r.kind}/${r.changedAxis}<-${r.parentId || "root"}): ${r.changeSummary} => ${primary}=${r.metrics[primary] ?? "-"}${dStr} [${r.critic.verdict}/${r.decision}]`);
			}
		}
		if (openAnomalies.length) {
			lines.push(`待解异常：${openAnomalies.map((b) => `${b.title}(${b.detail})`).join("；")}`);
		}
		if (antiPatterns.length) {
			lines.push(`已证伪避坑：${antiPatterns.slice(-4).map((b) => `${b.title}`).join("；")}`);
		}
		if (pendingBatch) {
			lines.push(`待审批提案批次：${pendingBatch.id}（${pendingBatch.proposals.length} 项）`);
		}
		return lines.join("\n").slice(0, 3500);
	}
}

export { ProjectStorageError };
