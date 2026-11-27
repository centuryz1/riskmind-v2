import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

type SseEvent = { type: string; data: any };

async function collectEvents(fixture: InteractionFixture, caseId: string) {
	const controller = new AbortController();
	const response = await fetch(`${fixture.url}/api/v2/cases/${caseId}/events`, { signal: controller.signal });
	assert.equal(response.status, 200);
	const reader = response.body!.getReader();
	const events: SseEvent[] = [];
	const waiting = new Set<() => void>();
	const reading = (async () => {
		const decoder = new TextDecoder();
		let buffer = "";
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) return;
			buffer += decoder.decode(chunk.value, { stream: true });
			let end: number;
			while ((end = buffer.indexOf("\n\n")) >= 0) {
				const frame = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const type = frame.match(/^event: (.+)$/m)?.[1];
				const data = frame.match(/^data: (.+)$/m)?.[1];
				if (!type || !data) continue;
				events.push({ type, data: JSON.parse(data) });
				for (const check of waiting) check();
			}
		}
	})();
	void reading.catch(() => {});
	return {
		events,
		waitFor(type: string) {
			return new Promise<SseEvent>((resolve, reject) => {
				const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`No ${type} SSE event arrived`)); }, 5_000);
				const check = () => {
					const event = events.find(item => item.type === type);
					if (event) { clearTimeout(timer); waiting.delete(check); resolve(event); }
				};
				waiting.add(check);
				check();
			});
		},
		async close() { controller.abort(); await reader.cancel().catch(() => {}); await reading.catch(() => {}); },
	};
}

function gate() {
	let open!: () => void;
	const promise = new Promise<void>(resolve => { open = resolve; });
	return { promise, open };
}

describe("Pi response recovery in the web host", { concurrency: false }, () => {
	let fixture: InteractionFixture;
	before(async () => { fixture = await createInteractionFixture(); });
	after(async () => { await fixture?.close(); });

	async function historyCase() {
		const caseId = await fixture.createCase(() => ({ text: "之前的分析结果已经完成。".repeat(300) }));
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		managed.runtime.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 512 } });
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "历史分析内容。".repeat(1600) }));
		return { caseId, managed, sessionId: managed.runtime.session.sessionId };
	}

	it("keeps overflow recovery running and restores a pending question without a false failure", async () => {
		// Catches publishing a recoverable 413 as fatal and rendering it again after restart.
		const { caseId, managed, sessionId } = await historyCase();
		const hold = gate();
		fixture.scripts.set("unknown", { step: 0, script: async () => { await hold.promise; return { text: "此前分析已经完成，文件和结果可以继续使用。" }; } });
		fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0
			? { error: { status: 413, message: "request too large" } }
			: { tools: [{ name: "ask_user", args: { questions: [{ id: "next", question: "接下来需要做什么？", options: ["继续分析", "整理报告"] }] } }] } });
		const stream = await collectEvents(fixture, caseId);
		const run = runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "你好" }));
		try {
			const start = await stream.waitFor("compaction_start");
			const recovering = await (await fixture.json(caseId)).json();
			assert.equal(recovering.conversation.interaction.status, "running");
			assert.equal(recovering.conversation.isCompacting, true);
			assert.equal(recovering.conversation.messages.some((message: any) => message.errorMessage), false);
			assert.equal(start.data.reason, "overflow");
			assert.equal(stream.events.some(event => event.type === "error"), false);
			hold.open();
			const final = await run;
			await stream.waitFor("agent_settled");
			assert.equal(final.conversation.interaction.status, "waiting_user");
			assert.equal(final.conversation.interaction.request.status, "pending");
			assert.equal(final.conversation.sessionId, sessionId);
			assert.equal(final.conversation.messages.some((message: any) => message.errorMessage), false);
			assert.equal(stream.events.filter(event => event.type === "error").length, 0);
			assert.equal(stream.events.find(event => event.type === "compaction_end")?.data.willRetry, true);
			assert.equal(managed.runtime.session.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "assistant" && entry.message.stopReason === "error").length, 1, "Raw history retains the provider failure for diagnosis");
			const requestId = final.conversation.interaction.request.id;
			await stream.close();
			await fixture.restart();
			const restored = await (await fixture.json(caseId)).json();
			assert.equal(restored.conversation.interaction.request.id, requestId);
			assert.equal(restored.conversation.messages.some((message: any) => message.errorMessage), false);
			const history = await fixture.app.sessionHost.getConversationView(caseId, restored.conversation.sessionFiles.find((file: any) => file.active).path);
			assert.equal(history.messages.some(message => message.errorMessage), false);
		} finally {
			hold.open();
			await run.catch(() => {});
			await stream.close();
			fixture.scripts.delete("unknown");
		}
	});

	it("reports a failed overflow summary once after recovery finishes", async () => {
		// Catches suppressing a real terminal failure or reporting the first 413 before compaction fails.
		const { caseId } = await historyCase();
		fixture.scripts.set("unknown", { step: 0, script: () => ({ error: { status: 401, message: "Summary request denied" } }) });
		fixture.scripts.set(caseId, { step: 0, script: () => ({ error: { status: 413, message: "request too large" } }) });
		const stream = await collectEvents(fixture, caseId);
		try {
			const final = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "继续之前的分析" }));
			await stream.waitFor("agent_settled");
			assert.equal(final.conversation.interaction.status, "failed");
			assert.match(final.conversation.interaction.error, /Context overflow recovery failed.*Summary request denied/);
			const errors = stream.events.filter(event => event.type === "error");
			assert.equal(errors.length, 1);
			assert.match(errors[0].data.message, /Context overflow recovery failed.*Summary request denied/);
			assert.equal(errors[0].data.retryMessage.text, "继续之前的分析");
			assert.ok(stream.events.indexOf(errors[0]) > stream.events.findIndex(event => event.type === "compaction_end"));
			assert.equal(final.conversation.messages.filter((message: any) => message.errorMessage).length, 1);
		} finally { await stream.close(); fixture.scripts.delete("unknown"); }
	});

	it("cancels an overflow summary without a fatal error or a resumed model call", async () => {
		// Catches converting user cancellation to failed or restarting after cancellation.
		const { caseId, sessionId } = await historyCase();
		const hold = gate();
		fixture.scripts.set("unknown", { step: 0, script: async () => { await hold.promise; return { text: "摘要完成。" }; } });
		fixture.scripts.set(caseId, { step: 0, script: () => ({ error: { status: 413, message: "request too large" } }) });
		const stream = await collectEvents(fixture, caseId);
		const run = runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "继续分析" }));
		try {
			await stream.waitFor("compaction_start");
			const cancelled = await fixture.json(caseId, "session/cancel", { sessionId });
			assert.equal(cancelled.status, 200, await cancelled.clone().text());
			await run;
			await stream.waitFor("agent_settled");
			const final = await (await fixture.json(caseId)).json();
			assert.equal(final.conversation.interaction.status, "cancelled");
			assert.equal(final.conversation.messages.some((message: any) => message.errorMessage), false);
			assert.equal(stream.events.filter(event => event.type === "error").length, 0);
			assert.equal(fixture.requests.filter(entry => entry.caseId === caseId).length, 2, "Only the warm-up and the failed turn are sent");
		} finally {
			hold.open();
			await run.catch(() => {});
			await stream.close();
			fixture.scripts.delete("unknown");
		}
	});

	it("does not expose a transient provider failure after automatic retry succeeds", async () => {
		// Catches treating a 503 retry as a terminal failure in SSE and the saved transcript.
		const caseId = await fixture.createCase((_body, step) => step === 0
			? { error: { status: 503, message: "Service unavailable" } }
			: { text: "重试后完成。" });
		const stream = await collectEvents(fixture, caseId);
		try {
			const final = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "执行一个简单任务" }));
			await stream.waitFor("agent_settled");
			assert.equal(final.conversation.interaction.status, "idle");
			assert.equal(stream.events.filter(event => event.type === "error").length, 0);
			assert.equal(final.conversation.messages.some((message: any) => message.errorMessage), false);
		} finally { await stream.close(); }
	});

	it("keeps a permanent failure attached to its request when a queued follow-up succeeds", async () => {
		// Catches a later successful request erasing the preceding request's terminal error.
		const entered = gate();
		const hold = gate();
		const caseId = await fixture.createCase(async (_body, step) => {
			if (step === 0) { entered.open(); await hold.promise; return { error: { status: 401, message: "First request denied" } }; }
			return { text: "补充请求完成。" };
		});
		const stream = await collectEvents(fixture, caseId);
		const run = runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "原始请求 A" }));
		try {
			await entered.promise;
			const queued = await fixture.json(caseId, "chat", { message: "补充请求 B", streamingBehavior: "followUp" });
			assert.equal(queued.status, 200, await queued.clone().text());
			hold.open();
			const final = await run;
			await stream.waitFor("agent_settled");
			const errors = stream.events.filter(event => event.type === "error");
			assert.equal(errors.length, 1);
			assert.equal(errors[0].data.retryMessage.text, "原始请求 A");
			assert.match(errors[0].data.message, /First request denied/);
			assert.equal(final.conversation.interaction.status, "idle");
			assert.equal(final.conversation.messages.filter((message: any) => message.errorMessage).length, 1);
		} finally { hold.open(); await run.catch(() => {}); await stream.close(); }
	});

	it("accepts a follow-up during overflow recovery without making the recovered request fatal", async () => {
		// Catches reporting a recoverable 413 when the retry also delivers a queued user message.
		const { caseId } = await historyCase();
		const hold = gate();
		fixture.scripts.set("unknown", { step: 0, script: async () => { await hold.promise; return { text: "历史摘要完成。" }; } });
		fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0
			? { error: { status: 413, message: "request too large" } }
			: { text: "已经恢复并处理补充要求。" } });
		const stream = await collectEvents(fixture, caseId);
		const run = runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "原始请求 A" }));
		try {
			await stream.waitFor("compaction_start");
			const queued = await fixture.json(caseId, "chat", { message: "补充要求 B", streamingBehavior: "followUp" });
			assert.equal(queued.status, 200, await queued.clone().text());
			hold.open();
			const final = await run;
			await stream.waitFor("agent_settled");
			assert.equal(final.conversation.interaction.status, "idle");
			assert.equal(stream.events.filter(event => event.type === "error").length, 0);
			assert.equal(final.conversation.messages.some((message: any) => message.errorMessage), false);
			assert.deepEqual(final.conversation.messages.filter((message: any) => message.role === "user").slice(-2).map((message: any) => message.text), ["原始请求 A", "补充要求 B"]);
		} finally { hold.open(); await run.catch(() => {}); await stream.close(); fixture.scripts.delete("unknown"); }
	});
});
