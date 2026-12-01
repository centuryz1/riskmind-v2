import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { ProjectStorageError, projectPath, readJson } from "../../server/project-storage.ts";
import { requestVKnow, type VKnowConfig } from "./index.ts";

export interface ExperienceEvidence {
	modelSha256: string;
	featureCount: number;
	train: { rows: number; window: string };
	validation: { rows: number; window: string; auc: number; ks: number };
}

interface Draft {
	id: string;
	name: string;
	text: string;
	contentSha256: string;
	modelSha256: string;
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

function replace(file: string, state: Publication) {
	const temp = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temp, JSON.stringify(state, null, 2), { flag: "wx" });
		fs.renameSync(temp, file);
	} finally { fs.rmSync(temp, { force: true }); }
}

export function saveExperienceDraft(root: string, caseId: string, evidence: ExperienceEvidence) {
	const { modelSha256, featureCount, train, validation } = evidence;
	const id = `rmv2-${digest(`${caseId}\n${modelSha256}`).slice(0, 32)}`;
	const name = `RiskMind v2 WOE-LR 经验卡 ${id}`;
	const time = (window: string) => window ? `，${window}` : "";
	const text = [
		"# WOE-LR 评分卡建模经验", "",
		"- 方法：训练样本分箱和 WOE 编码，拟合逻辑回归，并冻结模型。",
		`- 开发训练样本：${train.rows} 笔${time(train.window)}。`,
		`- 开发验证样本：${validation.rows} 笔${time(validation.window)}。`,
		`- 入模特征：${featureCount} 个。`,
		`- 开发验证 AUC：${validation.auc.toFixed(4)}。`,
		`- 开发验证 KS：${validation.ks.toFixed(4)}。`,
		"- 适用范围：二分类评分卡基线，指标来自本版开发验证。复用前应核对样本口径、变量可用时点及独立时间外表现。",
	].join("\n");
	fs.mkdirSync(directory(root), { recursive: true });
	insert(projectPath(root, `runtime/vknow-experience-cards/${id}.json`), { id, name, text, modelSha256, contentSha256: digest(text) });
}

export function listExperienceCards(root: string, config?: VKnowConfig) {
	const folder = directory(root);
	if (!fs.existsSync(folder)) return [];
	return fs.readdirSync(folder).filter(name => cardId.test(name.slice(0, -5)) && name.endsWith(".json")).map(name => {
		const draft = readJson(projectPath(root, `runtime/vknow-experience-cards/${name}`)) as Draft | null;
		if (!draft) return null;
		const file = projectPath(root, `runtime/vknow-experience-cards/${draft.id}.publication.json`);
		const record = readJson(file) as Publication | null;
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
				model_sha256: draft.modelSha256, record_type: "modeling_experiment", evidence_scope: "development_only",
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
