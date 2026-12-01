import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";

const web = (name: string) => fileURLToPath(new URL(`../../server/web/${name}`, import.meta.url));
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function page() {
	const { document: parsedDocument, window: domWindow } = parseHTML(readFileSync(web("index.html"), "utf8"));
	const document: any = parsedDocument;
	const requests: { url: string; options: any }[] = [], streams: string[] = [], closedStreams: string[] = [], errors: string[] = [];
	const detail = { snapshot: { caseId: "project-a", goal: "分析文件", readOnly: false }, dataFiles: { rawFiles: [], scratchTables: [] }, charts: [], cells: [], artifacts: [], capabilities: [] };
	const conversation: any = { sessionId: "session-a", messages: [], sessionFiles: [] };
	const histories = new Map<string, any>();
	const sandbox: Record<string, any> = {
		console, document, URL, File, Blob, FormData, setTimeout, clearTimeout,
		addEventListener: domWindow.addEventListener.bind(domWindow),
		EventSource: class { url: string; constructor(url: string) { this.url = url; streams.push(url); } addEventListener() {} close() { closedStreams.push(this.url); } },
		fetch: async (url: string, options = {}) => {
			requests.push({ url, options });
			if (url === "/api/v2/cases" && (options as any).method === "POST") return json({ caseId: "project-a" });
			if (url === "/api/v2/cases") return json({ cases: [detail.snapshot] });
			if (url === "/api/v2/settings") return json({ preferences: {} });
			const selected = new URL(url, "http://test.local").searchParams.get("sessionPath");
			return json({ detail, conversation: selected ? histories.get(selected) || conversation : conversation });
		},
		alert: (message: string) => errors.push(message), confirm: () => true,
	};
	sandbox.window = sandbox;
	sandbox.location = { href: "" };
	for (const name of ["chat-attachments.js", "agent-interactions.js"]) runInNewContext(readFileSync(web(name), "utf8"), sandbox, { timeout: 5000 });
	const source = readFileSync(web("app.js"), "utf8").replace(/  init\(\);\s*\}\)\(\);\s*$/, `
  globalThis.webTestApp = { state, attachmentDraft, questionDraft, bindStaticEvents, openNewCaseModal, renderComposerDraft, updateStreamingUI, selectCase, renderDeliveryTab, renderExperimentsTab,
    sendMessage, controlAgent, forkAt, renderBranches, reloadActiveCase };
})();`);
	runInNewContext(source, sandbox, { filename: web("app.js"), timeout: 5000 });
	return { app: sandbox.webTestApp, document, window: domWindow, location: sandbox.location, requests, streams, closedStreams, errors, detail, conversation, histories, Event: domWindow.Event };
}

async function settled() { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); }

describe("generic workbench", () => {
	it("shows the experience card before sending a confirmed publication", async () => {
		const ui = page();
		try {
			const draft = { id: "rmv2-example", name: "评分卡经验卡", text: "开发验证内容 <b>原文</b>", status: "pending",
				contentSha256: "reviewed-sha", datasetId: "history-dataset", canPublish: true };
			(ui.detail as any).experienceCards = [draft];
			await ui.app.selectCase("project-a");
			const pane = ui.document.getElementById("tab-delivery");
			assert.match(pane.querySelector("pre")?.textContent || "", /开发验证内容 <b>原文<\/b>/);
			assert.equal(pane.querySelector("b"), null);
			assert.equal(ui.requests.filter(request => request.options.method === "POST").length, 0);
			const button = pane.querySelector("button");
			assert.match(button?.textContent || "", /确认并发布/);
			button.click();
			await settled();
			const publish = ui.requests.find(request => request.url.endsWith(`/experience-cards/${draft.id}/publish`));
			assert.deepEqual(JSON.parse(publish?.options.body), { approved: true, contentSha256: draft.contentSha256, datasetId: draft.datasetId });
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("opens a vKnow citation from the transcript without treating the source text as HTML", async () => {
		const ui = page();
		try {
			const id = "vknow-0123456789abcdef0123-1";
			ui.conversation.messages = [
				{ role: "assistant", text: "", toolCalls: [{ id: "lookup", name: "search_vknow", args: {} }] },
				{ role: "toolResult", toolResult: { toolCallId: "lookup", details: { vknowStatus: "found", vknowSources: [{ id, title: "评分卡验证方法", excerpt: "<script>outside()</script>", chunkId: "chunk-1" }] } } },
				{ role: "assistant", text: `按时间划分。[评分卡验证方法](#${id})` },
			];
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			const link = ui.document.querySelector(`a[href="#${id}"]`);
			const source = ui.document.getElementById(id);
			assert.ok(link);
			assert.ok(source);
			assert.equal(source.hasAttribute("open"), false);
			link.click();
			assert.equal(source.hasAttribute("open"), true);
			assert.match(source.textContent, /<script>outside\(\)<\/script>/);
			assert.equal(source.querySelector("script"), null);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("keeps the current project and draft when notebook navigation becomes a download", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.document.getElementById("chatInput").value = "下载后继续当前项目";
			ui.document.getElementById("chatInput").dispatchEvent(new ui.Event("input"));
			ui.document.getElementById("exportNbBtn").click();
			assert.equal(ui.location.href, "/api/v2/cases/project-a/export/notebook");
			// Browsers fire beforeunload for this attempted navigation, then stay
			// on the app when the response is an attachment rather than a page.
			ui.window.dispatchEvent(new ui.Event("beforeunload", { cancelable: true }));
			assert.equal(ui.app.attachmentDraft.getState().caseId, "project-a");
			assert.equal(ui.app.attachmentDraft.getState().text, "下载后继续当前项目");
			await ui.app.sendMessage();
			assert.ok(ui.requests.some(r => r.url === "/api/v2/cases/project-a/chat" && r.options.method === "POST"));
			assert.equal(ui.requests.some(r => r.url === "/api/v2/cases" && r.options.method === "POST"), false, "A download must not send the next message to a new project");
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("keeps the attachment picker bound after a download navigation", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.document.getElementById("exportNbBtn").click();
			ui.window.dispatchEvent(new ui.Event("beforeunload", { cancelable: true }));
			const picker = ui.document.getElementById("chatAttachmentInput");
			Object.defineProperty(picker, "files", { value: [new File(["amount\n10\n"], "after-download.csv")] });
			picker.dispatchEvent(new ui.Event("change"));
			assert.equal(ui.app.attachmentDraft.getState().items[0]?.name, "after-download.csv");
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("releases draft image previews when the page actually departs", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.app.attachmentDraft.stageFiles([new File(["preview-bytes"], "preview.png", { type: "image/png" })]);
			const url = ui.app.attachmentDraft.getState().items[0].previewUrl;
			assert.equal(await (await fetch(url)).text(), "preview-bytes");
			ui.window.dispatchEvent(new ui.Event("pagehide"));
			assert.equal(ui.app.attachmentDraft.getState().items.length, 0);
			await assert.rejects(fetch(url));
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("keeps the project draft when the browser caches the page for return", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.app.attachmentDraft.setText("返回后继续编辑");
			const event = new ui.Event("pagehide");
			Object.defineProperty(event, "persisted", { value: true });
			ui.window.dispatchEvent(event);
			assert.equal(ui.app.attachmentDraft.getState().caseId, "project-a");
			assert.equal(ui.app.attachmentDraft.getState().text, "返回后继续编辑");
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("offers projects, files and execution records without old workflow controls", () => {
		const ui = page();
		assert.equal(Boolean(ui.document.querySelector("#confirmDock")), false, "Old modeling approvals must leave the default page");
		assert.equal(Boolean(ui.document.querySelector("#stab-modeling")), false);
		assert.equal(Boolean(ui.document.querySelector("#assetNavList")), false);
		assert.deepEqual((Array.from(ui.document.querySelectorAll(".dtab")) as any[]).map(n => n.textContent?.trim().replace(/\s+0$/, "")), ["图表", "文件", "运行记录", "成果"]);
		assert.equal((Array.from(ui.document.querySelectorAll("script[src]")) as any[]).some(n => /asset/.test(n.getAttribute("src") || "")), false);
		ui.app.attachmentDraft.dispose();
	});

	for (const upload of [false, true]) {
		it(`creates a project without capability selection with ${upload ? "files" : "a blank project"}`, async () => {
			const ui = page();
			ui.app.bindStaticEvents();
			ui.app.openNewCaseModal(upload ? "upload" : "blank");
			assert.equal(Boolean(ui.document.querySelector("#capabilitySection")), false);
			ui.document.getElementById("goalInput")!.value = "编写分析脚本";
			if (upload) Object.defineProperty(ui.document.getElementById("rawFilesInput"), "files", { value: [new File(["x\n1"], "data.csv", { type: "text/csv" })] });
			ui.document.getElementById("newCaseForm")!.dispatchEvent(new ui.Event("submit", { cancelable: true }));
			await settled();
			assert.deepEqual(ui.errors, []);
			const request = ui.requests.find(r => r.url === "/api/v2/cases" && r.options.method === "POST")!;
			assert.ok(request, ui.document.getElementById("createCaseError")!.textContent || "Creation did not reach the API");
			assert.equal(upload ? request.options.body.has("capabilityIds") : "capabilityIds" in JSON.parse(request.options.body), false);
			if (upload) assert.equal(request.options.body.get("rawFiles").name, "data.csv");
			ui.app.attachmentDraft.dispose();
		});
	}

	it("renders actual code and model downloads without a scoring action", () => {
		const ui = page();
		ui.app.state.activeCaseId = "project-a";
		ui.app.state.detail = { ...ui.detail, artifacts: [{ name: "analysis.py", path: "workspace/analysis.py", size: 80, url: "/api/v2/cases/project-a/files?path=workspace%2Fanalysis.py" }, { name: "model.json", path: "workspace/models/model.json", size: 200, url: "/api/v2/cases/project-a/files?path=workspace%2Fmodels%2Fmodel.json" }] };
		ui.app.renderDeliveryTab();
		const links = Array.from(ui.document.querySelectorAll("#tab-delivery a")) as any[];
		assert.deepEqual(links.map(n => n.getAttribute("href")), ui.app.state.detail.artifacts.map((f: any) => f.url));
		assert.equal(Boolean(ui.document.querySelector("#runScoreBtn")), false);
		assert.match(ui.document.getElementById("tab-delivery")!.textContent || "", /analysis.py/);
		ui.app.attachmentDraft.dispose();
	});

	it("opens historical projects read-only without executable SSE, sends, forks or controls", async () => {
		const ui = page();
		ui.detail.snapshot.readOnly = true;
		ui.app.attachmentDraft.setText("继续执行旧任务");
		await ui.app.selectCase("project-a");
		assert.equal(ui.document.getElementById("sendBtn")!.disabled, true);
		assert.equal(ui.document.getElementById("chatInput")!.disabled, true);
		assert.deepEqual(ui.streams, [], "Opening history must not create an executable runtime");
		ui.app.state.interaction = { sessionId: "old-session", status: "paused" };
		ui.app.updateStreamingUI();
		assert.equal(ui.document.getElementById("resumeAgentBtn")!.hidden, true);
		await ui.app.sendMessage(); await ui.app.forkAt("entry-a"); await ui.app.controlAgent("resume");
		assert.equal(ui.requests.some(r => ["POST", "PUT", "DELETE"].includes(r.options.method)), false);
		assert.match(ui.document.getElementById("phasePill")!.textContent || "", /历史.*只读/);
		ui.app.attachmentDraft.dispose();
	});

	it("opens each legacy branch through read-only GET and keeps the selected history during reload", async () => {
		const ui = page();
		ui.detail.snapshot.readOnly = true;
		const files = [
			{ filename: "new.jsonl", path: "/project/scratch/sessions/new.jsonl", active: true, readOnly: true, compatible: false },
			{ filename: "old.jsonl", path: "/project/scratch/sessions/old.jsonl", active: false, readOnly: true, compatible: false },
		];
		Object.assign(ui.conversation, { readOnly: true, sessionId: "new-history", messages: [{ entryId: "new", role: "user", text: "最新历史" }], sessionFiles: files });
		ui.histories.set(files[1].path, { readOnly: true, sessionId: "old-history", messages: [{ entryId: "old", role: "user", text: "较早历史和真实回答" }], sessionFiles: files.map(file => ({ ...file, active: file.filename === "old.jsonl" })) });
		await ui.app.selectCase("project-a");
		const older = ui.document.querySelectorAll("#branchList .branch-item")[1] as any;
		assert.equal(Boolean(older.disabled), false);
		older.dispatchEvent(new ui.Event("click"));
		await settled();
		assert.match(ui.document.getElementById("chatStream")!.textContent || "", /较早历史和真实回答/);
		assert.equal(ui.document.querySelector("#branchList .active")!.getAttribute("data-path"), files[1].path);
		await ui.app.reloadActiveCase();
		assert.match(ui.document.getElementById("chatStream")!.textContent || "", /较早历史和真实回答/);
		assert.equal(ui.document.getElementById("sendBtn")!.disabled, true);
		assert.deepEqual(ui.streams, []);
		assert.equal(ui.requests.some(request => request.options.method === "POST"), false);
		ui.app.attachmentDraft.dispose();
	});

	it("views incompatible history without execution and can return to a compatible generic session", async () => {
		const ui = page();
		const files = [
			{ filename: "current.jsonl", path: "/project/scratch/sessions/current.jsonl", active: true, readOnly: false, compatible: true },
			{ filename: "old.jsonl", path: "/project/scratch/sessions/old.jsonl", active: false, readOnly: true, compatible: false },
		];
		Object.assign(ui.conversation, { readOnly: false, sessionFiles: files });
		ui.histories.set(files[1].path, { readOnly: true, sessionId: "old-history", messages: [{ entryId: "old", role: "user", text: "不兼容的历史内容" }], sessionFiles: files.map(file => ({ ...file, active: file.filename === "old.jsonl" })) });
		await ui.app.selectCase("project-a");
		ui.app.attachmentDraft.setText("继续通用会话");
		const older = ui.document.querySelectorAll("#branchList .branch-item")[1] as any;
		assert.equal(Boolean(older.disabled), false);
		older.dispatchEvent(new ui.Event("click"));
		await settled();
		assert.match(ui.document.getElementById("chatStream")!.textContent || "", /不兼容的历史内容/);
		assert.equal(ui.document.getElementById("sendBtn")!.disabled, true);
		assert.equal(ui.closedStreams.length, 1);
		assert.equal(ui.requests.some(request => request.options.method === "POST"), false);
		const current = ui.document.querySelectorAll("#branchList .branch-item")[0] as any;
		current.dispatchEvent(new ui.Event("click"));
		await settled();
		assert.equal(ui.document.getElementById("sendBtn")!.disabled, false, JSON.stringify({ draft: ui.app.attachmentDraft.getState(), conversation: ui.app.state.conversation, viewed: ui.app.state.viewedSessionPath, errors: ui.errors, requests: ui.requests.map(request => ({ url: request.url, method: request.options.method })) }));
		assert.equal(ui.streams.length, 2);
		const switched = ui.requests.find(request => request.url.endsWith("/session/switch"));
		assert.ok(switched);
		assert.equal(JSON.parse(switched.options.body).sessionPath, files[0].path);
		assert.equal(ui.app.state.conversation.readOnly, false);
		ui.app.attachmentDraft.dispose();
	});

	it("saves generic preferences without applying legacy modeling fields", async () => {
		const ui = page(); ui.app.bindStaticEvents();
		ui.document.getElementById("setUserName")!.value = "测试用户";
		ui.document.getElementById("settingsForm")!.dispatchEvent(new ui.Event("submit", { cancelable: true }));
		await settled();
		const request = ui.requests.find(r => r.url === "/api/v2/settings" && r.options.method === "PUT");
		assert.ok(request, ui.document.getElementById("settingsError")!.textContent || "Settings were not submitted");
		assert.deepEqual(Object.keys(JSON.parse(request.options.body)), ["preferences"]);
		assert.equal(JSON.parse(request.options.body).preferences.userName, "测试用户");
		ui.app.attachmentDraft.dispose();
	});
});
