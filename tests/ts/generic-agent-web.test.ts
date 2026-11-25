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
	const requests: { url: string; options: any }[] = [], streams: string[] = [], errors: string[] = [];
	const detail = { snapshot: { caseId: "project-a", goal: "分析文件", readOnly: false }, dataFiles: { rawFiles: [], scratchTables: [] }, charts: [], cells: [], artifacts: [], capabilities: [] };
	const sandbox: Record<string, any> = {
		console, document, URL, File, Blob, FormData, setTimeout, clearTimeout,
		addEventListener: domWindow.addEventListener.bind(domWindow),
		EventSource: class { constructor(url: string) { streams.push(url); } addEventListener() {} close() {} },
		fetch: async (url: string, options = {}) => {
			requests.push({ url, options });
			if (url === "/api/v2/cases" && (options as any).method === "POST") return json({ caseId: "project-a" });
			if (url === "/api/v2/cases") return json({ cases: [detail.snapshot] });
			if (url === "/api/v2/settings") return json({ preferences: {} });
			return json({ detail, conversation: { sessionId: "session-a", messages: [], sessionFiles: [] } });
		},
		alert: (message: string) => errors.push(message), confirm: () => true,
	};
	sandbox.window = sandbox;
	sandbox.location = { href: "" };
	for (const name of ["chat-attachments.js", "agent-interactions.js"]) runInNewContext(readFileSync(web(name), "utf8"), sandbox, { timeout: 5000 });
	const source = readFileSync(web("app.js"), "utf8").replace(/  init\(\);\s*\}\)\(\);\s*$/, `
  globalThis.webTestApp = { state, attachmentDraft, questionDraft, bindStaticEvents, openNewCaseModal, renderComposerDraft, updateStreamingUI, selectCase, renderDeliveryTab, renderExperimentsTab,
    renderCapabilities: typeof renderCapabilities === "function" ? renderCapabilities : null, sendMessage, controlAgent, forkAt };
})();`);
	runInNewContext(source, sandbox, { filename: web("app.js"), timeout: 5000 });
	return { app: sandbox.webTestApp, document, requests, streams, errors, detail, Event: domWindow.Event };
}

async function settled() { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); }

describe("generic workbench", () => {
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
		it(`starts with no capabilities and submits only selected IDs with ${upload ? "files" : "a blank project"}`, async () => {
			const ui = page();
			ui.app.state.capabilities = [{ id: "tabular-risk-modeling", name: "表格风险建模", description: "评分卡与 XGBoost" }, { id: "other", name: "其他分析", description: "可选" }];
			assert.equal(typeof ui.app.renderCapabilities, "function", "The capability picker is missing");
			ui.app.bindStaticEvents();
			ui.app.openNewCaseModal(upload ? "upload" : "blank");
			const checks = Array.from(ui.document.querySelectorAll("#capabilityPicker input")) as any[];
			assert.equal(checks.length, 2);
			assert.equal(checks.some(n => n.checked), false);
			checks[0].checked = true;
			ui.document.getElementById("goalInput")!.value = "编写分析脚本";
			if (upload) Object.defineProperty(ui.document.getElementById("rawFilesInput"), "files", { value: [new File(["x\n1"], "data.csv", { type: "text/csv" })] });
			ui.document.getElementById("newCaseForm")!.dispatchEvent(new ui.Event("submit", { cancelable: true }));
			await settled();
			assert.deepEqual(ui.errors, []);
			const request = ui.requests.find(r => r.url === "/api/v2/cases" && r.options.method === "POST")!;
			assert.ok(request, ui.document.getElementById("createCaseError")!.textContent || "Creation did not reach the API");
			const ids = upload ? JSON.parse(request.options.body.get("capabilityIds")) : JSON.parse(request.options.body).capabilityIds;
			assert.deepEqual(ids, ["tabular-risk-modeling"]);
			if (upload) assert.equal(request.options.body.get("rawFiles").name, "data.csv");
			ui.app.openNewCaseModal();
			assert.equal((Array.from(ui.document.querySelectorAll("#capabilityPicker input")) as any[]).some(n => n.checked), false);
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
