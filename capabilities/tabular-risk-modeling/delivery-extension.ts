import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { assertWorkspaceReadAllowed, sanitizeToolOutput } from "../../extensions/agent-workspace/guardrails.ts";
import type { KernelManager } from "../../extensions/agent-workspace/python-kernel-client.ts";
import type { ExperienceEvidence } from "../../extensions/vknow/experience-cards.ts";
import type { CapabilityExtensionContext } from "../../server/capabilities.ts";

export const SCORECARD_DELIVERY_TOOL = "deliver_scorecard_baseline";
export const XGBOOST_DELIVERY_TOOL = "deliver_xgboost_baseline";

function removeMaturityEstimates(note: string): string {
	return note.split(/(?<=[。！？；\n])/u).filter(clause => {
		const usesApplicationDate = /申请日|申请时点|apply_date/i.test(clause);
		const estimatesWindow = /表现期|成熟/u.test(clause);
		const declaresMaturity = /(?:标签|样本|表现期).{0,24}(?:已成熟|已到期|已过表现期|表现期完整)|^\s*(?:均已|已经|已)成熟/u.test(clause);
		return !(usesApplicationDate && estimatesWindow) && !declaresMaturity;
	}).join("").trim();
}

function baselineCheckpoint(caseRoot: string, kind: "scorecard" | "xgboost"): { modelSha256: string; verified: boolean } | undefined {
	const file = assertWorkspaceReadAllowed({ caseRoot, resourceRoots: [] }, `workspace/${kind}/project.json`);
	if (!file.resolvedPath) return;
	try {
		const state = JSON.parse(fs.readFileSync(file.resolvedPath, "utf8"));
		const version = state.versions?.[state.active];
		if (typeof version?.baseline?.model_sha256 === "string" && Array.isArray(version.comparisons) && version.comparisons.length === 0) {
			return { modelSha256: version.baseline.model_sha256, verified: Boolean(version.verification) };
		}
	} catch {
		return;
	}
}

interface DeliverySpec {
	toolName: string;
	kind: "scorecard" | "xgboost";
	label: string;
	displayLabel: string;
	description: string;
	promptSnippet: string;
	scriptPath: string;
	customType: string;
	successText: string;
}

const DELIVERY_PARAMS = Type.Object({
	fit: Type.Optional(Type.Object({
		revision: Type.String({ minLength: 1, description: "record_scope 返回的当前口径版本" }),
		trainPath: Type.String({ minLength: 1 }),
		validationPath: Type.String({ minLength: 1 }),
		features: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
	}, { additionalProperties: false, description: "仅在口径已经记录、训练与开发验证文件准备好、特征已核对时提供" })),
	note: Type.Optional(Type.String({ maxLength: 1200, description: "简要说明独立 OOT 日期、是否执行与历史案例的适用范围。案例未披露的口径按未知处理。标签字典、开发指标和文件路径由工具生成。" })),
	citationIds: Type.Optional(Type.Array(Type.String({ pattern: "^vknow-[a-f0-9]{20}-[1-3]$" }), {
		maxItems: 6, description: "note 实际引用的 vKnow 来源 ID，逐项取自此对话已成功检索的结果",
	})),
}, { additionalProperties: false });

function registerDeliveryTool(
	pi: ExtensionAPI,
	spec: DeliverySpec,
	caseRoot: string,
	resourceRoots: string[],
	kernels: KernelManager,
	defaultActive: boolean,
	onExperience: (evidence: ExperienceEvidence) => void,
) {
	const failure = (reason: string) => ({
		content: [{ type: "text" as const, text: sanitizeToolOutput(reason, caseRoot, spec.toolName).text }],
		details: {},
		isError: true,
	});
	pi.registerTool({
		name: spec.toolName,
		label: spec.label,
		description: spec.description,
		promptSnippet: spec.promptSnippet,
		parameters: DELIVERY_PARAMS,
		defaultActive,
		executionMode: "sequential",
		async execute(toolCallId, params, signal, onUpdate, ctx) {
			const branch = ctx.sessionManager.getBranch();
			const assistant = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
			const calls = assistant?.type === "message" && assistant.message.role === "assistant"
				? assistant.message.content.filter((block) => block.type === "toolCall")
				: [];
			if (calls.length !== 1 || calls[0].id !== toolCallId) return failure(`请把首版${spec.displayLabel}交付作为单独一次工具调用。`);
			const note = params.note?.trim();
			const citations = [...new Set(params.citationIds)];
			if ((citations.length && !note) || /#vknow-/i.test(note || "")) {
				return failure("请在 note 中写清引用支持的说明，并通过 citationIds 提交来源 ID。");
			}
			if (citations.length) {
				const available = new Set<string>();
				for (const entry of branch) {
					if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== "search_vknow" || entry.message.isError) continue;
					const details = entry.message.details as { vknowStatus?: string; vknowSources?: Array<{ id: string }> } | undefined;
					if (details?.vknowStatus === "found" && Array.isArray(details.vknowSources)) {
						for (const source of details.vknowSources) available.add(source.id);
					}
				}
				if (citations.some(id => !available.has(id))) return failure("引用中有本对话未检索到的 vKnow 来源，请使用检索结果中的来源 ID。");
			}

			const fit = params.fit ? `json.loads(${JSON.stringify(JSON.stringify(params.fit))})` : "None";
			const code = `import json\nprint(json.dumps(load_resource_script(${JSON.stringify(spec.scriptPath)})["deliver_baseline"](CASE_ROOT, include_experience=True, fit=${fit}), ensure_ascii=False))`;
			const result = await kernels.get(caseRoot, resourceRoots).exec(code, spec.label, 120_000, signal, resourceRoots,
				(chart) => onUpdate?.({ content: [], details: { chart } }));
			if (!result.ok) return failure(result.error || `${spec.displayLabel}核验执行失败。`);
			const payload = JSON.parse(result.stdout) as { text: string; experience: ExperienceEvidence };
			const text = sanitizeToolOutput(payload.text.trim(), caseRoot, spec.toolName).text;
			if (!text) return failure(`${spec.displayLabel}核验未返回交付正文。`);
			signal?.throwIfAborted();
			let draftNotice = `可在项目成果面板查看这份${spec.displayLabel}的经验卡。`;
			try { onExperience(payload.experience); }
			catch { draftNotice = "本次经验卡草稿未能保存。"; }

			const supplement = note ? ["**验证与参考说明**", sanitizeToolOutput(removeMaturityEstimates(note), caseRoot, spec.toolName).text,
				citations.map((id, index) => `[vKnow 来源 ${index + 1}](#${id})`).join(" · ")].filter(Boolean).join("\n\n") : "";
			pi.sendMessage({ customType: spec.customType, content: [text, supplement, draftNotice].filter(Boolean).join("\n\n"), display: true, details: {} }, { triggerTurn: false });
			return { content: [{ type: "text", text: spec.successText }], details: {}, terminate: true };
		},
	});
}

export function createScorecardDeliveryExtension(
	caseRoot: string,
	resourceRoot: string,
	resourceRoots: string[],
	kernels: KernelManager,
	defaultActive: boolean,
	onExperience: (evidence: ExperienceEvidence) => void,
): ExtensionFactory {
	const specs: DeliverySpec[] = [
		{
			toolName: SCORECARD_DELIVERY_TOOL,
			kind: "scorecard",
			label: "交付首版评分卡",
			displayLabel: "评分卡",
			description: "单独调用并交付标准首版评分卡。口径已记录且开发切分已保存时传 fit，由工具训练、冻结、核验。已有冻结基线可直接交付。用 note 说明 OOT 和历史案例，用 citationIds 附出处。",
			promptSnippet: "按已记录的口径与切分训练或复用首版评分卡，核验后直接交付",
			scriptPath: path.join(resourceRoot, "scripts/scorecard_project.py"),
			customType: "riskmind_scorecard_delivery",
			successText: "首版评分卡已核验并交付。",
		},
		{
			toolName: XGBOOST_DELIVERY_TOOL,
			kind: "xgboost",
			label: "交付首版 XGBoost",
			displayLabel: "XGBoost 模型",
			description: "单独调用并交付首版 XGBoost 模型。口径已记录且开发切分已保存时传 fit，由工具训练、冻结、核验。已有冻结基线可直接交付。用 note 说明 OOT 和历史案例，用 citationIds 附出处。",
			promptSnippet: "按已记录的口径与切分训练或复用首版 XGBoost 模型，核验后直接交付",
			scriptPath: path.join(resourceRoot, "scripts/xgboost_project.py"),
			customType: "riskmind_xgboost_delivery",
			successText: "首版 XGBoost 模型已核验并交付。",
		},
	];

	return (pi) => {
		const announced = new Map<string, string | undefined>();
		pi.on("before_agent_start", ({ systemPromptOptions }) => {
			const activeTools = pi.getActiveTools();
			if (activeTools.includes(SCORECARD_DELIVERY_TOOL)) {
				systemPromptOptions.sections["scorecard-delivery"] = [
					"首版 WOE-LR 的口径已记录、开发切分已准备时，单独调用 deliver_scorecard_baseline，传 fit 直接训练、冻结和核验。已有冻结基线时直接交付。",
					"需要说明 OOT 或历史案例时，先完成必要检索，再用 note 说明独立 OOT 边界与案例适用性，以 citationIds 附已检索的出处。标签成熟依据由工具引用原始字典。",
					"标准开发验证图表在核验后自动进入右侧成果画布，独立 OOT 完成后追加 OOT 与跨期稳定性图表。用户指定定制图表、独立脚本、报告文件或模型对照时，先完成这些交付项。",
				].join("\n");
				const sc = baselineCheckpoint(caseRoot, "scorecard");
				announced.set("scorecard", sc?.modelSha256);
				if (sc) {
					systemPromptOptions.sections["scorecard-checkpoint"] =
						`当前项目的 WOE-LR 基线已经冻结，${sc.verified ? "已有开发验证回执" : "正等待开发验证核验"}。需要交付首版时，单独调用 deliver_scorecard_baseline，补充说明和来源一并传入。`;
				}
			}
			if (activeTools.includes(XGBOOST_DELIVERY_TOOL)) {
				systemPromptOptions.sections["xgboost-delivery"] = [
					"首版 XGBoost 的口径已记录、开发切分已准备时，单独调用 deliver_xgboost_baseline，传 fit 直接训练、冻结和核验。已有冻结基线时直接交付。",
					"用户要求对比评分卡与 XGBoost 时，确保两模型使用相同的开发验证集并先完成对比，再执行最终交付。",
				].join("\n");
				const xg = baselineCheckpoint(caseRoot, "xgboost");
				announced.set("xgboost", xg?.modelSha256);
				if (xg) {
					systemPromptOptions.sections["xgboost-checkpoint"] =
						`当前项目的 XGBoost 基线已经冻结，${xg.verified ? "已有开发验证回执" : "正等待开发验证核验"}。需要交付首版时，单独调用 deliver_xgboost_baseline，补充说明和来源一并传入。`;
				}
			}
		});
		pi.on("tool_result", event => {
			if (event.toolName !== "python_exec" || event.isError) return;
			const activeTools = pi.getActiveTools();
			const notices: string[] = [];
			for (const spec of specs) {
				if (!activeTools.includes(spec.toolName)) continue;
				const checkpoint = baselineCheckpoint(caseRoot, spec.kind);
				if (!checkpoint || checkpoint.modelSha256 === announced.get(spec.kind)) continue;
				announced.set(spec.kind, checkpoint.modelSha256);
				notices.push(`工作台已确认基线冻结（${spec.displayLabel}）。首版模型、逐笔评分、回执及对话说明均由 ${spec.toolName} 交付。已有所需资料时下一步单独调用它，把 OOT 说明和案例来源填入参数。用户明确要求的其他文件或实验仍按原任务完成。`);
			}
			if (notices.length) {
				return { content: [...event.content, ...notices.map(text => ({ type: "text" as const, text }))] };
			}
		});
		for (const spec of specs) {
			registerDeliveryTool(pi, spec, caseRoot, resourceRoots, kernels, defaultActive, onExperience);
		}
	};
}

export function createCapabilityExtension(ctx: CapabilityExtensionContext): ExtensionFactory {
	return createScorecardDeliveryExtension(ctx.caseRoot, ctx.capabilityRoot, ctx.resourceRoots, ctx.kernelManager, ctx.defaultActive, ctx.onExperience);
}
