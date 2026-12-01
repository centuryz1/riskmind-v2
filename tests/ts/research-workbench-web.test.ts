import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";
import { parseHTML } from "linkedom";

const web = (name: string) => fileURLToPath(new URL(`../../server/web/${name}`, import.meta.url));
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

function createResearchPage(initialResearch: any) {
	const { document: parsedDocument, window: domWindow } = parseHTML(readFileSync(web("index.html"), "utf8"));
	const document: any = parsedDocument;
	const requests: { url: string; options: any }[] = [];
	let currentResearch = structuredClone(initialResearch);
	const detail = {
		snapshot: { caseId: "project-rw", goal: "风控受控建模", readOnly: false },
		dataFiles: { rawFiles: [], scratchTables: [] },
		charts: [
			{
				filename: "001_scorecard-dev-roc-ks.png",
				title: "开发验证 · ROC 与 KS",
				caption: "AUC = 0.741",
				category: "review",
				url: "/api/v2/cases/project-rw/charts/001_scorecard-dev-roc-ks.png",
			},
		],
		cells: [],
		artifacts: [],
		capabilities: [],
	};
	const conversation = { sessionId: "session-rw", messages: [], sessionFiles: [] };

	const sandbox: Record<string, any> = {
		console,
		document,
		URL,
		URLSearchParams,
		File,
		Blob,
		FormData,
		setTimeout,
		clearTimeout,
		addEventListener: domWindow.addEventListener.bind(domWindow),
		EventSource: class {
			addEventListener() {}
			close() {}
		},
		fetch: async (url: string, options: any = {}) => {
			requests.push({ url, options });
			if (url === "/api/v2/cases") return json({ cases: [detail.snapshot] });
			if (url === "/api/v2/settings") return json({ preferences: {} });
			if (url === "/api/v2/capabilities") return json({ items: [] });
			if (url.endsWith("/telemetry")) return json({ available: false });
			if (url === "/api/v2/cases/project-rw/research") return json(currentResearch);
			if (url === "/api/v2/cases/project-rw/research/autonomy" && options.method === "POST") {
				const body = JSON.parse(options.body);
				currentResearch = { ...currentResearch, state: { ...currentResearch.state, autonomyMode: body.autonomyMode } };
				return json({ state: currentResearch.state });
			}
			if (url === "/api/v2/cases/project-rw/research/oot-lock" && options.method === "POST") {
				const body = JSON.parse(options.body);
				currentResearch = {
					...currentResearch,
					state: {
						...currentResearch.state,
						evalProtocol: { ...currentResearch.state.evalProtocol, ootLocked: body.ootLocked },
					},
				};
				return json({ state: currentResearch.state });
			}
			if (url === "/api/v2/cases/project-rw/research/guardrails" && options.method === "POST") {
				const body = JSON.parse(options.body);
				const rule = {
					id: "gr-user-1",
					name: body.name,
					category: "custom",
					expression: body.expression,
					description: body.name,
					source: "user",
					active: true,
					addedAt: "2026-12-01T00:00:00Z",
				};
				currentResearch = {
					...currentResearch,
					state: { ...currentResearch.state, guardrails: [...currentResearch.state.guardrails, rule] },
				};
				return json({ state: currentResearch.state, rule });
			}
			if (url.includes("/research/proposals/") && url.endsWith("/submit") && options.method === "POST") {
				currentResearch = {
					...currentResearch,
					state: {
						...currentResearch.state,
						proposalBatches: currentResearch.state.proposalBatches.map((b: any) => ({ ...b, status: "submitted" })),
					},
				};
				return json({ state: currentResearch.state, chat: { accepted: true, streaming: true } });
			}
			if (url === "/api/v2/cases/project-rw/research/report" && options.method === "POST") {
				return json({ reportPath: "workspace/research/review-report.md", markdown: "# 评审报告\n" });
			}
			if (url.includes("/files?path=workspace%2Fresearch%2Freview-report.md")) {
				return new Response("# 评审报告\n\n已通过全部红线。\n\n![开发验证](../../scratch/charts/001_scorecard-dev-roc-ks.png)\n\n![无效图片](../../scratch/charts/%2E%2E%2Fprivate.png)\n", { status: 200 });
			}
			if (url === "/api/v2/cases/project-rw/chat" && options.method === "POST") {
				return json({ accepted: true, streaming: true });
			}
			return json({ detail, conversation });
		},
		alert: () => {},
		confirm: () => true,
	};
	sandbox.window = sandbox;
	sandbox.location = { href: "", pathname: "/", search: "", hash: "" };
	sandbox.history = { pushState() {} };

	for (const script of document.querySelectorAll("script[src]")) {
		const name = script.getAttribute("src").slice(1);
		if (name !== "app.js") runInNewContext(readFileSync(web(name), "utf8"), sandbox, { timeout: 5000 });
	}
	const source = readFileSync(web("app.js"), "utf8").replace(
		/  init\(\);\s*\}\)\(\);\s*$/,
		`  globalThis.webTestApp = { state, bindStaticEvents, selectCase, renderResearchTab, renderProposalCard, attachmentDraft };\n})();`,
	);
	runInNewContext(source, sandbox, { filename: web("app.js"), timeout: 5000 });
	return { app: sandbox.webTestApp, document, requests, Event: domWindow.Event };
}

async function settled() {
	for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
}

describe("research workbench & proposal dock UI", () => {
	const sampleResearch = {
		builtinAntiPatterns: [{ code: "AP-01", title: "前置VIF误杀", consequence: "掉点", rule: "先L1" }],
		state: {
			schemaVersion: 1,
			autonomyMode: "copilot",
			championRunId: "EXP01",
			evalProtocol: { version: 1, primaryMetric: "oof_auc", secondaryMetrics: ["oof_ks", "max_vif"], ootLocked: true, notes: "", updatedAt: "" },
			guardrails: [
				{ id: "gr-mono", name: "100% 严格单调分箱", category: "interpretability", expression: "non_monotonic_count == 0", description: "单调", source: "system", active: true, addedAt: "" },
			],
			runs: [
				{
					id: "EXP01",
					title: "基线评分卡",
					parentId: null,
					kind: "anchor",
					changedAxis: "model",
					changeSummary: "5折单调WOE-LR",
					hypothesis: "建基线",
					evalProtocolVersion: 1,
					metrics: { oof_auc: 0.660, oof_ks: 0.250, max_vif: 2.1, non_monotonic_count: 0 },
					critic: { verdict: "passed", checkedAt: "", singleVariableOk: true, leakageOk: true, guardrailsPassed: 1, guardrailsTotal: 1, guardrailFailures: [], warnings: [], antiPatternHits: [], summary: "通过" },
					decision: "promoted",
					createdAt: "",
				},
				{
					id: "EXP02",
					title: "加趋势特征",
					parentId: "EXP01",
					kind: "ablation",
					changedAxis: "features",
					changeSummary: "仅追加平滑趋势组",
					hypothesis: "提升跨期稳定性",
					evalProtocolVersion: 1,
					metrics: { oof_auc: 0.683, oof_ks: 0.275, max_vif: 2.5, non_monotonic_count: 0 },
					deltaVsParent: { oof_auc: 0.023, oof_ks: 0.025 },
					bootstrapCi: { metric: "oof_auc", delta: 0.023, ciLow: 0.011, ciHigh: 0.035, significant: true },
					diff: { featuresAdded: ["fe_trend_slope"] },
					critic: { verdict: "passed", checkedAt: "", singleVariableOk: true, leakageOk: true, guardrailsPassed: 1, guardrailsTotal: 1, guardrailFailures: [], warnings: [], antiPatternHits: [], summary: "通过" },
					decision: "candidate",
					createdAt: "",
				},
			],
			beliefs: [
				{ id: "bel-1", kind: "verified", title: "平滑趋势有效", detail: "提升 +0.023", evidenceRunIds: ["EXP02"], status: "active", createdAt: "" },
			],
			proposalBatches: [
				{
					id: "prop-1",
					summary: "请选择下一步控制变量实验：",
					status: "pending",
					createdAt: "",
					proposals: [
						{ id: "opt-1", title: "淘汰高VIF特征", parentId: "EXP02", kind: "ablation", changedAxis: "features", changeSummary: "移除共线特征", hypothesis: "降低VIF", recommended: true, selected: true, status: "pending" },
						{ id: "opt-2", title: "反证：加回纯坏切片", parentId: "EXP02", kind: "falsification", changedAxis: "data", changeSummary: "加回纯坏切片", hypothesis: "验证污染影响", recommended: false, selected: false, status: "pending" },
					],
				},
			],
		},
	};

	it("renders actionable empty state with settings collapsed by default", async () => {
		const emptyResearch = {
			...sampleResearch,
			state: {
				...sampleResearch.state,
				championRunId: null,
				runs: [],
				beliefs: [],
				proposalBatches: [],
			},
		};
		const ui = createResearchPage(emptyResearch);
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-rw");
			await settled();

			const tabResearch = ui.document.getElementById("tab-research");
			assert.ok(tabResearch.querySelector(".rw-empty-card"));
			assert.equal(tabResearch.querySelector(".rw-empty-title").textContent, "还没有实验记录");
			assert.ok(tabResearch.querySelector('[data-rw-quickstart="baseline"]'));
			assert.ok(tabResearch.querySelector('[data-rw-quickstart="audit"]'));
			assert.equal(tabResearch.querySelector(".rw-settings-panel"), null);

			tabResearch.querySelector('[data-rw-quickstart="baseline"]').click();
			await settled();
			assert.ok(ui.requests.some((r) => r.url === "/api/v2/cases/project-rw/chat" && r.options.method === "POST"));
		} finally {
			ui.app.attachmentDraft.dispose();
		}
	});

	it("renders single-page version cards, hero charts, side-by-side comparison, collapsible settings, and proposal submission", async () => {
		const ui = createResearchPage(sampleResearch);
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-rw");
			await settled();

			// Proposal dock visible with 2 options and 1 preselected
			const proposalDock = ui.document.getElementById("proposalDock");
			assert.equal(proposalDock.hidden, false);
			assert.equal(ui.document.getElementById("proposalSelectedCount").textContent, "1");
			assert.equal(proposalDock.querySelector("form").getAttribute("aria-label"), "下一步建议");
			assert.equal(proposalDock.querySelectorAll("input[data-prop-id]").length, 2);

			// Single-page view renders Champion hero + both version cards + linked chart directly
			const tabResearch = ui.document.getElementById("tab-research");
			assert.ok(tabResearch.querySelector(".rw-champ-hero"));
			assert.equal(tabResearch.querySelectorAll(".rw-run-card").length, 2);
			assert.match(tabResearch.textContent, /EXP01/);
			assert.match(tabResearch.textContent, /EXP02/);
			assert.match(tabResearch.textContent, /\+0\.0230/);
			assert.equal(ui.document.getElementById("tabCountResearch").textContent, "2");
			assert.equal(tabResearch.querySelector(".rw-settings-panel"), null);

			// Champion hero displays linked diagnostic charts strip and opens lightbox directly
			const champThumb = tabResearch.querySelector(".rw-champ-chart-thumb");
			assert.ok(champThumb);
			champThumb.click();
			assert.equal(ui.document.getElementById("lightbox").hidden, false);
			ui.document.getElementById("closeLightboxBtn").click();

			// Check both runs to open side-by-side compare card
			const checks = Array.from(tabResearch.querySelectorAll("input[data-rw-compare]")) as any[];
			checks[0].checked = true;
			checks[0].dispatchEvent(new ui.Event("change"));
			checks[1].checked = true;
			checks[1].dispatchEvent(new ui.Event("change"));
			assert.ok(tabResearch.querySelector(".rw-compare-card"));
			assert.match(tabResearch.querySelector(".rw-compare-card").textContent, /同口径可比/);

			// Expand collapsible settings panel and add a rule
			tabResearch.querySelector("[data-rw-toggle-settings]").click();
			await settled();
			assert.ok(tabResearch.querySelector(".rw-settings-panel"));
			ui.document.getElementById("rwNewRuleName").value = "PSI超严限制";
			ui.document.getElementById("rwNewRuleExpr").value = "max_feature_psi < 0.05";
			ui.document.getElementById("rwAddRuleForm").dispatchEvent(new ui.Event("submit", { cancelable: true }));
			await settled();
			assert.match(tabResearch.textContent, /PSI超严限制/);

			// Toggle autonomy mode
			tabResearch.querySelector('[data-rw-autonomy="stage_cruise"]').click();
			await settled();
			assert.ok(ui.requests.some((r) => r.url.endsWith("/research/autonomy")));

			// Unlock OOT requires confirm modal
			tabResearch.querySelector("[data-rw-oot-toggle]").click();
			await settled();
			assert.equal(ui.document.getElementById("confirmModal").hidden, false);
			ui.document.getElementById("confirmModalOkBtn").click();
			await settled();
			assert.ok(ui.requests.some((r) => r.url.endsWith("/research/oot-lock")));

			// Submit proposal dock with second option checked too
			const propCb2 = proposalDock.querySelector('input[data-prop-id="opt-2"]');
			propCb2.checked = true;
			propCb2.dispatchEvent(new ui.Event("change"));
			assert.equal(ui.document.getElementById("proposalSelectedCount").textContent, "2");
			proposalDock.querySelector("form").dispatchEvent(new ui.Event("submit", { cancelable: true }));
			await settled();
			const subReq = ui.requests.find((r) => r.url.endsWith("/research/proposals/prop-1/submit"));
			assert.ok(subReq);
			assert.deepEqual(JSON.parse(subReq!.options.body).selectedIds, ["opt-1", "opt-2"]);
			assert.equal(proposalDock.hidden, true);

			// Generate review report from Champion hero -> opens illustrated file preview in drawer
			tabResearch.querySelector("[data-rw-export-report]").click();
			await settled();
			assert.ok(ui.requests.some((r) => r.url.endsWith("/research/report")));
			assert.equal(ui.document.getElementById("drawerPreviewPane").hidden, false);
			const figures = ui.document.getElementById("drawerPreviewBody").querySelectorAll("img.md-figure-img");
			assert.equal(figures.length, 1);
			assert.equal(figures[0].getAttribute("src"), "/api/v2/cases/project-rw/charts/001_scorecard-dev-roc-ks.png");
		} finally {
			ui.app.attachmentDraft.dispose();
		}
	});

	it("clears the previous project's experiment panel and pending proposals in a new conversation", async () => {
		const ui = createResearchPage(sampleResearch);
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-rw");
			assert.match(ui.document.getElementById("tab-research").textContent, /EXP01/);
			assert.equal(ui.document.getElementById("proposalDock").hidden, false);
			await ui.app.selectCase(null);
			assert.equal(ui.document.getElementById("tabCountResearch").textContent, "0");
			assert.doesNotMatch(ui.document.getElementById("tab-research").textContent, /EXP01|基线评分卡/);
			assert.equal(ui.document.getElementById("proposalDock").hidden, true);
			assert.equal(ui.document.getElementById("proposalDock").querySelector("form"), null);
		} finally { ui.app.attachmentDraft.dispose(); }
	});

	it("uses Chinese metric labels and correct improvement colors for smaller risk diagnostics", async () => {
		const research = structuredClone(sampleResearch);
		research.state.championRunId = "EXP02";
		research.state.evalProtocol.primaryMetric = "train_val_gap";
		research.state.runs[0].metrics = { oof_auc: .7, oof_ks: .3, max_vif: 2.5, non_monotonic_count: 0, train_val_gap: .04, train_auc: .76, max_feature_psi: .02 } as any;
		research.state.runs[1].metrics = { train_val_gap: .03, train_auc: .8, max_vif: 1.5, max_feature_psi: .03, feature_count: 10 } as any;
		research.state.runs[1].deltaVsParent = { train_val_gap: -.01, train_auc: .04, max_vif: -1, max_feature_psi: .01 } as any;
		const ui = createResearchPage(research);
		try {
			ui.app.bindStaticEvents();
			await ui.app.selectCase("project-rw");
			const panel = ui.document.getElementById("tab-research");
			assert.match(panel.querySelector('.rw-kpi-box[title="train_auc"]').textContent, /训练 AUC/);
			assert.ok(panel.querySelector('.rw-kpi-box[title="train_val_gap"] .rw-delta.is-pos'));
			assert.ok(panel.querySelector('.rw-kpi-box[title="max_vif"] .rw-delta.is-pos'));
			assert.ok(panel.querySelector('.rw-kpi-box[title="max_feature_psi"] .rw-delta.is-neg'));
			assert.doesNotMatch(panel.textContent, /显著/);
			for (const id of ["EXP01", "EXP02"]) {
				const checkbox = panel.querySelector(`input[data-rw-compare="${id}"]`);
				checkbox.checked = true;
				checkbox.dispatchEvent(new ui.Event("change"));
			}
			const compareRow = (key: string) => panel.querySelector(`.rw-compare-card td[title="${key}"]`).parentElement;
			assert.ok(compareRow("max_vif").querySelector(".rw-delta.is-pos"));
			assert.ok(compareRow("max_feature_psi").querySelector(".rw-delta.is-neg"));
		} finally { ui.app.attachmentDraft.dispose(); }
	});
});
