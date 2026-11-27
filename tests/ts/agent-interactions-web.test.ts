import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";

const filename = fileURLToPath(new URL("../../server/web/agent-interactions.js", import.meta.url));
const browser: Record<string, any> = { console };
if (existsSync(filename)) runInNewContext(readFileSync(filename, "utf8"), browser);
function createDraft(options = {}) {
	assert.equal(typeof browser.RiskMindAgentInteractions?.createDraft, "function", "The general question draft is not implemented");
	return browser.RiskMindAgentInteractions.createDraft(options);
}
function view(sessionId = "session-a", id = "request-a") {
	return { sessionId, status: "waiting_user", request: { id, sessionId, status: "pending", questions: [
		{ id: "audience", question: "给谁看？", options: ["领导", "同事"] },
		{ id: "format", question: "使用什么格式？" },
	] } };
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

class BoundaryElement extends EventTarget {
	className = ""; hidden = false; disabled = false; value = ""; textContent = "";
	children: BoundaryElement[] = []; style: Record<string, any> = {}; dataset: Record<string, string> = {};
	private html = "";
	classList = { add: (..._names: string[]) => {}, remove: (..._names: string[]) => {}, toggle: (..._args: unknown[]) => false, contains: (_name: string) => false };
	constructor(readonly tagName: string) { super(); }
	set innerHTML(value: string) {
		this.html = value; this.children = [];
		if (value.includes('class="conversation-inner"')) { const inner = new BoundaryElement("div"); inner.className = "conversation-inner"; this.children.push(inner); }
	}
	get innerHTML() { return this.html; }
	setAttribute(_name: string, _value: string) {}
	appendChild(element: BoundaryElement) { this.children.push(element); return element; }
	append(...elements: BoundaryElement[]) { this.children.push(...elements); }
	replaceChildren(...elements: BoundaryElement[]) { this.children = [...elements]; }
	querySelector(selector: string): BoundaryElement | null { return this.children.find((child) => `.${child.className}` === selector) || null; }
	querySelectorAll(_selector: string): BoundaryElement[] { return []; }
}

class BoundarySse extends EventTarget {
	constructor(readonly url: string) { super(); }
	close() {}
	emit(view: unknown, type = "interaction_updated") { const event = new Event(type); Object.defineProperty(event, "data", { value: JSON.stringify(view) }); this.dispatchEvent(event); }
}

function appBoundary(fetcher: (...args: any[]) => Promise<Response>) {
	const elements = new Map<string, BoundaryElement>();
	const document = {
		createElement: (tag: string) => new BoundaryElement(tag),
		getElementById(id: string) { if (!elements.has(id)) elements.set(id, new BoundaryElement(id)); return elements.get(id)!; },
		querySelectorAll: () => [],
	};
	const sandbox: Record<string, any> = { console, URL, File, Blob, FormData, Event, document, EventSource: BoundarySse, fetch: fetcher, alert: (message: string) => { throw new Error(message); } };
	sandbox.window = sandbox;
	for (const module of ["chat-attachments.js", "agent-interactions.js"]) {
		const modulePath = fileURLToPath(new URL(`../../server/web/${module}`, import.meta.url));
		runInNewContext(readFileSync(modulePath, "utf8"), sandbox, { filename: modulePath });
	}
	const appPath = fileURLToPath(new URL("../../server/web/app.js", import.meta.url));
	// Only skip page boot and unrelated panels. The fetch, SSE, draft, card,
	// conversation renderer and session controls are the real production code.
	const source = readFileSync(appPath, "utf8").replace(/  init\(\);\s*\}\)\(\);\s*$/, `
  updateCaseHeaderPills = renderBranches = renderConfirmationCard = renderComplianceStrip = renderChartsTab = renderExperimentsTab = renderCodeTab = renderDeliveryTab = renderCaseDataModal = () => {};
  globalThis.interactionTestApp = { state, questionDraft, attachmentDraft, api, reloadActiveCase, refreshSidePanelsOnly, connectSse, controlAgent, renderChatTranscript, renderInteractionCard, updateStreamingUI };
})();`);
	runInNewContext(source, sandbox, { filename: appPath });
	const app = sandbox.interactionTestApp;
	assert.ok(app, "The app boundary should expose the real interaction functions");
	app.state.activeCaseId = "case-a";
	app.state.conversation = { sessionId: "session-a", messages: [] };
	app.state.interaction = { sessionId: "session-a", status: "running", version: 1, request: null };
	app.attachmentDraft.selectCase("case-a");
	app.connectSse("case-a");
	return { app, source: app.state.sse as BoundarySse, element: (id: string) => document.getElementById(id) };
}

function snapshot(interaction: any) {
	return { detail: { snapshot: { caseId: "case-a", phase: "DRAFT" }, charts: [], experiments: [], cells: [] }, conversation: { sessionId: interaction.sessionId, messages: [], sessionFiles: [], isStreaming: interaction.status === "running", interaction } };
}
const jsonResponse = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

describe("conversation recovery progress", () => {
	it("shows compaction as ongoing work and clears the notice before retry", () => {
		// Catches leaving a long automatic summary invisible or presenting a retry control while it runs.
		const ui = appBoundary(async () => jsonResponse({}));
		try {
			ui.source.emit({ caseId: "case-a", reason: "overflow" }, "compaction_start");
			assert.match(ui.element("streamStatus").textContent, /整理.*对话/);
			assert.equal(ui.element("streamStatus").hidden, false);
			assert.equal(ui.element("resumeAgentBtn").hidden, true);
			ui.source.emit({ caseId: "case-a", reason: "overflow", willRetry: true, aborted: false }, "compaction_end");
			assert.doesNotMatch(ui.element("streamStatus").textContent, /整理/);
			assert.equal(ui.app.state.interaction.status, "running");
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("keeps user pause visible while compaction is stopping", () => {
		// Catches a progress notice masking the user's pause state and Continue control.
		const ui = appBoundary(async () => jsonResponse({}));
		try {
			ui.source.emit({ caseId: "case-a", reason: "overflow" }, "compaction_start");
			ui.source.emit({ sessionId: "session-a", status: "paused", version: 2, request: null });
			assert.match(ui.element("streamStatus").textContent, /暂停/);
			assert.equal(ui.element("resumeAgentBtn").hidden, false);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("does not erase new compaction progress with an older conversation response", async () => {
		// Catches a delayed GET reverting the progress received from SSE.
		let release!: (response: Response) => void;
		const pending = new Promise<Response>(resolve => { release = resolve; });
		const ui = appBoundary(async () => pending);
		try {
			const loading = ui.app.reloadActiveCase();
			ui.source.emit({ caseId: "case-a", reason: "overflow" }, "compaction_start");
			release(jsonResponse(snapshot(ui.app.state.interaction)));
			await loading;
			assert.match(ui.element("streamStatus").textContent, /整理.*对话/);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("restores compaction progress when reopening an active conversation", async () => {
		// Catches losing the summary state on reload when its start event has already passed.
		const data = snapshot({ sessionId: "session-a", status: "running", version: 2, request: null });
		const ui = appBoundary(async () => jsonResponse({ ...data, conversation: { ...data.conversation, isCompacting: true } }));
		try {
			await ui.app.reloadActiveCase();
			assert.match(ui.element("streamStatus").textContent, /整理.*对话/);
			assert.equal(ui.element("resumeAgentBtn").hidden, true);
		} finally { ui.app.attachmentDraft.dispose(); }
	});
});

describe("general question drafts", () => {
	it("starts without an answer and preserves free text when the same question refreshes", () => {
		// Catches choosing a default for the user or clearing text during an SSE update.
		const draft = createDraft();
		draft.select("case-a", view());
		assert.deepEqual(plain(draft.getState().answers), {});
		draft.setAnswer("audience", "领导，重点讲业务影响");
		draft.select("case-a", view());
		assert.equal(draft.getState().answers.audience, "领导，重点讲业务影响");
	});

	it("keeps drafts isolated by project, session and request", () => {
		// Catches stale choices being sent to a different project or branch.
		const draft = createDraft();
		draft.select("case-a", view()); draft.setAnswer("audience", "领导");
		draft.select("case-b", view()); assert.equal(draft.getState().answers.audience, undefined);
		draft.setAnswer("audience", "同事");
		draft.select("case-a", view("branch-b")); assert.equal(draft.getState().answers.audience, undefined);
		draft.select("case-a", view("session-a", "request-b")); assert.equal(draft.getState().answers.audience, undefined);
		draft.select("case-a", view()); assert.equal(draft.getState().answers.audience, "领导");
	});

	it("requires all answers before submitting and leaves entered values intact", async () => {
		// Catches sending incomplete answers or clearing a valid partial draft.
		const draft = createDraft(); draft.select("case-a", view()); draft.setAnswer("audience", "领导");
		const result = await draft.submit(async () => { throw new Error("Incomplete answers must not reach the network"); });
		assert.equal(result.status, "invalid");
		assert.match(draft.getState().error, /所有问题/);
		assert.equal(draft.getState().answers.audience, "领导");
	});

	it("submits once on repeated clicks and clears only the accepted draft", async () => {
		// Catches double execution and late responses clearing another project's draft.
		const draft = createDraft(); draft.select("case-a", view());
		draft.setAnswer("audience", " 领导 "); draft.setAnswer("format", "Markdown");
		let release!: (value: unknown) => void;
		const accepted = new Promise((resolve) => { release = resolve; });
		const submitted: any[] = [];
		const send = async (caseId: string, requestId: string, payload: unknown) => { submitted.push({ caseId, requestId, payload: plain(payload) }); return accepted; };
		const first = draft.submit(send); const second = draft.submit(send);
		assert.equal(draft.getState().submitting, true);
		draft.select("case-b", view()); draft.setAnswer("audience", "同事");
		release({ status: "running" }); await Promise.all([first, second]);
		assert.deepEqual(submitted, [{ caseId: "case-a", requestId: "request-a", payload: { sessionId: "session-a", answers: { audience: "领导", format: "Markdown" } } }]);
		assert.equal(draft.getState().answers.audience, "同事");
		draft.select("case-a", view()); assert.equal(draft.getState().submitted, true);
		assert.equal((await draft.submit(send)).status, "submitted");
		assert.equal(submitted.length, 1);
	});

	it("preserves answers on failure and allows a retry", async () => {
		// Catches optimistic clearing when the API rejects a receipt or the connection fails.
		const draft = createDraft(); draft.select("case-a", view());
		draft.setAnswer("audience", "领导"); draft.setAnswer("format", "Markdown");
		const failed = await draft.submit(async () => { throw new Error("连接中断"); });
		assert.equal(failed.status, "failed");
		assert.equal(draft.getState().answers.audience, "领导");
		assert.equal(draft.getState().submitting, false);
		assert.equal(draft.getState().error, "连接中断");
		const result = await draft.submit(async () => ({ status: "running" }));
		assert.equal(result.status, "submitted");
	});

	it("restores unsent values after a page reload", () => {
		// Catches keeping refresh-sensitive answers only in DOM nodes.
		const values = new Map<string, string>();
		const storage = { getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
		const first = createDraft({ storage }); first.select("case-a", view()); first.setAnswer("audience", "领导");
		const restored = createDraft({ storage }); restored.select("case-a", view());
		assert.equal(restored.getState().answers.audience, "领导");
	});
});

describe("live app interaction state", () => {
	for (const load of ["reloadActiveCase", "refreshSidePanelsOnly"] as const) {
		it(`keeps a new SSE question when an older ${load} response arrives`, async () => {
			// Catches a delayed running/null snapshot removing a question the user is answering.
			let release!: (response: Response) => void;
			const pending = new Promise<Response>((resolve) => { release = resolve; });
			const ui = appBoundary(async () => pending);
			const old = snapshot(ui.app.state.interaction);
			const loading = ui.app[load]();
			ui.source.emit({ ...view(), version: 2 });
			ui.app.questionDraft.setAnswer("audience", "领导，重点讲业务影响");
			release(jsonResponse(old)); await loading;
			assert.equal(ui.app.state.interaction.request.id, "request-a");
			assert.equal(ui.app.questionDraft.getState().answers.audience, "领导，重点讲业务影响");
			assert.equal(ui.element("askDock").hidden, false);
			ui.app.attachmentDraft.dispose();
		});
	}

	for (const status of ["paused", "failed"] as const) {
		it(`keeps the Continue control after a new ${status} state and a stale response`, async () => {
			// Catches losing the only recovery action when an old snapshot reports idle.
			let release!: (response: Response) => void;
			const pending = new Promise<Response>((resolve) => { release = resolve; });
			const ui = appBoundary(async () => pending);
			const loading = ui.app.reloadActiveCase();
			ui.source.emit({ sessionId: "session-a", status, version: 3, request: null });
			release(jsonResponse(snapshot({ sessionId: "session-a", status: "idle", version: 1, request: null }))); await loading;
			assert.equal(ui.app.state.interaction.status, status);
			assert.equal(ui.element("resumeAgentBtn").hidden, false);
			ui.app.attachmentDraft.dispose();
		});
	}

	it("does not replace a newer running SSE state with an older control response", async () => {
		// Catches a late Resume response restoring the answered card over a started run.
		let release!: (response: Response) => void;
		const pending = new Promise<Response>((resolve) => { release = resolve; });
		const older = { ...view(), status: "waiting_user", version: 3 };
		const ui = appBoundary(async (url) => String(url).endsWith("/session/resume") ? pending : jsonResponse(snapshot(older)));
		ui.app.state.interaction = { sessionId: "session-a", status: "paused", version: 2, request: null };
		const resuming = ui.app.controlAgent("resume");
		ui.source.emit({ sessionId: "session-a", status: "running", version: 4, request: null });
		release(jsonResponse(older)); await resuming;
		assert.equal(ui.app.state.interaction.status, "running");
		assert.equal(ui.app.state.interaction.request, null);
		ui.app.attachmentDraft.dispose();
	});

	it("does not restore an old conversation response after forking in the same project", async () => {
		// Catches checking only the case ID when two branches share the same endpoint.
		let release!: (response: Response) => void; let calls = 0;
		const pending = new Promise<Response>((resolve) => { release = resolve; });
		const next = { sessionId: "session-b", status: "idle", version: 0, request: null };
		const ui = appBoundary(async (url) => {
			if (String(url).endsWith("/fork")) return jsonResponse({});
			return calls++ === 0 ? pending : jsonResponse(snapshot(next));
		});
		const old = snapshot(ui.app.state.interaction);
		const loading = ui.app.reloadActiveCase();
		await ui.app.api("/api/v2/cases/case-a/fork", { method: "POST", body: "{}" });
		await ui.app.reloadActiveCase();
		release(jsonResponse(old)); await loading;
		assert.equal(ui.app.state.conversation.sessionId, "session-b");
		assert.equal(ui.app.state.interaction.sessionId, "session-b");
		ui.app.attachmentDraft.dispose();
	});

	it("disables sending while cancellation is still in progress", () => {
		// Catches showing Send as usable before the backend has drained the cancelled run.
		const ui = appBoundary(async () => jsonResponse({}));
		ui.app.attachmentDraft.setText("取消后开始新的任务");
		ui.app.state.interaction = { sessionId: "session-a", status: "cancelling", version: 2, request: null };
		ui.app.updateStreamingUI();
		assert.equal(ui.element("sendBtn").disabled, true);
		assert.equal(ui.element("resumeAgentBtn").hidden, true);
		ui.app.attachmentDraft.dispose();
	});

	it("renders an ask_user call before its result arrives without a pending request", () => {
		// Catches comparing two missing request IDs and then dereferencing a null interaction.
		const ui = appBoundary(async () => jsonResponse({}));
		ui.app.state.interaction = null;
		ui.app.state.conversation.messages = [{ role: "assistant", text: "", toolCalls: [{ id: "call-1", name: "ask_user", args: {} }] }];
		assert.doesNotThrow(() => ui.app.renderChatTranscript());
		ui.app.attachmentDraft.dispose();
	});
});
