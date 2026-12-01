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
	const detail = { snapshot: { caseId: "project-a", goal: "分析文件", readOnly: false }, dataFiles: { rawFiles: [], scratchTables: [] },
		charts: [] as { filename: string; title: string; url: string }[], cells: [], artifacts: [], capabilities: [] };
	const conversation: any = { sessionId: "session-a", messages: [], sessionFiles: [] };
	const histories = new Map<string, any>();
	const assetResponses = new Map<string, () => Promise<Response>>();
	const streamListeners = new Map<string, (event: { data: string }) => void>();
	const sandbox: Record<string, any> = {
		console, document, URL, URLSearchParams, File, Blob, FormData, setTimeout, clearTimeout,
		addEventListener: domWindow.addEventListener.bind(domWindow),
		EventSource: class { url: string; constructor(url: string) { this.url = url; streams.push(url); }
			addEventListener(type: string, listener: (event: { data: string }) => void) { streamListeners.set(type, listener); }
			close() { closedStreams.push(this.url); } },
		fetch: async (url: string, options = {}) => {
			requests.push({ url, options });
			if (assetResponses.has(url)) return assetResponses.get(url)!();
			if (url === "/api/v2/cases" && (options as any).method === "POST") return json({ caseId: "project-a" });
			if (url === "/api/v2/cases") return json({ cases: [detail.snapshot] });
			if (url === "/api/v2/settings") return json({ preferences: {} });
			if (url === "/api/v2/capabilities") return json({ items: [{ id: "tabular-risk-modeling", name: "表格风险建模", description: "评分卡与 XGBoost" }] });
			if (url.endsWith("/telemetry")) return json({ available: true, summary: { totalRuns: 2, succeededRuns: 2, failedRuns: 0, avgRunMs: 1200, totalTurns: 3, totalToolCalls: 4, errorToolCalls: 0 }, toolBreakdown: [], recentRuns: [] });
			if (url.includes("/files?path=") && url.endsWith("report.md")) return new Response("# 标题\n\n> 引用\n\n1. 第一项\n", { status: 200 });
			if (url.includes("/files?path=") && url.endsWith("metrics.csv")) return new Response("name,auc,ks\nsc,0.81,0.42\n", { status: 200 });
			const selected = new URL(url, "http://test.local").searchParams.get("sessionPath");
			return json({ detail, conversation: selected ? histories.get(selected) || conversation : conversation });
		},
		alert: (message: string) => errors.push(message), confirm: () => true,
	};
	sandbox.window = sandbox;
	sandbox.location = { href: "", pathname: "/", search: "", hash: "" };
	sandbox.history = { pushState(_state: unknown, _unused: string, path: string) {
		const url = new URL(path, "http://test.local");
		Object.assign(sandbox.location, { pathname: url.pathname, search: url.search, hash: url.hash });
	} };
	for (const script of document.querySelectorAll("script[src]")) {
		const name = script.getAttribute("src").slice(1);
		if (name !== "app.js") runInNewContext(readFileSync(web(name), "utf8"), sandbox, { timeout: 5000 });
	}
	const source = readFileSync(web("app.js"), "utf8").replace(/  init\(\);\s*\}\)\(\);\s*$/, `
  globalThis.webTestApp = { state, attachmentDraft, questionDraft, bindStaticEvents, openNewCaseModal, renderComposerDraft, updateStreamingUI, selectCase, renderDeliveryTab, renderExperimentsTab,
    renderCodeTab, renderMarkdown, openFilePreview, closeFilePreview, openSettingsModal, sendMessage, controlAgent, forkAt, reloadActiveCase };
})();`);
	runInNewContext(source, sandbox, { filename: web("app.js"), timeout: 5000 });
	const stream = (type: string, data: unknown) => streamListeners.get(type)?.({ data: JSON.stringify(data) });
	return { app: sandbox.webTestApp, document, window: domWindow, location: sandbox.location, requests, streams, closedStreams, errors, detail, conversation, histories, assetResponses, stream, Event: domWindow.Event };
}

async function settled() { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); }

describe("generic workbench", () => {
	it("shows a saved chart immediately and keeps it through a stale canvas refresh", async () => {
		const ui = page();
		try {
			await ui.app.selectCase("project-a");
			const chart = { filename: "001_validation.png", title: "开发验证 · ROC 与 KS", url: "/api/v2/cases/project-a/charts/001_validation.png" };
			ui.stream("chart_saved", { id: "chart-001", filename: chart.filename, title: chart.title });
			assert.equal(ui.document.querySelector("#tab-charts img")?.getAttribute("src"), chart.url);
			assert.equal(ui.document.getElementById("artifactDrawer").hidden, false);
			ui.stream("case_updated", {});
			await settled();
			assert.equal(ui.document.getElementById("tabCountCharts").textContent, "1");
			ui.detail.charts.push(chart);
			ui.stream("case_updated", {});
			await settled();
			assert.equal(ui.document.querySelectorAll("#tab-charts img").length, 1);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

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
			assert.equal(ui.document.getElementById("confirmModal")!.hidden, false);
			assert.equal(ui.requests.filter(request => request.options.method === "POST").length, 0);
			ui.document.getElementById("confirmModalOkBtn")!.click();
			await settled();
			assert.equal(ui.document.getElementById("confirmModal")!.hidden, true);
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
		assert.deepEqual((Array.from(ui.document.querySelectorAll(".dtab")) as any[]).map(n => n.textContent?.trim().replace(/\s+0$/, "")), ["图表", "文件", "运行记录", "成果"]);
		ui.app.attachmentDraft.dispose();
	});

	it("keeps model assets permanently expanded and pinned at the bottom of the sidebar", () => {
		const ui = page();
		try {
			const sidebar = ui.document.getElementById("sidebar")!;
			const scroll = sidebar.querySelector(".sidebar-scroll")!;
			const group = ui.document.getElementById("modelAssetsGroup")!;
			const foot = sidebar.querySelector(".sidebar-foot")!;
			assert.notEqual(group.tagName, "DETAILS");
			assert.equal(group.querySelector("summary"), null);
			assert.equal(group.querySelector(".assets-chev"), null);
			assert.equal(group.parentElement, sidebar);
			assert.equal(scroll.nextElementSibling, group);
			assert.equal(group.nextElementSibling, foot);
			assert.deepEqual(
				(Array.from(group.querySelectorAll("a[data-asset]")) as any[]).map(n => n.dataset.asset),
				["samples", "indicators", "algorithms", "results", "knowledge"],
			);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("opens asset sections in the workbench and restores the current draft", async () => {
		const ui = page();
		try {
			ui.assetResponses.set("/api/v2/model-assets/algorithms", async () => json({ algorithms: [] }));
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.app.attachmentDraft.setText("继续编辑的草稿");
			const nav = ui.document.querySelector("#modelAssetsGroup a[href$='#algorithms']");
			const open = new ui.Event("click", { cancelable: true });
			nav.dispatchEvent(open);
			assert.equal(open.defaultPrevented, true, "asset links should be handled without a document navigation");
			await settled();
			assert.equal(ui.document.getElementById("workspaceBody").hidden, true);
			assert.equal(ui.document.querySelector("#assetWorkspace h2")?.textContent, "算法库");
			assert.equal(nav.getAttribute("aria-current"), "page");
			ui.document.getElementById("backToChatBtn").click();
			assert.equal(ui.document.getElementById("workspaceBody").hidden, false);
			assert.equal(ui.app.attachmentDraft.getState().text, "继续编辑的草稿");
			assert.deepEqual(ui.closedStreams, []);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("shows the last asset content while refreshing a revisited section", async () => {
		const ui = page();
		let release!: (response: Response) => void;
		try {
			const url = "/api/v2/model-assets/algorithms";
			ui.assetResponses.set(url, async () => json({ algorithms: [] }));
			ui.assetResponses.set("/api/v2/model-assets/samples", async () => json({ catalog: [], projects: [], counts: {} }));
			ui.app.bindStaticEvents();
			const click = (key: string) => ui.document.querySelector(`#modelAssetsGroup a[href$="#${key}"]`).click();
			click("algorithms");
			await settled();
			click("samples");
			await settled();
			assert.equal(ui.document.querySelector("#assetWorkspace h2")?.textContent, "样本库");
			ui.assetResponses.set(url, () => new Promise(resolve => { release = resolve; }));
			click("algorithms");
			await settled();
			assert.equal(ui.document.querySelector("#assetWorkspace h2")?.textContent, "算法库");
			assert.equal(ui.document.querySelector("#assetWorkspace .asset-loading"), null);
			assert.equal(ui.requests.filter(request => request.url === url).length, 2);
			release(json({ algorithms: [] }));
			await settled();
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("opens a writable draft for an asset citation when viewing a read-only project", async () => {
		const ui = page();
		try {
			ui.detail.snapshot.readOnly = true;
			ui.assetResponses.set("/api/v2/model-assets/algorithms", async () => json({
				algorithms: [{ name: "WOE_LR", display_name: "WOE 评分卡", family: "scorecard" }], count: 1, families: [],
			}));
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-a");
			ui.document.querySelector("#modelAssetsGroup a[href$='#algorithms']").click();
			await settled();
			ui.document.getElementById("tryAlgoBtn").click();
			await settled();
			assert.equal(ui.document.getElementById("chatInput").disabled, false);
			assert.match(ui.app.attachmentDraft.getState().text, /WOE 评分卡/);
			assert.equal(ui.requests.some(request => request.options.method === "POST"), false);
		} finally { ui.app.attachmentDraft.dispose(); }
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
			const folder = () => ui.document.querySelector('#caseList .project-item[data-case="project-a"]');
			const chat = () => ui.document.querySelector('#caseList .branch-item[data-case="project-a"]');
			assert.equal(folder().getAttribute("aria-expanded"), "true");
			assert.ok(chat());
			folder().click();
			assert.equal(folder().getAttribute("aria-expanded"), "false");
			assert.equal(chat(), null);
			folder().click();
			assert.equal(folder().getAttribute("aria-expanded"), "true");
			assert.ok(chat());
			assert.equal(ui.streams.length, 1);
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
		ui.app.state.cases = [ui.detail.snapshot];
		await ui.app.selectCase("project-a");
		const older = ui.document.querySelectorAll("#caseList .project-folder .branch-item")[1] as any;
		assert.equal(Boolean(older.disabled), false);
		older.dispatchEvent(new ui.Event("click"));
		await settled();
		assert.match(ui.document.getElementById("chatStream")!.textContent || "", /较早历史和真实回答/);
		assert.equal(ui.document.querySelector("#caseList .branch-item.active")!.getAttribute("data-path"), files[1].path);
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
		ui.app.state.cases = [ui.detail.snapshot];
		await ui.app.selectCase("project-a");
		ui.app.attachmentDraft.setText("继续通用会话");
		const older = ui.document.querySelectorAll("#caseList .branch-item")[1] as any;
		assert.equal(Boolean(older.disabled), false);
		older.dispatchEvent(new ui.Event("click"));
		await settled();
		assert.match(ui.document.getElementById("chatStream")!.textContent || "", /不兼容的历史内容/);
		assert.equal(ui.document.getElementById("sendBtn")!.disabled, true);
		assert.equal(ui.closedStreams.length, 1);
		assert.equal(ui.requests.some(request => request.options.method === "POST"), false);
		const current = ui.document.querySelectorAll("#caseList .branch-item")[0] as any;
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

	it("renders enhanced markdown safely, collapsible thinking/steps, file previews and telemetry", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			const mdHtml = ui.app.renderMarkdown("> 核心结论\n\n1. 条目一\n2. 条目二\n\n[安全链接](https://example.com) [危险](javascript:alert(1)) ~~旧指标~~");
			assert.match(mdHtml, /<blockquote>\s*<p>核心结论<\/p>\s*<\/blockquote>/);
			assert.match(mdHtml, /<ol>\s*<li>条目一<\/li>/);
			assert.match(mdHtml, /href="https:\/\/example\.com"/);
			assert.doesNotMatch(mdHtml, /href="javascript:/);
			assert.match(mdHtml, /<del>旧指标<\/del>/);

			ui.conversation.messages = [
				{
					role: "assistant",
					thinking: "先检查输入变量。",
					text: "分析完毕。",
					toolCalls: [
						{ id: "ok1", name: "python_exec", args: { code: "print(1)", label: "打印数字" } },
						{ id: "err1", name: "dev_read", args: { path: "missing.txt" } },
					],
				},
				{ role: "toolResult", toolResult: { toolCallId: "ok1", isError: false, text: "1" } },
				{ role: "toolResult", toolResult: { toolCallId: "err1", isError: true, text: "文件不存在" } },
			];
			(ui.detail as any).artifacts = [
				{ name: "report.md", path: "workspace/report.md", size: 64, url: "/api/v2/cases/project-a/files?path=workspace%2Freport.md" },
				{ name: "metrics.csv", path: "workspace/metrics.csv", size: 48, url: "/api/v2/cases/project-a/files?path=workspace%2Fmetrics.csv" },
			];
			await ui.app.selectCase("project-a");
			assert.match(ui.document.querySelector(".thinking-block .thinking-content")?.textContent || "", /先检查输入变量/);
			const bodies = Array.from(ui.document.querySelectorAll(".step-card > .step-body")) as any[];
			assert.equal(bodies.length, 2);
			assert.equal(bodies[0].hasAttribute("hidden"), true);
			assert.equal(bodies[1].hasAttribute("hidden"), false);
			ui.document.querySelectorAll(".step-summary")[0].click();
			assert.equal(bodies[0].hasAttribute("hidden"), false);

			const links = Array.from(ui.document.querySelectorAll("#tab-delivery a")) as any[];
			assert.deepEqual(links.map((n) => n.getAttribute("href")), ui.detail.artifacts.map((f: any) => f.url));
			const previewBtns = Array.from(ui.document.querySelectorAll("#tab-delivery .preview-file-btn")) as any[];
			assert.equal(previewBtns.length, 2);
			previewBtns[0].click();
			await settled();
			assert.equal(ui.document.getElementById("artifactDrawer")!.hidden, false);
			assert.equal(ui.document.getElementById("drawerPreviewPane")!.hidden, false);
			assert.match(ui.document.getElementById("drawerPreviewBody")!.innerHTML, /<blockquote>/);
			ui.document.getElementById("expandFilePreviewBtn")!.click();
			assert.equal(ui.document.getElementById("filePreviewModal")!.hidden, false);
			assert.match(ui.document.getElementById("filePreviewBody")!.innerHTML, /<blockquote>/);
			previewBtns[1].click();
			await settled();
			assert.match(ui.document.getElementById("drawerPreviewBody")!.innerHTML, /<table>.*<td>0\.81<\/td>/s);
			ui.app.closeFilePreview();
			assert.equal(ui.document.getElementById("drawerPreviewPane")!.hidden, true);
			assert.equal(ui.document.getElementById("filePreviewModal")!.hidden, true);

			assert.match(ui.document.getElementById("tab-code")!.textContent || "", /运行 2 次.*工具调用 4 次/s);
			await ui.app.openSettingsModal();
			assert.match(ui.document.getElementById("settingsAboutBody")!.textContent || "", /表格风险建模/);
		} finally {
			ui.app.attachmentDraft.dispose();
		}
	});

	it("highlights fenced code safely, groups steps with vKnow auto-expand, shows KPI chips and filters projects", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			const codeHtml = ui.app.renderMarkdown("```python\ndef score(x):\n    return '<script>alert(1)</script>'\n```");
			assert.match(codeHtml, /class="code-block-head"/);
			assert.match(codeHtml, /class="code-copy-btn"/);
			assert.match(codeHtml, /class="tok-kw"/);
			assert.doesNotMatch(codeHtml, /<script>alert/);

			const vid = "vknow-abcdef01234567890123-1";
			ui.conversation.messages = [
				{
					role: "assistant",
					text: "",
					toolCalls: [
						{ id: "c1", name: "python_exec", args: { code: "print(1)", label: "步骤一" } },
						{ id: "c2", name: "dev_glob", args: { pattern: "*.py" } },
						{ id: "c3", name: "search_vknow", args: { query: "PSI" } },
					],
				},
				{ role: "toolResult", toolResult: { toolCallId: "c1", isError: false, text: "1" } },
				{ role: "toolResult", toolResult: { toolCallId: "c2", isError: false, text: "a.py" } },
				{ role: "toolResult", toolResult: { toolCallId: "c3", isError: false, details: { vknowStatus: "found", vknowSources: [{ id: vid, title: "PSI 规范", excerpt: "PSI < 0.1" }] } } },
				{ role: "assistant", text: `参考 [PSI 规范](#${vid})` },
			];
			(ui.detail as any).experienceCards = [
				{ id: "exp-1", name: "评分卡", text: "OOT AUC: 0.812, OOT KS: 0.435, PSI: 0.031", status: "pending", contentSha256: "s", canPublish: true },
			];
			await ui.app.selectCase("project-a");
			const group = ui.document.querySelector(".step-group")!;
			assert.ok(group);
			assert.equal(ui.document.querySelectorAll(".step-group .step-row").length, 3);
			group.querySelector(".step-group-toggle")!.click();
			assert.equal(group.classList.contains("is-collapsed"), true);
			ui.document.querySelector(`a[href="#${vid}"]`)!.click();
			assert.equal(group.classList.contains("is-collapsed"), false);
			assert.equal(ui.document.getElementById(vid)!.hasAttribute("open"), true);

			const pane = ui.document.getElementById("tab-delivery")!;
			assert.match(pane.querySelector(".exp-kpi-strip")?.textContent || "", /0\.812.*0\.435.*0\.031/s);
			assert.equal(pane.querySelector("b"), null);

			ui.app.state.cases = [
				{ caseId: "scorecard-q1", goal: "评分卡建模", createdAt: new Date().toISOString() },
				{ caseId: "eda-check", goal: "宽表体检", createdAt: new Date().toISOString() },
			];
			ui.app.state.cases && (ui.document.getElementById("caseSearchInput") as any);
			const search = ui.document.getElementById("caseSearchInput") as any;
			search.value = "scorecard";
			search.dispatchEvent(new ui.Event("input"));
			const visible = Array.from(ui.document.querySelectorAll("#caseList .project-item")) as any[];
			assert.equal(visible.length, 1);
			assert.equal(visible[0].getAttribute("data-case"), "scorecard-q1");
		} finally {
			ui.app.attachmentDraft.dispose();
		}
	});

	it("renders academic figure cards with captions, lightbox gallery, and grouped collapsible project files", async () => {
		const ui = page();
		try {
			ui.app.bindStaticEvents();
			(ui.detail as any).charts = [
				{
					filename: "001_dev.png",
					title: "开发验证 · ROC 与 KS",
					caption: "开发验证共 582 笔样本，AUC = 0.741、KS = 0.414。",
					size: 97122,
					url: "/api/v2/cases/project-a/charts/001_dev.png",
				},
				{
					filename: "002_oot.png",
					title: "跨期稳定性 · 分布与 PSI",
					caption: "跨期 PSI = 0.0353，判定为「分布稳定」。",
					size: 77819,
					url: "/api/v2/cases/project-a/charts/002_oot.png",
				},
			];
			(ui.detail as any).dataFiles = {
				dataset: { name: "dataset.csv", relPath: "inputs/dataset.csv", size: 1024 },
				dictionary: { name: "dictionary.xlsx", relPath: "inputs/dictionary.xlsx", size: 512 },
				rawFiles: [],
			};
			(ui.detail as any).artifacts = [
				{ name: "report_d083da21.md", relPath: "workspace/scorecard/report_d083da21.md", size: 2048 },
				{ name: "prep_ds1.py", relPath: "workspace/prep_ds1.py", size: 1024 },
				{ name: "dev.csv", relPath: "workspace/ds1_clean/dev.csv", size: 4096 },
				{ name: "model.json", relPath: "workspace/scorecard/models/d083da21bbe8497094e5521335bce67f/ca31f90cdae40c6ef8ae3e29dbf0cd50c56a40e0fb190b22b081ee08e9632206/model.json", size: 512 },
			];
			await ui.app.selectCase("project-a");

			// Academic figure plates in chronological order with Fig. badges and captions
			const figs = Array.from(ui.document.querySelectorAll("#tab-charts .fig-card")) as any[];
			assert.equal(figs.length, 2);
			assert.equal(figs[0].querySelector(".fig-badge")?.textContent, "Fig. 1");
			assert.equal(figs[1].querySelector(".fig-badge")?.textContent, "Fig. 2");
			assert.match(figs[0].querySelector(".fig-card-caption")?.textContent || "", /AUC = 0\.741/);

			// Sort toggle flips display order while keeping Fig. 1 / Fig. 2 numbering
			(ui.document.querySelector('[data-chart-sort="desc"]') as any).click();
			const descBadges = Array.from(ui.document.querySelectorAll("#tab-charts .fig-badge")).map((el: any) => el.textContent);
			assert.deepEqual(descBadges, ["Fig. 2", "Fig. 1"]);

			// Lightbox gallery navigation + caption + zoom
			(ui.document.querySelector("#tab-charts .fig-card-media img") as any).click();
			assert.equal(ui.document.getElementById("lightbox")!.hidden, false);
			assert.equal(ui.document.getElementById("lightboxFigBadge")!.textContent, "Fig. 2");
			assert.equal(ui.document.getElementById("lightboxCounter")!.textContent, "2 / 2");
			assert.match(ui.document.getElementById("lightboxCaption")!.textContent || "", /PSI = 0\.0353/);
			ui.document.getElementById("lightboxPrevBtn")!.click();
			assert.equal(ui.document.getElementById("lightboxFigBadge")!.textContent, "Fig. 1");
			ui.document.getElementById("lightboxZoomInBtn")!.click();
			assert.equal(ui.document.getElementById("lightboxZoomResetBtn")!.textContent, "125%");
			ui.document.getElementById("closeLightboxBtn")!.click();
			assert.equal(ui.document.getElementById("lightbox")!.hidden, true);

			// Grouped file display: outputs/inputs/tables open, internal model artifacts collapsed with shortened SHA paths
			const outputsGroup = ui.document.querySelector('#tab-experiments .file-group[data-file-group="outputs"]')!;
			const inputsGroup = ui.document.querySelector('#tab-experiments .file-group[data-file-group="inputs"]')!;
			const internalGroup = ui.document.querySelector('#tab-experiments .file-group[data-file-group="internal"]')!;
			assert.equal(outputsGroup.hasAttribute("open"), true);
			assert.equal(inputsGroup.hasAttribute("open"), true);
			assert.equal(internalGroup.hasAttribute("open"), false);
			assert.match(internalGroup.querySelector(".file-item-sub")?.textContent || "", /d083da…\/ca31f9…/);

			// Live search opens matching collapsed internal artifact group
			const fileSearch = ui.document.getElementById("filesSearchInput") as any;
			fileSearch.value = "model.json";
			fileSearch.dispatchEvent(new ui.Event("input"));
			const filteredInternal = ui.document.querySelector('#tab-experiments .file-group[data-file-group="internal"]')!;
			assert.equal(filteredInternal.hasAttribute("open"), true);
			assert.equal(ui.document.querySelectorAll("#tab-experiments .file-item-row").length, 1);
		} finally {
			ui.app.attachmentDraft.dispose();
		}
	});
});
