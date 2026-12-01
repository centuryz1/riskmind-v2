import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AgentInteractionStore } from "../../server/agent-interactions.ts";

export function createAgentInteractionsExtension(store: AgentInteractionStore, onUpdate: (sessionId: string) => void): ExtensionFactory {
	return (pi) => {
		pi.registerTool({
			name: "ask_user",
			label: "询问用户",
			description: "缺少会影响结果的目标、范围、偏好或必要信息且无法自行核实时，向用户询问 1–3 个简短问题。可提供选项，用户也可自由输入。提交后停止依赖这些回答的执行，回答会写入同一会话。",
			promptSnippet: "Ask the user a small number of decision-relevant questions and wait for their answers",
			promptGuidelines: ["先利用已有上下文和工具解决技术细节；只有用户需要决定的信息才询问。", "收到 ask_user 的 WAITING_USER 后停止执行，等待真实回答，不能猜测或代填答案。"],
			executionMode: "sequential",
			parameters: Type.Object({
				context: Type.Optional(Type.String({ maxLength: 2000 })),
				questions: Type.Array(Type.Object({
					id: Type.String({ minLength: 1, maxLength: 64 }),
					question: Type.String({ minLength: 1, maxLength: 1000, description: "必填，用户看到的完整问题，即使提供了 options 也要填写。" }),
					options: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 300 }), { minItems: 1, maxItems: 6 })),
				}), { minItems: 1, maxItems: 3 }),
			}),
			async execute(toolCallId, params, _signal, _onUpdate, ctx) {
				const sessionId = ctx.sessionManager.getSessionId();
				const request = store.ask(sessionId, toolCallId, params);
				onUpdate(sessionId);
				return { content: [{ type: "text", text: "WAITING_USER: 问题已展示给用户。现在停止执行，等待用户的真实回答。" }], details: { requestId: request.id, status: "waiting_user" }, terminate: true };
			},
		});
		pi.on("tool_call", (_event, ctx) => {
			const sessionId = ctx.sessionManager.getSessionId();
			if (store.blocked(sessionId)) return { block: true, terminate: true, reason: "WAITING_USER: 当前会话正在等待用户或已停止，暂不能执行后续工具。" };
		});
	};
}
