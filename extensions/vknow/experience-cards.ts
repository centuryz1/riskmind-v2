import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectStorageError, projectPath, readJson } from "../../server/project-storage.ts";
import type { ResearchState } from "../../server/research-state.ts";
import { sanitizeToolOutput } from "../agent-workspace/guardrails.ts";
import { requestVKnow, type VKnowConfig } from "./index.ts";

export interface ExperienceEvidence {
	modelSha256: string;
	modelType?: "woe_lr" | "xgboost";
	featureCount: number;
	features?: string[];
	topFeatures?: Array<{ name: string; iv?: number; coef?: number; importance?: number }>;
	train: { rows: number; window: string };
	validation: { rows: number; window: string; auc: number; ks: number };
	oot?: { rows: number; window?: string; auc: number; ks: number; psi?: number | null };
	comparisons?: Array<{ question: string; aucDelta?: number; ksDelta?: number }>;
	notes?: string;
}

interface Draft {
	id: string;
	name: string;
	text: string;
	contentSha256: string;
	modelSha256: string;
	draftKey?: string;
	supersededBy?: string;
}

interface Publication {
	status: "publishing" | "published" | "unknown";
	datasetId: string;
	contentSha256: string;
	approvedAt: string;
	collectionId?: string;
	publishedAt?: string;
}

const cardId = /^rmv2-[a-f0-9]{32}$/;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const directory = (root: string) => projectPath(root, "runtime/vknow-experience-cards");

function insert(file: string, record: Draft | Publication): boolean {
	try {
		fs.writeFileSync(file, JSON.stringify(record, null, 2), { flag: "wx" });
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
		throw error;
	}
}

function replace(file: string, state: Draft | Publication) {
	const temp = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temp, JSON.stringify(state, null, 2), { flag: "wx" });
		fs.renameSync(temp, file);
	} finally { fs.rmSync(temp, { force: true }); }
}

function archiveDraft(root: string, draft: Draft) {
	const source = projectPath(root, `runtime/vknow-experience-cards/${draft.id}.json`);
	const raw = fs.readFileSync(source, "utf8");
	const history = projectPath(root, "runtime/vknow-experience-cards/history");
	fs.mkdirSync(history, { recursive: true });
	const target = path.join(history, `${draft.id}-${digest(raw)}.json`);
	try { fs.writeFileSync(target, raw, { flag: "wx" }); }
	catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

function saveCurrentResearchDraft(root: string, caseId: string, version: number, championId: string, name: string, text: string) {
	fs.mkdirSync(directory(root), { recursive: true });
	const draftKey = `research:v${version}:${championId}`;
	const modelSha256 = digest(`${caseId}\n${draftKey}`);
	const contentSha256 = digest(text);
	const drafts = fs.readdirSync(directory(root))
		.filter(file => file.endsWith(".json") && cardId.test(file.slice(0, -5)))
		.map(file => readJson(projectPath(root, `runtime/vknow-experience-cards/${file}`)) as Draft | null)
		.filter((draft): draft is Draft => draft !== null);
	const hasPublication = (draft: Draft) => fs.existsSync(projectPath(root, `runtime/vknow-experience-cards/${draft.id}.publication.json`));
	const sameRound = (draft: Draft) => draft.draftKey
		? draft.draftKey.startsWith(`research:v${version}:`)
		: draft.name.startsWith("RiskMind v2 受控实验与防坑经验卡 ") && draft.text.includes(`- 评估协议：v${version}（`);
	const matching = drafts.filter(draft => sameRound(draft) && (draft.draftKey === draftKey || (!draft.draftKey && draft.name === name)));
	const pending = matching.find(draft => !draft.supersededBy && !hasPublication(draft));
	const published = matching.find(draft => hasPublication(draft) && draft.contentSha256 === contentSha256 && digest(draft.text) === contentSha256);
	let id = pending?.id ?? published?.id ?? `rmv2-${digest(`${caseId}\n${modelSha256}`).slice(0, 32)}`;
	if (!pending && !published && fs.existsSync(projectPath(root, `runtime/vknow-experience-cards/${id}.publication.json`))) {
		id = `rmv2-${digest(`${caseId}\n${draftKey}\n${contentSha256}`).slice(0, 32)}`;
	}
	const card: Draft = published && !pending ? published : { id, name, text, modelSha256, contentSha256, draftKey };
	if (!hasPublication(card)) {
		const previous = drafts.find(draft => draft.id === id);
		if (previous && JSON.stringify(previous) !== JSON.stringify(card)) archiveDraft(root, previous);
		replace(projectPath(root, `runtime/vknow-experience-cards/${id}.json`), card);
	}
	for (const previous of drafts) {
		if (previous.id === id || previous.supersededBy === id || !sameRound(previous) || hasPublication(previous)) continue;
		archiveDraft(root, previous);
		replace(projectPath(root, `runtime/vknow-experience-cards/${previous.id}.json`), { ...previous, supersededBy: id });
	}
	return card;
}

export function saveExperienceDraft(root: string, caseId: string, evidence: ExperienceEvidence) {
	const { modelSha256, featureCount, train, validation } = evidence;
	const isXgb = evidence.modelType === "xgboost";
	const id = `rmv2-${digest(`${caseId}\n${modelSha256}`).slice(0, 32)}`;
	const name = isXgb ? `RiskMind v2 XGBoost 经验卡 ${id}` : `RiskMind v2 WOE-LR 经验卡 ${id}`;
	const time = (window: string) => window ? `，${window}` : "";
	const lines = [
		isXgb ? "# XGBoost 建模经验" : "# WOE-LR 评分卡建模经验", "",
		isXgb
			? "- 方法：训练集拟合数值中位数与分类映射，训练 XGBoost 二分类 Booster 并冻结模型。"
			: "- 方法：训练样本分箱和 WOE 编码，拟合逻辑回归，并冻结模型。",
		`- 开发训练样本：${train.rows} 笔${time(train.window)}。`,
		`- 开发验证样本：${validation.rows} 笔${time(validation.window)}。`,
		`- 入模特征：${featureCount} 个${evidence.features?.length ? `（${evidence.features.slice(0, 8).join("、")}${evidence.features.length > 8 ? " 等" : ""}）` : ""}。`,
		`- 开发验证 AUC：${validation.auc.toFixed(4)}。`,
		`- 开发验证 KS：${validation.ks.toFixed(4)}。`,
	];
	if (evidence.topFeatures?.length) {
		const topText = evidence.topFeatures.slice(0, 5).map(item => {
			if (typeof item.iv === "number" && typeof item.coef === "number") {
				return `${item.name}(IV=${item.iv.toFixed(3)}, coef=${item.coef.toFixed(3)})`;
			}
			if (typeof item.importance === "number") {
				return `${item.name}(gain=${item.importance.toFixed(2)})`;
			}
			return item.name;
		}).join("；");
		lines.push(`- 核心特征表现：${topText}。`);
	}
	if (evidence.oot) {
		const psiStr = typeof evidence.oot.psi === "number" ? `，PSI ${evidence.oot.psi.toFixed(4)}` : "";
		lines.push(`- 独立 OOT 验证：${evidence.oot.rows} 笔${time(evidence.oot.window || "")}，AUC ${evidence.oot.auc.toFixed(4)}，KS ${evidence.oot.ks.toFixed(4)}${psiStr}。`);
	}
	if (evidence.comparisons?.length) {
		for (const comp of evidence.comparisons.slice(0, 3)) {
			const delta = typeof comp.aucDelta === "number" && typeof comp.ksDelta === "number"
				? `（AUC ${comp.aucDelta >= 0 ? "+" : ""}${comp.aucDelta.toFixed(4)}，KS ${comp.ksDelta >= 0 ? "+" : ""}${comp.ksDelta.toFixed(4)}）`
				: "";
			lines.push(`- 对照实验：${comp.question}${delta}。`);
		}
	}
	if (evidence.notes?.trim()) {
		lines.push(`- 适用与排雷备注：${evidence.notes.trim()}`);
	}
	lines.push(isXgb
		? "- 适用范围：二分类 XGBoost 基线，指标来自本版验证。复用前应核对样本口径、变量可用时点及独立时间外表现。"
		: "- 适用范围：二分类评分卡基线，指标来自本版开发验证。复用前应核对样本口径、变量可用时点及独立时间外表现。");
	const text = sanitizeToolOutput(lines.join("\n"), root, "experience_card", Infinity, Infinity).text;
	fs.mkdirSync(directory(root), { recursive: true });
	insert(projectPath(root, `runtime/vknow-experience-cards/${id}.json`), { id, name, text, modelSha256, contentSha256: digest(text) });
}

export function updateExperienceDraft(root: string, id: string, rawText: string) {
	if (!cardId.test(id)) throw new ProjectStorageError(404, "经验卡不存在");
	const draftPath = projectPath(root, `runtime/vknow-experience-cards/${id}.json`);
	const draft = readJson(draftPath) as Draft | null;
	if (!draft) throw new ProjectStorageError(404, "经验卡不存在");
	const pubPath = projectPath(root, `runtime/vknow-experience-cards/${id}.publication.json`);
	if (fs.existsSync(pubPath)) throw new ProjectStorageError(409, "经验卡已有发布记录，不能再修改正文");
	if (typeof rawText !== "string") throw new ProjectStorageError(400, "经验卡正文必须为文本");
	const trimmed = rawText.trim();
	if (!trimmed || trimmed.length > 8000) throw new ProjectStorageError(400, "经验卡正文长度须在 1 到 8000 字之间");
	const clean = sanitizeToolOutput(trimmed, root, "experience_card_edit", Infinity, Infinity).text;
	const updated: Draft = { ...draft, text: clean, contentSha256: digest(clean) };
	replace(draftPath, updated);
	return { ...updated, status: "pending" as const };
}

export function listExperienceCards(root: string, config?: VKnowConfig) {
	const folder = directory(root);
	if (!fs.existsSync(folder)) return [];
	return fs.readdirSync(folder).filter(name => cardId.test(name.slice(0, -5)) && name.endsWith(".json")).map(name => {
		const draft = readJson(projectPath(root, `runtime/vknow-experience-cards/${name}`)) as Draft | null;
		if (!draft) return null;
		const file = projectPath(root, `runtime/vknow-experience-cards/${draft.id}.publication.json`);
		const record = readJson(file) as Publication | null;
		if (draft.supersededBy && !fs.existsSync(file)) return null;
		const status = record?.status ?? (fs.existsSync(file) ? "unknown" : "pending");
		return { ...draft, status, datasetId: record?.datasetId ?? config?.experimentDataset,
			canPublish: status === "pending" && Boolean(config?.experimentDataset && config.writeKey),
			collectionId: record?.collectionId, publishedAt: record?.publishedAt };
	}).filter(card => card !== null);
}

export async function publishExperienceCard(root: string, id: string, approval: Record<string, unknown>, config?: VKnowConfig) {
	if (!cardId.test(id)) throw new ProjectStorageError(404, "经验卡不存在");
	if (approval?.approved !== true) throw new ProjectStorageError(400, "请先确认经验卡正文");
	const draft = readJson(projectPath(root, `runtime/vknow-experience-cards/${id}.json`)) as Draft | null;
	if (!draft) throw new ProjectStorageError(404, "经验卡不存在");
	const file = projectPath(root, `runtime/vknow-experience-cards/${id}.publication.json`);
	const current = readJson(file) as Publication | null;
	const datasetId = current?.datasetId ?? config?.experimentDataset;
	if (approval.contentSha256 !== draft.contentSha256 || digest(draft.text) !== draft.contentSha256 || approval.datasetId !== datasetId) {
		throw new ProjectStorageError(409, "经验卡正文或发布目标已变更，请刷新后重新审核");
	}
	if (current?.status === "published" && current.contentSha256 === draft.contentSha256) return current;
	if (fs.existsSync(file)) throw new ProjectStorageError(409, "经验卡已有发布记录，请核对 vKnow 中的同名集合");
	if (!config?.writeKey || !datasetId) throw new ProjectStorageError(503, "vKnow 历史案例库写入尚未配置");
	const attempt: Publication = { status: "publishing", datasetId, contentSha256: draft.contentSha256, approvedAt: new Date().toISOString() };
	if (!insert(file, attempt)) throw new ProjectStorageError(409, "经验卡正在发布，请刷新查看结果");
	try {
		const response = await requestVKnow(config.baseUrl, "/api/core/dataset/collection/create/text", config.writeKey, {
			datasetId, name: draft.name, text: draft.text, metadata: { card_id: id, content_sha256: draft.contentSha256,
				model_sha256: draft.modelSha256, record_type: "modeling_experiment",
				evidence_scope: draft.text.includes("独立 OOT 验证") ? "development_and_oot" : "development_only",
				review_status: "approved", approved_at: attempt.approvedAt },
		}, AbortSignal.timeout(30_000));
		const collectionId = response?.data?.collectionId;
		if (response?.code !== 200 || typeof collectionId !== "string" || !collectionId.trim()) throw new Error("Missing vKnow collection receipt");
		const receipt: Publication = { ...attempt, status: "published", collectionId, publishedAt: new Date().toISOString() };
		replace(file, receipt);
		return receipt;
	} catch {
		replace(file, { ...attempt, status: "unknown" });
		throw new ProjectStorageError(502, "未收到有效发布回执，请到 vKnow 核对同名集合");
	}
}

export function saveResearchExperienceDraft(root: string, caseId: string, state: ResearchState) {
	const champion = state.runs.find((r) => r.id === state.championRunId) || state.runs.at(-1) || null;
	if (!champion && state.beliefs.length === 0) {
		throw new ProjectStorageError(400, "尚无实验记录或认知沉淀，无法蒸馏经验卡");
	}
	const primary = state.evalProtocol.primaryMetric;
	const name = `RiskMind v2 受控实验与防坑经验卡 ${champion?.id || "认知沉淀"}`;
	const lines: string[] = [
		"# 受控变量建模演进与防坑经验卡",
		"",
		`- 评估协议：v${state.evalProtocol.version}（主指标 \`${primary}\`，独立 OOT ${state.evalProtocol.ootLocked ? "锁定保护中" : "已解封"}）。`,
		"- 证据范围：以下为开发期受控实验；研究基准的选择不代表已重训冻结或完成独立 OOT 终验。",
	];
	if (champion) {
		const metricKeys = [...new Set([primary, ...state.evalProtocol.secondaryMetrics, ...Object.keys(champion.metrics)])];
		const metricStr = metricKeys.filter(key => Object.hasOwn(champion.metrics, key))
			.slice(0, 6)
			.map(k => { const v = champion.metrics[k]; return `${k}=${typeof v === "number" ? v.toFixed(4) : v}`; })
			.join("，");
		lines.push(
			`- 推荐基准（Champion）：\`${champion.id}\` — ${champion.title}。`,
			`- 基准指标：${metricStr || "-"}。`,
			`- Critic 审计：${champion.critic.summary}（红线 ${champion.critic.guardrailsPassed}/${champion.critic.guardrailsTotal}）。`,
		);
		const featureCount = champion.metrics.feature_count ?? champion.metrics.selected_feature_count;
		const candidateCount = champion.metrics.candidate_feature_count ?? champion.metrics.n_selected_pool ?? champion.metrics.candidate_features;
		if (typeof featureCount === "number") {
			lines.push(`- 本研究记录的入模特征数：${featureCount} 个${typeof candidateCount === "number" ? `（候选池 ${candidateCount} 项）` : ""}。`);
		}
	}
	if (state.runs.length) {
		lines.push("", "## 关键控制变量演进");
		for (const r of state.runs.slice(-8)) {
			const val = r.metrics[primary];
			const d = r.deltaVsParent?.[primary];
			const dStr = typeof d === "number" ? `（Δ ${d >= 0 ? "+" : ""}${d.toFixed(4)}）` : "";
			lines.push(`- \`${r.id}\` [${r.kind}/${r.changedAxis}] ${r.changeSummary} → ${primary}=${typeof val === "number" ? val.toFixed(4) : val ?? "-"}${dStr}（${r.decision}）`);
		}
	}
	const verified = state.beliefs.filter((b) => b.kind === "verified");
	if (verified.length) {
		lines.push("", "## 已验证建模认知");
		for (const b of verified) {
			lines.push(`- ${b.title}（证据：${b.evidenceRunIds.join(", ") || "本案实测"}）：${b.detail}`);
		}
	}
	const antiPatterns = state.beliefs.filter((b) => b.kind === "anti_pattern");
	if (antiPatterns.length) {
		lines.push("", "## 已证伪路线与反模式避坑");
		for (const b of antiPatterns) {
			lines.push(`- ${b.code ? `[${b.code}] ` : ""}${b.title}（证据：${b.evidenceRunIds.join(", ") || "本案反证"}）：${b.detail}`);
		}
	}
	lines.push("", "- 适用边界：本经验卡由受控实验总账自动蒸馏，复用前请先核对新项目的数据口径、标签定义与时间边界。");
	const text = sanitizeToolOutput(lines.join("\n"), root, "research_experience_card", Infinity, Infinity).text;
	return saveCurrentResearchDraft(root, caseId, state.evalProtocol.version, champion?.id || "none", name, text);
}
