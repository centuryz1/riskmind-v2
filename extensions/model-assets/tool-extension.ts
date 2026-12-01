import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { sanitizeToolOutput } from "../agent-workspace/guardrails.ts";
import type { ModelAssetsReader } from "./index.ts";

const ACTIONS = [
	"summary",
	"projects",
	"project_detail",
	"indicators",
	"indicator_detail",
	"algorithms",
	"samples",
	"results",
	"kb_docs",
	"kb_packages",
	"experience_cards",
] as const;

const ROUTE_MAP: Record<(typeof ACTIONS)[number], string> = {
	summary: "summary",
	projects: "projects",
	project_detail: "projects/detail",
	indicators: "indicators",
	indicator_detail: "indicators/detail",
	algorithms: "algorithms",
	samples: "samples",
	results: "results",
	kb_docs: "kb/docs",
	kb_packages: "kb/packages",
	experience_cards: "kb/experience-cards",
};

const PARAMS = Type.Object({
	action: Type.Enum(ACTIONS, { description: "要查询的模型资产视图" }),
	query: Type.Optional(Type.String({ maxLength: 200, description: "可选关键字过滤" })),
	field: Type.Optional(Type.String({ maxLength: 120, description: "用于 indicator_detail 的指标字段名" })),
	caseId: Type.Optional(Type.String({ maxLength: 120, description: "用于 project_detail 的项目 ID" })),
	limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 30, description: "列表分页条数，默认 10" })),
}, { additionalProperties: false });

export function createModelAssetsToolExtension(
	getReader: () => Promise<ModelAssetsReader>,
	caseRoot: string,
): ExtensionFactory {
	return (pi) => {
		pi.registerTool<typeof PARAMS, Record<string, unknown>>({
			name: "search_model_assets",
			label: "查询模型资产库",
			description: "只读查询当前工作台及历史模型资产库（指标定义、算法库、样本库、历史项目与实验结果、知识包与经验卡）。",
			promptSnippet: "只读查询模型资产库中的指标、算法、样本、历史结果与经验卡",
			promptGuidelines: [
				"用户询问已有指标口径、历史项目实验成绩或可复用算法/样本资产时，按需调用 search_model_assets。",
				"将资产库记录当作参考依据，涉及当前项目实测指标时仍以当前项目的 Python 实际输出为准。",
			],
			exposure: "direct",
			defaultActive: true,
			parameters: PARAMS,
			async execute(_toolCallId, args) {
				try {
					if (args.action === "project_detail" && !args.caseId?.trim()) {
						return { content: [{ type: "text", text: "查询 project_detail 需要提供 caseId。" }], details: {}, isError: true };
					}
					if (args.action === "indicator_detail" && !args.field?.trim()) {
						return { content: [{ type: "text", text: "查询 indicator_detail 需要提供 field。" }], details: {}, isError: true };
					}
					const url = new URL(`http://model-assets.local/api/v2/model-assets/${ROUTE_MAP[args.action]}`);
					if (args.query?.trim()) url.searchParams.set("q", args.query.trim());
					if (args.field?.trim()) url.searchParams.set("field", args.field.trim());
					if (args.caseId?.trim()) url.searchParams.set("caseId", args.caseId.trim());
					if (args.limit !== undefined) url.searchParams.set("limit", String(args.limit));
					else if (["indicators", "kb_packages"].includes(args.action)) url.searchParams.set("limit", "10");

					const reader = await getReader();
					const data = await reader.read(url);
					const clean = sanitizeToolOutput(JSON.stringify(data, null, 2), caseRoot, "search_model_assets");
					return {
						content: [{ type: "text", text: clean.text }],
						details: { action: args.action, truncated: clean.truncated, redactedCount: clean.redactedCount },
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const clean = sanitizeToolOutput(`模型资产库查询失败：${message}`, caseRoot, "search_model_assets");
					return { content: [{ type: "text", text: clean.text }], details: {}, isError: true };
				}
			},
		});
	};
}
