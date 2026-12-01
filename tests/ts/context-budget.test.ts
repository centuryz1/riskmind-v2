import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	DEFAULT_MAX_REQUEST_BYTES,
	MODEL_CHART_IMAGE_BUDGET,
	MODEL_TOTAL_IMAGE_BUDGET,
	pruneContextForPayloadLimit,
} from "../../extensions/agent-workspace/context-budget.ts";

function fakeBase64(length: number, seed = "A"): string {
	return seed.repeat(length);
}

function collectImages(messages: AgentMessage[]): Array<{ role: string; length: number }> {
	const found: Array<{ role: string; length: number }> = [];
	for (const message of messages as Array<{ role?: string; content?: unknown }>) {
		if (!Array.isArray(message.content)) continue;
		for (const part of message.content) {
			if (
				typeof part === "object" &&
				part !== null &&
				(part as { type?: unknown }).type === "image" &&
				typeof (part as { data?: unknown }).data === "string"
			) {
				found.push({ role: String(message.role), length: (part as { data: string }).data.length });
			}
		}
	}
	return found;
}

describe("pruneContextForPayloadLimit", () => {
	it("drops oversized historical python_exec images while keeping text, chart paths, and input immutability", () => {
		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "生成票税贷基线评分卡" }],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "call_1",
				toolName: "python_exec",
				isError: false,
				timestamp: 2,
				content: [
					{ type: "text", text: "[Cell #1 | OK]\nCAPTURED CHARTS:\n- chart_1: 分布 (scratch/charts/001.png)\n" + "x".repeat(90_000) },
					{ type: "image", mimeType: "image/png", data: fakeBase64(185_432, "B") },
					{ type: "image", mimeType: "image/png", data: fakeBase64(155_628, "C") },
				],
			},
			{
				role: "toolResult",
				toolCallId: "call_2",
				toolName: "python_exec",
				isError: false,
				timestamp: 3,
				content: [
					{ type: "text", text: "[Cell #2 | OK]\nCAPTURED CHARTS:\n- chart_2: ROC/KS (scratch/charts/002.png)\n" + "y".repeat(90_000) },
					{ type: "image", mimeType: "image/png", data: fakeBase64(397_020, "D") },
					{ type: "image", mimeType: "image/png", data: fakeBase64(441_816, "E") },
					{ type: "image", mimeType: "image/png", data: fakeBase64(301_220, "F") },
				],
			},
			{
				role: "user",
				content: [{ type: "text", text: "再帮我优化一个版本" }],
				timestamp: 4,
			},
		];

		const originalLengths = messages.map((m) => (Array.isArray((m as { content?: unknown }).content) ? (m as { content: unknown[] }).content.length : 0));
		const pruned = pruneContextForPayloadLimit(messages);

		assert.deepEqual(
			messages.map((m) => (Array.isArray((m as { content?: unknown }).content) ? (m as { content: unknown[] }).content.length : 0)),
			originalLengths,
			"input messages must not be mutated",
		);
		const totalBytes = Buffer.byteLength(JSON.stringify(pruned), "utf8");
		assert.ok(totalBytes <= DEFAULT_MAX_REQUEST_BYTES, `expected <= ${DEFAULT_MAX_REQUEST_BYTES}, got ${totalBytes}`);
		const keptImages = collectImages(pruned);
		const keptImageBytes = keptImages.reduce((sum, img) => sum + img.length, 0);
		assert.ok(keptImageBytes <= MODEL_CHART_IMAGE_BUDGET, `expected kept chart images <= ${MODEL_CHART_IMAGE_BUDGET}, got ${keptImageBytes}`);
		assert.ok(keptImages.length < 5, "oversized historical chart images must be pruned");
		assert.ok(JSON.stringify(pruned).includes("scratch/charts/001.png"));
		assert.ok(JSON.stringify(pruned).includes("scratch/charts/002.png"));
		assert.ok(JSON.stringify(pruned).includes("再帮我优化一个版本"));
	});

	it("prioritizes the latest user image over older python_exec chart previews", () => {
		const messages: AgentMessage[] = [
			{
				role: "toolResult",
				toolCallId: "call_chart",
				toolName: "python_exec",
				isError: false,
				timestamp: 1,
				content: [
					{ type: "text", text: "图表输出" },
					{ type: "image", mimeType: "image/png", data: fakeBase64(60 * 1024, "G") },
					{ type: "image", mimeType: "image/png", data: fakeBase64(60 * 1024, "H") },
					{ type: "image", mimeType: "image/png", data: fakeBase64(60 * 1024, "I") },
				],
			},
			{
				role: "user",
				content: [
					{ type: "text", text: "请看这张新截图" },
					{ type: "image", mimeType: "image/png", data: fakeBase64(200 * 1024, "U") },
				],
				timestamp: 2,
			},
		];

		const pruned = pruneContextForPayloadLimit(messages);
		const images = collectImages(pruned);
		const userImages = images.filter((item) => item.role === "user");
		const totalImageBytes = images.reduce((sum, item) => sum + item.length, 0);

		assert.equal(userImages.length, 1);
		assert.equal(userImages[0].length, 200 * 1024);
		assert.ok(totalImageBytes <= MODEL_TOTAL_IMAGE_BUDGET, `expected <= ${MODEL_TOTAL_IMAGE_BUDGET}, got ${totalImageBytes}`);
		// Remaining budget is 120 KB, so 2 of the 3 60 KB chart images fit
		assert.equal(images.filter((item) => item.role === "toolResult").length, 2);
	});

	it("keeps newest user images and drops oldest when multi-turn user images exceed budget", () => {
		const messages: AgentMessage[] = [1, 2, 3, 4].map((turn) => ({
			role: "user" as const,
			content: [{ type: "image" as const, mimeType: "image/png", data: fakeBase64(150 * 1024, String(turn)) }],
			timestamp: turn,
		}));

		const pruned = pruneContextForPayloadLimit(messages);
		const images = collectImages(pruned);
		assert.equal(images.length, 2, "only the 2 newest 150 KB images fit in 320 KB");
		assert.ok(JSON.stringify(pruned[0]).includes("earlier image omitted"));
		assert.ok(JSON.stringify(pruned[1]).includes("earlier image omitted"));
		assert.equal(collectImages([pruned[2]]).length, 1);
		assert.equal(collectImages([pruned[3]]).length, 1);
	});

	it("truncates oldest toolResult text blocks when non-image payload exceeds maxRequestBytes while preserving assistant thinking", () => {
		const messages: AgentMessage[] = [
			{
				role: "user",
				content: [{ type: "text", text: "开始分析" }],
				timestamp: 1,
			},
			{
				role: "assistant",
				api: "openai-completions",
				provider: "sophon",
				model: "deepseek",
				usage: {
					input: 10,
					output: 10,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 20,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: 2,
				content: [
					{ type: "thinking", thinking: "IMPORTANT_REASONING_CONTENT_MUST_SURVIVE" },
					{ type: "toolCall", id: "c1", name: "python_exec", arguments: { code: "print(1)" } },
				],
			},
			{
				role: "toolResult",
				toolCallId: "c1",
				toolName: "python_exec",
				isError: false,
				timestamp: 3,
				content: [{ type: "text", text: "HEAD_MARKER_" + "A".repeat(80_000) + "_TAIL_MARKER" }],
			},
			{
				role: "toolResult",
				toolCallId: "c2",
				toolName: "python_exec",
				isError: false,
				timestamp: 4,
				content: [{ type: "text", text: "SECOND_RESULT_" + "B".repeat(80_000) }],
			},
			{
				role: "user",
				content: [{ type: "text", text: "继续" }],
				timestamp: 5,
			},
		];

		const limit = 130 * 1024;
		const pruned = pruneContextForPayloadLimit(messages, { maxRequestBytes: limit });
		const finalBytes = Buffer.byteLength(JSON.stringify(pruned), "utf8");
		assert.ok(finalBytes <= limit, `expected <= ${limit}, got ${finalBytes}`);

		const assistant = pruned[1] as { content: Array<{ type: string; thinking?: string }> };
		assert.equal(assistant.content[0].type, "thinking");
		assert.equal(assistant.content[0].thinking, "IMPORTANT_REASONING_CONTENT_MUST_SURVIVE");

		const firstResultText = ((pruned[2] as { content: Array<{ text: string }> }).content[0]).text;
		assert.ok(firstResultText.startsWith("HEAD_MARKER_"));
		assert.ok(firstResultText.endsWith("_TAIL_MARKER"));
		assert.ok(firstResultText.includes("truncated to stay within gateway request size limit"));
	});
});
