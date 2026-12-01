import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { createInteractionFixture, runAndSettle, type InteractionFixture } from "./helpers/interaction-fixture.ts";

const questions = [{ id: "audience", question: "这份报告给谁看？", options: ["业务领导", "建模同事"] }];
const ask = { name: "ask_user", args: { context: "确定报告的表达方式。", questions } };
const answers = { audience: "业务领导，写得简洁一些" };

function gate() {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => { open = resolve; });
	return { promise, open };
}

const answerFollowUp = "请根据我刚才的回答，继续当前任务。";

describe("general Agent human interaction", { concurrency: false }, () => {
	let fixture: InteractionFixture;
	before(async () => { fixture = await createInteractionFixture(); });
	after(async () => { await fixture?.close(); });

	async function startQuestion(extraTools: Array<{ name: string; args: unknown }> = [], preceding: Array<{ name: string; args: unknown }> = []) {
		const caseId = await fixture.createCase((body, step) => {
			if (step === 0) return { tools: [...preceding, ask, ...extraTools] };
			if (step === 1) return { tools: [{ name: "dev_write", args: { path: "scratch/report.md", content: `# 报告\n${JSON.stringify(body.messages)}` } }] };
			return { text: "报告已保存。" };
		});
		const initial = await (await fixture.json(caseId)).json();
		assert.ok(initial.conversation.activeTools.includes("ask_user"), "The general ask_user tool is not registered");
		const data = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "请帮我整理一份报告" }));
		assert.equal(data.conversation.interaction.status, "waiting_user");
		return { caseId, request: data.conversation.interaction.request, sessionId: data.conversation.sessionId };
	}

	it("opens only one Pi session when the same project is loaded concurrently", async () => {
		// Catches first-load races between the conversation request and SSE setup.
		const caseId = await fixture.createCase();
		const responses = await Promise.all([fixture.json(caseId), fixture.json(caseId)]);
		const [left, right] = await Promise.all(responses.map((response) => response.json()));
		assert.equal(left.conversation.sessionId, right.conversation.sessionId);
	});

	it("waits for report input in a blank project and blocks later tools in the same batch", async () => {
		// Catches treating ask_user as ordinary tool output and executing dependent writes.
		const { caseId, request } = await startQuestion([{ name: "dev_write", args: { path: "scratch/too-early.md", content: "不能提前执行" } }]);
		assert.equal(request.status, "pending");
		assert.deepEqual(request.questions, questions);
		assert.equal(fs.existsSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/too-early.md")), false);
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
		const view = await (await fixture.json(caseId)).json();
		assert.equal(view.detail.snapshot.hasDataset, false);
		assert.equal("pendingConfirmation" in view.detail.snapshot, false);
		assert.equal(view.conversation.isStreaming, false);
	});

	it("continues the same Pi session using the answer and writes a real artifact only once", async () => {
		// Catches answering with a separate session, missing model context, or duplicate resumes.
		const { caseId, request, sessionId } = await startQuestion();
		const payload = { sessionId, answers };
		const data = await runAndSettle(fixture, caseId, () => fixture.json(caseId, `interactions/${request.id}/answer`, payload));
		assert.equal(data.conversation.sessionId, sessionId);
		assert.equal(data.conversation.interaction.status, "idle");
		assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/report.md"), "utf8"), /业务领导，写得简洁一些/);
		const count = fixture.requests.filter((entry) => entry.caseId === caseId).length;
		const duplicates = await Promise.all([fixture.json(caseId, `interactions/${request.id}/answer`, payload), fixture.json(caseId, `interactions/${request.id}/answer`, payload)]);
		for (const response of duplicates) assert.equal(response.status, 200, await response.text());
		await (await fixture.app.sessionHost.ensureSession(caseId)).runtime.session.waitForIdle();
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, count);
		assert.equal("dataConfirmed" in data.detail.snapshot, false);
		assert.equal("planConfirmed" in data.detail.snapshot, false);
	});

	it("stops a mixed batch even when a preceding tool has already completed", async () => {
		// Catches Pi continuing a batch when only some tool results terminate the loop.
		const { caseId } = await startQuestion(
			[{ name: "dev_write", args: { path: "scratch/dependent.md", content: "依赖回答" } }],
			[{ name: "dev_write", args: { path: "scratch/independent.md", content: "独立步骤" } }],
		);
		assert.equal(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/independent.md"), "utf8"), "独立步骤");
		assert.equal(fs.existsSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/dependent.md")), false);
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
	});

	it("accepts concurrent first answers as one continuation", async () => {
		// Catches duplicate dispatch while the first accepted answer is still resuming.
		const { caseId, request, sessionId } = await startQuestion();
		await runAndSettle(fixture, caseId, async () => {
			const responses = await Promise.all([fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers }), fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })]);
			for (const response of responses) assert.equal(response.status, 200, await response.clone().text());
			return responses[0];
		});
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 3);
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const receipts = managed.runtime.session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === "riskmind_user_answer");
		assert.equal(receipts.length, 1);
	});

	it("keeps the answer after a provider failure and retries without adding it twice", async () => {
		// Catches losing a accepted answer when the model cannot continue.
		const { caseId, request, sessionId } = await startQuestion();
		fixture.scripts.set(caseId, { step: 0, script: () => ({ error: { status: 401, message: "本地测试接口暂不可用" } }) });
		const failed = await runAndSettle(fixture, caseId, () => fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers }));
		assert.equal(failed.conversation.interaction.status, "failed");
		const saved = JSON.parse(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "runtime/agent-interactions.json"), "utf8"));
		assert.deepEqual(saved.sessions[sessionId].requests[request.id].answers, answers);
		fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "dev_write", args: { path: "scratch/retried.md", content: "重试成功" } }] } : { text: "已完成。" } });
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
		assert.equal(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/retried.md"), "utf8"), "重试成功");
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		assert.equal(managed.runtime.session.sessionManager.getBranch().filter((entry) => entry.type === "custom_message" && entry.customType === "riskmind_user_answer").length, 1);
	});

	it("pauses a running response before file execution and resumes the same session", async () => {
		// Catches displaying paused before the SDK actually stops executing.
		let entered!: () => void; let release!: () => void;
		const started = new Promise<void>((resolve) => { entered = resolve; });
		const held = new Promise<void>((resolve) => { release = resolve; });
		const caseId = await fixture.createCase(async (_body, step) => {
			if (step === 0) { entered(); await held; return { tools: [{ name: "dev_write", args: { path: "scratch/too-late.md", content: "不应执行" } }] }; }
			return { text: "已完成。" };
		});
		const initial = await (await fixture.json(caseId)).json();
		const sessionId = initial.conversation.sessionId;
		const run = runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "执行一个文件任务" }));
		try {
			await started;
			assert.equal((await fixture.json(caseId, "session/pause", { sessionId })).status, 200);
			await run;
			const paused = await (await fixture.json(caseId)).json();
			assert.equal(paused.conversation.interaction.status, "paused");
			assert.equal(paused.conversation.isStreaming, false);
			assert.equal(fs.existsSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/too-late.md")), false);
			fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "dev_write", args: { path: "scratch/resumed.md", content: "继续完成" } }] } : { text: "完成。" } });
			const resumed = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
			assert.equal(resumed.conversation.sessionId, sessionId);
			assert.equal(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/resumed.md"), "utf8"), "继续完成");
		} finally { release(); }
	});

	it("preserves a pending question when answers are empty, unknown or belong to another session", async () => {
		// Catches clearing valid questions on rejected submissions and stale-tab answers.
		const { caseId, request, sessionId } = await startQuestion();
		for (const payload of [{ sessionId, answers: { audience: " " } }, { sessionId, answers: { unknown: "领导" } }]) {
			const response = await fixture.json(caseId, `interactions/${request.id}/answer`, payload);
			assert.equal(response.status, 400, await response.text());
		}
		const stale = await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId: "other-session", answers });
		assert.equal(stale.status, 409, await stale.text());
		const view = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(view.request.id, request.id);
		assert.equal(view.request.status, "pending");
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
	});

	it("restores the same pending request after restarting the server", async () => {
		// Catches storing questions only in the SSE client or process memory.
		const { caseId, request, sessionId } = await startQuestion();
		await fixture.restart();
		const view = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(view.sessionId, sessionId);
		assert.equal(view.request.id, request.id);
		assert.equal(view.status, "waiting_user");
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers }));
		assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/report.md"), "utf8"), /业务领导/);
	});

	it("lets another project run while one project waits for the user", async () => {
		// Catches accidentally making human waiting a host-wide lock.
		const waiting = await startQuestion();
		const other = await fixture.createCase();
		await runAndSettle(fixture, other, () => fixture.json(other, "chat", { message: "解释什么是 AUC" }));
		const view = await (await fixture.json(waiting.caseId, "interactions")).json();
		assert.equal(view.status, "waiting_user");
		assert.equal(view.request.id, waiting.request.id);
	});

	it("continues a restarted conversation with its selected model", async () => {
		const caseId = await fixture.createCase();
		const first = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", {
			message: "用选定模型分析项目",
			provider: "interaction-fixture",
			modelId: "interaction-alternate",
		}));
		const { sessionId } = first.conversation;
		assert.equal((await fixture.json(caseId, "session/pause", { sessionId })).status, 200);
		const requestedModels = () => fixture.requests.filter((request) => request.caseId === caseId).map((request) => request.body.model);
		assert.deepEqual(requestedModels(), ["interaction-alternate"]);

		await fixture.restart();
		const restarted = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
		assert.equal(restarted.conversation.sessionId, sessionId);
		assert.deepEqual(requestedModels(), ["interaction-alternate", "interaction-alternate"]);
	});

	it("saves an answer while paused and continues only after resume", async () => {
		// Catches an answer racing pause and silently restarting model execution.
		const { caseId, request, sessionId } = await startQuestion();
		assert.equal((await fixture.json(caseId, "session/pause", { sessionId })).status, 200);
		const first = await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers });
		assert.equal(first.status, 200, await first.text());
		const paused = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(paused.status, "paused");
		assert.deepEqual(paused.request.answers, answers);
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
		const conflict = await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers: { audience: "另一个答案" } });
		assert.equal(conflict.status, 409);
		await fixture.restart();
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
		assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/report.md"), "utf8"), /业务领导/);
	});

	it("cancels a waiting request and rejects its old answer without starting work", async () => {
		// Catches stale answer POSTs reviving a cancelled task.
		const { caseId, request, sessionId } = await startQuestion();
		const cancelled = await fixture.json(caseId, "session/cancel", { sessionId });
		assert.equal(cancelled.status, 200, await cancelled.text());
		const response = await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers });
		assert.equal(response.status, 409);
		const view = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(view.status, "cancelled");
		assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
	});

	it("allows a new instruction after cancellation while keeping the old question cancelled", async () => {
		// Catches leaving the tool gate locked forever after the user starts another task.
		const { caseId, request, sessionId } = await startQuestion();
		assert.equal((await fixture.json(caseId, "session/cancel", { sessionId })).status, 200);
		fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "dev_write", args: { path: "scratch/new-task.md", content: "新任务" } }] } : { text: "已完成新任务。" } });
		await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "改为创建新的摘要文件" }));
		assert.equal(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/new-task.md"), "utf8"), "新任务");
		assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 409);
	});

	it("does not answer an old branch while a fork is active", async () => {
		// Catches binding questions only to the project rather than the Pi session.
		const { caseId, request, sessionId } = await startQuestion();
		const original = await (await fixture.json(caseId)).json();
		const user = original.conversation.messages.find((entry: any) => entry.role === "user");
		const forked = await fixture.json(caseId, "fork", { entryId: user.entryId });
		assert.equal(forked.status, 200, await forked.clone().text());
		const fork = await forked.json();
		assert.notEqual(fork.conversation.sessionId, sessionId);
		assert.equal(fork.conversation.interaction.request, null);
		const response = await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers });
		assert.equal(response.status, 409);
		const originalFile = original.conversation.sessionFiles.find((entry: any) => entry.active).path;
		assert.equal((await fixture.json(caseId, "session/switch", { sessionPath: originalFile })).status, 200);
		const restored = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(restored.request.id, request.id);
	});

	it("can fork from an answer shown in the conversation", async () => {
		// Catches offering a branch action for a custom answer entry that the SDK rejects.
		const { caseId, request, sessionId } = await startQuestion();
		const original = await runAndSettle(fixture, caseId, () => fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers }));
		const answerMessage = original.conversation.messages.find((entry: any) => entry.role === "user" && entry.text.includes(answers.audience));
		assert.ok(answerMessage, "The answer should be visible in the original conversation");
		const response = await fixture.json(caseId, "fork", { entryId: answerMessage.entryId });
		assert.equal(response.status, 200, await response.clone().text());
		const forked = await response.json();
		assert.notEqual(forked.conversation.sessionId, sessionId);
		assert.ok(forked.conversation.messages.some((entry: any) => entry.text.includes(answers.audience)));
		assert.equal(forked.conversation.interaction.request, null);
	});

	for (const action of ["pause", "cancel"] as const) {
		it(`stops an answer continuation during SDK preflight on ${action}`, { timeout: 12_000 }, async () => {
			// Catches abort() acknowledging a stop before an idle SDK preflight starts a run.
			const { caseId, request, sessionId } = await startQuestion();
			const managed = await fixture.app.sessionHost.ensureSession(caseId);
			const session: any = managed.runtime.session;
			const entered = gate(); const release = gate(); const stopping = gate();
			const originalInput = session._runInputHandlers;
			const originalInterrupt = managed.interactions.interrupt;
			const originalCancel = managed.interactions.cancel;
			session._runInputHandlers = async function (...args: any[]) {
				if (args[0] === answerFollowUp) { entered.open(); await release.promise; }
				return originalInput.apply(this, args);
			};
			managed.interactions.interrupt = function (id) { originalInterrupt.call(this, id); stopping.open(); };
			managed.interactions.cancel = function (id) { originalCancel.call(this, id); stopping.open(); };
			let response: Promise<Response> | undefined;
			try {
				assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 200);
				await entered.promise;
				const continuation = managed.continuations.get(session);
				response = fixture.json(caseId, `session/${action}`, { sessionId });
				await stopping.promise;
				const duringStop = await (await fixture.json(caseId, "interactions")).json();
				assert.equal(duringStop.status, action === "pause" ? "pausing" : "cancelling");
				if (action === "pause") assert.equal((await fixture.json(caseId, "session/resume", { sessionId })).status, 409, "Resume must wait for the old preflight to exit");
				release.open();
				const stopped = await response;
				assert.equal(stopped.status, 200, await stopped.clone().text());
				await continuation;
				await session.waitForIdle();
				const view = await (await fixture.json(caseId, "interactions")).json();
				assert.equal(view.status, action === "pause" ? "paused" : "cancelled");
				assert.equal(session.isStreaming, false);
				assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1, "A stopped preflight must not contact the model");
				if (action === "pause") {
					assert.equal(view.request.status, "answered");
					await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
					assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/report.md"), "utf8"), /业务领导，写得简洁一些/);
				} else {
					assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 409);
				}
			} finally {
				release.open();
				session._runInputHandlers = originalInput;
				managed.interactions.interrupt = originalInterrupt;
				managed.interactions.cancel = originalCancel;
				await response;
				await Promise.allSettled(managed.continuations.values());
				await session.abort();
			}
		});
	}

	for (const action of ["pause", "cancel"] as const) {
		it(`stops an initial chat during SDK preflight on ${action}`, { timeout: 12_000 }, async () => {
			// Catches controlling only automatic continuations while an initial send is preparing.
			const caseId = await fixture.createCase(() => ({ text: "不应收到此请求。" }));
			const managed = await fixture.app.sessionHost.ensureSession(caseId);
			const session: any = managed.runtime.session;
			const sessionId = session.sessionId;
			const entered = gate(); const release = gate(); const stopping = gate();
			const originalInput = session._runInputHandlers;
			const originalInterrupt = managed.interactions.interrupt;
			const originalCancel = managed.interactions.cancel;
			session._runInputHandlers = async function (...args: any[]) { entered.open(); await release.promise; return originalInput.apply(this, args); };
			managed.interactions.interrupt = function (id) { originalInterrupt.call(this, id); stopping.open(); };
			managed.interactions.cancel = function (id) { originalCancel.call(this, id); stopping.open(); };
			let chat: Promise<Response> | undefined; let control: Promise<Response> | undefined;
			try {
				chat = fixture.json(caseId, "chat", { message: "准备初始任务" });
				await entered.promise;
				control = fixture.json(caseId, `session/${action}`, { sessionId });
				await stopping.promise;
				const duringStop = await (await fixture.json(caseId, "interactions")).json();
				assert.equal(duringStop.status, action === "pause" ? "pausing" : "cancelling");
				release.open();
				assert.equal((await chat).status, 409, "An interrupted send must leave its draft in the client");
				assert.equal((await control).status, 200);
				assert.equal(session.isStreaming, false);
				assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 0);
			} finally {
				release.open(); session._runInputHandlers = originalInput;
				managed.interactions.interrupt = originalInterrupt; managed.interactions.cancel = originalCancel;
				await chat; await control; await session.abort();
			}
		});
	}

	it("does not send an old answer continuation into a newly forked session", { timeout: 12_000 }, async () => {
		// Catches re-reading the active runtime session after an asynchronous prompt boundary.
		const { caseId, request, sessionId } = await startQuestion();
		const host: any = fixture.app.sessionHost;
		const managed = await host.ensureSession(caseId);
		const originalSession = managed.runtime.session;
		const originalConversation = await (await fixture.json(caseId)).json();
		const user = originalConversation.conversation.messages.find((entry: any) => entry.role === "user");
		const originalFile = originalConversation.conversation.sessionFiles.find((entry: any) => entry.active).path;
		const entered = gate(); const release = gate();
		const originalPrompt = host.promptSession;
		host.promptSession = async function (...args: any[]) {
			if (args[0] === caseId && args[1] === answerFollowUp) { entered.open(); await release.promise; }
			return originalPrompt.apply(this, args);
		};
		try {
			assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 200);
			await entered.promise;
			const continuation = managed.continuations.get(originalSession);
			const fork = await fixture.json(caseId, "fork", { entryId: user.entryId });
			assert.equal(fork.status, 200, await fork.clone().text());
			const forked = await fork.json();
			assert.notEqual(forked.conversation.sessionId, sessionId);
			fixture.scripts.set(caseId, { step: 0, script: () => ({ text: "本地续接完成。" }) });
			release.open();
			await continuation;
			await managed.runtime.session.waitForIdle();
			assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1, "The new branch must not receive the previous branch's prompt");
			assert.ok(originalSession.sessionManager.getBranch().some((entry: any) => entry.type === "custom_message" && entry.customType === "riskmind_user_answer" && String(entry.content).includes(answers.audience)));
			assert.notEqual(managed.interactions.currentRequest(sessionId).continuation, "started");
			assert.equal((await fixture.json(caseId, "session/switch", { sessionPath: originalFile })).status, 200);
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId }));
			const lastRequest = fixture.requests.filter((entry) => entry.caseId === caseId).at(-1)!;
			assert.match(JSON.stringify(lastRequest.body.messages), /业务领导，写得简洁一些/);
		} finally {
			release.open(); host.promptSession = originalPrompt;
			await Promise.allSettled(managed.continuations.values());
			await managed.runtime.session.abort();
		}
	});

	it("does not contact the provider after a pending answer's session is disposed by a fork", { timeout: 12_000 }, async () => {
		// Catches dispose removing the SDK subscription that aborts an invalid preflight at agent_start.
		const { caseId, request, sessionId } = await startQuestion();
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const originalSession: any = managed.runtime.session;
		const originalConversation = await (await fixture.json(caseId)).json();
		const user = originalConversation.conversation.messages.find((entry: any) => entry.role === "user");
		const entered = gate(); const release = gate();
		const originalInput = originalSession._runInputHandlers;
		originalSession._runInputHandlers = async function (...args: any[]) {
			if (args[0] === answerFollowUp) { entered.open(); await release.promise; }
			return originalInput.apply(this, args);
		};
		let continuation: Promise<void> | undefined;
		try {
			assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 200);
			await entered.promise;
			continuation = managed.continuations.get(originalSession);
			const count = fixture.requests.length;
			assert.equal((await fixture.json(caseId, "fork", { entryId: user.entryId })).status, 200);
			release.open();
			await continuation;
			await originalSession.waitForIdle();
			assert.equal(fixture.requests.length, count, "A disposed session must not send any model request, including one without case context");
		} finally {
			release.open(); originalSession._runInputHandlers = originalInput;
			await continuation; await originalSession.abort();
		}
	});

	it("continues a fork's answer while the original answer preflight is still pending", { timeout: 12_000 }, async () => {
		// Catches a project-wide continuation lock losing an accepted answer in another session.
		const { caseId, request, sessionId } = await startQuestion();
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const originalSession: any = managed.runtime.session;
		const originalConversation = await (await fixture.json(caseId)).json();
		const user = originalConversation.conversation.messages.find((entry: any) => entry.role === "user");
		const entered = gate(); const release = gate();
		const originalInput = originalSession._runInputHandlers;
		originalSession._runInputHandlers = async function (...args: any[]) {
			if (args[0] === answerFollowUp) { entered.open(); await release.promise; }
			return originalInput.apply(this, args);
		};
		let originalContinuation: Promise<void> | null = null;
		try {
			assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 200);
			await entered.promise;
			originalContinuation = managed.continuations.get(originalSession) ?? null;
			assert.equal((await fixture.json(caseId, "fork", { entryId: user.entryId })).status, 200);
			fixture.scripts.set(caseId, { step: 0, script: (body, step) => step === 0 ? { tools: [ask] } : step === 1
				? { tools: [{ name: "dev_write", args: { path: "scratch/branch-b.md", content: JSON.stringify(body.messages) } }] }
				: { text: "新分支完成。" } });
			const branch = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "为新分支整理报告" }));
			const branchId = branch.conversation.sessionId;
			assert.notEqual(branchId, sessionId);
			const branchRequest = branch.conversation.interaction.request;
			assert.equal((await fixture.json(caseId, `interactions/${branchRequest.id}/answer`, { sessionId: branchId, answers: { audience: "建模同事" } })).status, 200);
			const branchContinuation = managed.continuations.get(managed.runtime.session);
			release.open();
			await originalContinuation;
			await branchContinuation;
			await managed.runtime.session.waitForIdle();
			assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/branch-b.md"), "utf8"), /建模同事/);
			const finished = await (await fixture.json(caseId)).json();
			assert.equal(finished.conversation.interaction.status, "idle");
			assert.ok(finished.conversation.messages.some((entry: any) => entry.role === "user" && entry.text.includes("建模同事")));
		} finally {
			release.open(); originalSession._runInputHandlers = originalInput;
			await originalContinuation; await Promise.allSettled(managed.continuations.values());
			await managed.runtime.session.abort();
		}
	});

	it("pauses and resumes a fork without waiting for the original answer preflight", { timeout: 12_000 }, async () => {
		// Catches stopping the current session by waiting on another session's submission.
		const { caseId, request, sessionId } = await startQuestion();
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const originalSession: any = managed.runtime.session;
		const originalConversation = await (await fixture.json(caseId)).json();
		const user = originalConversation.conversation.messages.find((entry: any) => entry.role === "user");
		const entered = gate(); const release = gate();
		const originalInput = originalSession._runInputHandlers;
		originalSession._runInputHandlers = async function (...args: any[]) {
			if (args[0] === answerFollowUp) { entered.open(); await release.promise; }
			return originalInput.apply(this, args);
		};
		let pause: Promise<Response> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			assert.equal((await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).status, 200);
			await entered.promise;
			assert.equal((await fixture.json(caseId, "fork", { entryId: user.entryId })).status, 200);
			fixture.scripts.set(caseId, { step: 0, script: (body, step) => step === 0 ? { tools: [ask] } : step === 1
				? { tools: [{ name: "dev_write", args: { path: "scratch/branch-resumed.md", content: JSON.stringify(body.messages) } }] }
				: { text: "新分支完成。" } });
			const branch = await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "为新分支整理报告" }));
			const branchId = branch.conversation.sessionId;
			const branchRequest = branch.conversation.interaction.request;
			pause = fixture.json(caseId, "session/pause", { sessionId: branchId });
			const paused = await Promise.race([pause, new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("Pausing the fork waited for the original session's preflight")), 2_000);
			})]);
			clearTimeout(timer);
			assert.equal(paused.status, 200, await paused.clone().text());
			assert.equal((await fixture.json(caseId, `interactions/${branchRequest.id}/answer`, { sessionId: branchId, answers: { audience: "建模同事" } })).status, 200);
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "session/resume", { sessionId: branchId }));
			assert.match(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/branch-resumed.md"), "utf8"), /建模同事/);
		} finally {
			clearTimeout(timer); release.open(); originalSession._runInputHandlers = originalInput;
			await pause; await Promise.allSettled(managed.continuations.values());
			await managed.runtime.session.abort();
		}
	});

	it("rejects new messages until cancellation finishes and accepts them afterwards", { timeout: 12_000 }, async () => {
		// Catches accepting a new instruction into the queue that an in-flight cancel then clears.
		const caseId = await fixture.createCase(() => ({ text: "原任务回复。" }));
		const managed = await fixture.app.sessionHost.ensureSession(caseId);
		const session: any = managed.runtime.session;
		const sessionId = session.sessionId;
		const settling = gate(); const release = gate(); const cancelling = gate();
		const originalSettle = session._emitAgentSettled;
		const originalCancel = managed.interactions.cancel;
		session._emitAgentSettled = async function (...args: any[]) { settling.open(); await release.promise; return originalSettle.apply(this, args); };
		managed.interactions.cancel = function (id) { originalCancel.call(this, id); cancelling.open(); };
		let cancellation: Promise<Response> | undefined;
		try {
			assert.equal((await fixture.json(caseId, "chat", { message: "开始原任务" })).status, 200);
			await settling.promise;
			cancellation = fixture.json(caseId, "session/cancel", { sessionId });
			await cancelling.promise;
			assert.equal(session.isStreaming, true);
			const fresh = await fixture.json(caseId, "chat", { message: "取消后创建新的摘要" });
			assert.equal(fresh.status, 409, "A new message must remain in the client until cancellation finishes");
			assert.equal(session.pendingMessageCount, 0);
			release.open();
			assert.equal((await cancellation).status, 200);
			session._emitAgentSettled = originalSettle;
			fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0 ? { tools: [{ name: "dev_write", args: { path: "scratch/after-cancel.md", content: "新任务已完成" } }] } : { text: "完成。" } });
			await runAndSettle(fixture, caseId, () => fixture.json(caseId, "chat", { message: "取消后创建新的摘要" }));
			assert.equal(fs.readFileSync(path.join(fixture.config.workbenchRoot, caseId, "scratch/after-cancel.md"), "utf8"), "新任务已完成");
		} finally {
			release.open(); session._emitAgentSettled = originalSettle;
			managed.interactions.cancel = originalCancel;
			await cancellation;
			await session.abort();
		}
	});

	it("persists an increasing public version for changed interaction snapshots", async () => {
		// Catches using the stop revision as the version of answers and status updates.
		const { caseId, request, sessionId } = await startQuestion();
		const waiting = await (await fixture.json(caseId, "interactions")).json();
		assert.ok(Number.isInteger(waiting.version) && waiting.version > 0);
		const paused = await (await fixture.json(caseId, "session/pause", { sessionId })).json();
		assert.ok(paused.version > waiting.version);
		const saved = await (await fixture.json(caseId, `interactions/${request.id}/answer`, { sessionId, answers })).json();
		assert.ok(saved.version > paused.version);
		await fixture.restart();
		const restored = await (await fixture.json(caseId, "interactions")).json();
		assert.equal(restored.version, saved.version);
		assert.deepEqual(restored.request.answers, answers);
	});

	for (const status of ["waiting_user", "paused"] as const) {
		it(`rejects removed modeling confirmation without changing a ${status} interaction`, async () => {
			const { caseId, request, sessionId } = await startQuestion();
			if (status === "paused") await fixture.json(caseId, "session/pause", { sessionId });
			const caseRoot = path.join(fixture.config.workbenchRoot, caseId);
			fs.writeFileSync(path.join(caseRoot, "scratch/pending_confirmation.json"), JSON.stringify({ kind: "oot", status: "PENDING", model_id: "isolated-fixture-model" }));
			const response = await fixture.json(caseId, "confirm", { kind: "oot", approved: true, model_id: "isolated-fixture-model" });
			assert.equal(response.status, 410, await response.clone().text());
			assert.equal(fs.existsSync(path.join(caseRoot, "decisions/oot-confirmation.json")), false);
			const interaction = await (await fixture.json(caseId, "interactions")).json();
			assert.equal(interaction.status, status);
			assert.equal(interaction.request.id, request.id);
			assert.equal(interaction.request.status, "pending");
			assert.equal(fixture.requests.filter((entry) => entry.caseId === caseId).length, 1);
		});
	}
});
