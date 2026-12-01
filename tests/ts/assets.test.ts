import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { AssetsService } from "../../extensions/riskmind-modeling/assets-service.ts";
import type { CaseService } from "../../extensions/riskmind-modeling/case-service.ts";
import type { AppConfig } from "../../extensions/riskmind-modeling/config.ts";

function assetBrowser(api: (url: string) => Promise<any>) {
  const elements = new Map<string, any>();
  const controls = new Map<string, any[]>();
  const topic = { dataset: { kbTopic: "feature_engineering" }, handlers: {} as Record<string, () => void>,
    addEventListener(name: string, fn: () => void) { this.handlers[name] = fn; } };
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", textContent: "", hidden: true, value: "",
      classList: { toggle() {} }, addEventListener() {}, querySelectorAll() { return []; } });
    return elements.get(id);
  }
  const window: any = {};
  const document = { getElementById: element, querySelectorAll(selector: string) {
    if (selector === "[data-kb-topic]") return [topic];
    const found: any[] = [];
    if (selector.startsWith(".")) for (const match of element("assetWorkspace").innerHTML.matchAll(/<button\b([^>]*)>/g)) {
      const classes = /class="([^"]*)"/.exec(match[1])?.[1].split(/\s+/) || [];
      if (!classes.includes(selector.slice(1))) continue;
      const dataset = Object.fromEntries([...match[1].matchAll(/data-([\w-]+)="([^"]*)"/g)]
        .map((attribute) => [attribute[1].replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase()), attribute[2]]));
      const control = { dataset, handlers: {} as Record<string, () => any>,
        addEventListener(name: string, fn: () => any) { this.handlers[name] = fn; } };
      found.push(control);
    }
    controls.set(selector, found);
    return found;
  } };
  const context = { window, document, URLSearchParams, console };
  runInNewContext(readFileSync(new URL("../../server/web/asset-results.js", import.meta.url), "utf8"), context);
  runInNewContext(readFileSync(new URL("../../server/web/assets.js", import.meta.url), "utf8"), context);
  const esc = (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  runInNewContext(readFileSync(new URL("../../server/web/asset-markdown.js", import.meta.url), "utf8"), { window });
  const renderMarkdown = window.RiskMindAssetMarkdown.renderMarkdown;
  window.RiskMindAssets.init({ api, esc, renderMarkdown,
    onEnterAssetView() {}, formatBytes: () => "", phaseLabel: (value: string) => value,
    getActiveCaseId: () => null, getActiveCaseDetail: () => null });
  return { assets: window.RiskMindAssets, workspace: element("assetWorkspace"), topic,
    detailBody: element("assetDetailBody"), click: (selector: string) => controls.get(selector)![0].handlers.click() };
}

const taxonomy = { topics: [{ key: "feature_engineering", name: "特征工程" }],
  subtopics: [{ key: "binning_woe", name: "分箱与 WOE", topic_key: "feature_engineering" }],
  natures: [{ key: "method", name: "方法规则" }], domains: [{ key: "tax", name: "税务" }] };

test("knowledge browsing consumes the original Chinese taxonomy and facet counts", async () => {
  const browser = assetBrowser(async (url) => {
    if (url.endsWith("summary")) return { counts: { kbPackages: 23 } };
    if (url.endsWith("taxonomy")) return taxonomy;
    return { items: [], total: 23, facets: { topics: [{ key: "feature_engineering", n: 23 }],
      subtopics: [{ key: "binning_woe", n: 7 }] } };
  });
  await browser.assets.openAsset("knowledge");
  assert.match(browser.workspace.innerHTML, /data-kb-topic="feature_engineering"[^>]*>\s*<span>特征工程<\/span><small>23<\/small>/);
  assert.match(browser.workspace.innerHTML, />方法规则<\/option>/);
  assert.match(browser.workspace.innerHTML, />税务<\/option>/);
  browser.topic.handlers.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(browser.workspace.innerHTML, /data-kb-sub="binning_woe"[^>]*>分箱与 WOE <small>7<\/small>/);
});

test("a slow asset response cannot replace the page selected after it", async () => {
  let release!: (value: unknown) => void;
  const pending = new Promise((resolve) => { release = resolve; });
  const browser = assetBrowser(async (url) => {
    if (url.endsWith("summary")) return { counts: {} };
    if (url.endsWith("algorithms")) return pending;
    return { catalog: [], projects: [], counts: {} };
  });
  const earlier = browser.assets.openAsset("algorithms");
  await browser.assets.openAsset("samples");
  const samplePage = browser.workspace.innerHTML;
  release({ algorithms: [], families: [] });
  await earlier;
  assert.equal(browser.workspace.innerHTML, samplePage);
});

test("results bind development metrics and PSI to the selected validated model", async () => {
  const caseService = { listCases: () => [{ caseId: "case-one", goal: "评分卡", phase: "VALIDATED" }],
    getCaseDetail: () => ({ experiments: [
      { model_id: "selected-lr", algorithm: "WOE_LR", kind: "FORMAL", feature_count: 8, oof: { auc: 0.72, ks: 0.31 } },
      { model_id: "explore-tree", algorithm: "XGBOOST", kind: "FORMAL", feature_count: 24, oof: { auc: 0.91, ks: 0.62 } },
    ], snapshot: { selectedModelId: "selected-lr", validated: true }, dataFiles: {}, planSummary: {},
      validation: { model: { model_id: "selected-lr", algorithm: "WOE_LR" }, metrics: { auc: 0.71, ks: 0.3 },
        stability: { detail: { pd_psi: 0.12 } } }, delivery: {}, scoringFiles: [] }) } as unknown as CaseService;
  const config = { repoRoot: process.cwd(), presets: [] } as unknown as AppConfig;
  const service = new AssetsService(config, caseService);
  try {
    const results = await service.getResults();
    assert.equal(results.v2[0].primaryAlgorithm, "WOE_LR");
    assert.equal(results.v2[0].featureCount, 8);
    assert.equal(results.v2[0].bestOofAuc, 0.72);
    assert.equal(results.v2[0].valPsi, 0.12);
  } finally { service.dispose(); }
});

function projectBrowser(api: (url: string) => Promise<any>) {
  const elements = new Map<string, any>();
  const controls = new Map<string, any>();
  const workspace = { innerHTML: "" };
  let detail: any = null;
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, { handlers: {} as Record<string, (event: any) => void>,
      addEventListener(name: string, fn: (event: any) => void) { this.handlers[name] = fn; } });
    return elements.get(id);
  }
  const document = { getElementById: element, querySelectorAll(selector: string) {
    const attribute = selector.slice(1, -1);
    const result: any[] = [];
    for (const match of workspace.innerHTML.matchAll(/<button\b([^>]*)>/g)) {
      const value = new RegExp(`${attribute}="([^"]*)"`).exec(match[1]);
      if (!value) continue;
      const control = { dataset: { [attribute.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())]: value[1] },
        handlers: {} as Record<string, () => void>, addEventListener(name: string, fn: () => void) { this.handlers[name] = fn; } };
      controls.set(`${attribute}:${value[1]}`, control);
      result.push(control);
    }
    return result;
  } };
  const window: any = {};
  runInNewContext(readFileSync(new URL("../../server/web/asset-projects.js", import.meta.url), "utf8"),
    { window, document, URLSearchParams });
  window.RiskMindAssetProjects.init({ api, esc: (v: unknown) => String(v ?? ""), isProjectView: () => true,
    pageHead: (title: string) => `<h2>${title}</h2>`, renderWorkspace: (html: string) => { workspace.innerHTML = html; },
    openDetailModal: (value: any) => { detail = value; }, renderBinBars: () => "" });
  return { projects: window.RiskMindAssetProjects, workspace,
    click: (attribute: string, value: string) => controls.get(`${attribute}:${value}`).handlers.click(),
    change: (id: string, value: string, event = "change") => element(id).handlers[event]({ target: { value } }),
    detail: () => detail };
}

test("changing a project snapshot keeps its experiment metrics with that snapshot", async () => {
  const project = { source: "v1", store: "archive", project_id: "p-one", name: "样本项目" };
  const browser = projectBrowser(async (url) => {
    if (url.endsWith("/projects")) return { items: [project] };
    const snapshotId = new URL(url, "http://localhost").searchParams.get("snapshotId") || "d-a";
    return { project: { ...project, snapshot_id: snapshotId }, snapshots: [{ snapshot_id: "d-a", column_count: 1 },
      { snapshot_id: "d-b", column_count: 1 }], snapshot: {}, versions: [], fields: [{ field_name: "income", description: snapshotId }],
      indicator_experiments: [{ id: "exp-a", revision: "r1", snapshot_id: "d-a", label: "WOE_LR", trained: true, params: {},
        metrics: [{ field_name: "income", iv: 0.11, selected: true }] },
      { id: "exp-b", revision: "r1", snapshot_id: "d-b", label: "WOE_LR", trained: true, params: {},
        metrics: [{ field_name: "income", iv: 0.77, selected: true }] }] };
  });
  await browser.projects.show("indicators");
  browser.click("data-project", "v1:archive:p-one");
  await new Promise((resolve) => setImmediate(resolve));
  browser.click("data-ind-project-tab", "experiments");
  assert.match(browser.workspace.innerHTML, /0\.1100/);
  browser.change("projectSnapshot", "d-b");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(browser.workspace.innerHTML, /0\.7700/);
  assert.doesNotMatch(browser.workspace.innerHTML, /0\.1100/);
  browser.click("data-project-field", "income");
  assert.match(browser.detail().bodyHtml, /d-b/);
  assert.match(browser.detail().bodyHtml, /0\.7700/);
});

test("project field browsing includes fields beyond the first server page", async () => {
  const fields = Array.from({ length: 250 }, (_, i) => ({ field_name: `field_${i}`, iv: i / 1000 }));
  const browser = projectBrowser(async (url) => {
    if (url.endsWith("/projects")) return { items: [{ source: "v2", caseId: "live", project_id: "live", name: "实时项目" }] };
    if (url.startsWith("/api/v2/cases/")) return { detail: { dataFiles: {} } };
    const offset = Number(new URL(url, "http://localhost").searchParams.get("offset") || 0);
    return { items: fields.slice(offset, offset + 200), has_more: offset + 200 < fields.length };
  });
  await browser.projects.show("indicators");
  browser.click("data-project", "v2::live");
  await new Promise((resolve) => setImmediate(resolve));
  browser.click("data-ind-project-tab", "fields");
  browser.change("projectFieldSearch", "field_249", "input");
  assert.match(browser.workspace.innerHTML, /field_249/);
  assert.match(browser.workspace.innerHTML, /0\.2490/);
});

test("re-entering project assets includes projects created since the previous visit", async () => {
  const items = [{ source: "v2", caseId: "before", project_id: "before", name: "已有项目" }];
  const browser = projectBrowser(async (url) => {
    assert.equal(url, "/api/v2/assets/projects");
    return { items: [...items] };
  });
  await browser.projects.show("samples");
  items.push({ source: "v2", caseId: "after", project_id: "after", name: "刚刚创建的项目" });
  await browser.projects.show("samples");
  assert.match(browser.workspace.innerHTML, /刚刚创建的项目/);
});

async function archivedReport(markdown: string) {
  const browser = assetBrowser(async (url) => {
    if (url.endsWith("summary")) return { counts: {} };
    if (url.endsWith("/results")) return { v2: [], v1: [{ store: "archive", run_id: "run-one", revision: "r1",
      project_name: "归档项目", status: "completed", has_report: true }], counts: { v1: 1, v2: 0 } };
    assert.equal(url, "/api/v2/assets/results/v1-report?store=archive&runId=run-one&revision=r1");
    return { markdown, filename: "model_report.md" };
  });
  await browser.assets.openAsset("results");
  await browser.click(".res-v1-report-btn");
  return browser.detailBody.innerHTML;
}

test("archived report measurements render as closed disclosures with escaped content", async () => {
  const html = await archivedReport([
    "# 验证结论", "AUC 为 0.79", "<details><summary>完整测量 <img src=x onerror=alert(1)></summary>",
    "```json", '{"note":"</details>","source":"<script>alert(1)</script>"}', "```", "</details>", "## 后续结论",
  ].join("\n"));
  assert.match(html, /<details\b[^>]*><summary>完整测量 &lt;img/);
  assert.doesNotMatch(html, /<details\b[^>]*\bopen\b|<img\b|<script\b/);
  assert.match(html, /<pre><code[^>]*>[\s\S]*&lt;\/details&gt;[\s\S]*<\/code><\/pre>\s*<\/details>/);
  assert.match(html, /<h2>后续结论<\/h2>/);
});

test("literal disclosure examples in report code blocks remain escaped", async () => {
  const html = await archivedReport("```html\n<details><summary>示例</summary>\n正文\n</details>\n```");
  assert.doesNotMatch(html, /<details\b/);
  assert.match(html, /<pre><code[^>]*>&lt;details&gt;&lt;summary&gt;示例/);
});

function resultBrowser(api: (url: string) => Promise<any>, charts = false) {
  const elements = new Map<string, any>();
  const controls = new Map<string, any[]>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { innerHTML: "", value: "", scrollTop: 0,
      handlers: {} as Record<string, (event: any) => void>, addEventListener(name: string, fn: (event: any) => void) { this.handlers[name] = fn; }, scrollIntoView() {} });
    return elements.get(id);
  };
  const document = { getElementById: element, querySelectorAll(selector: string) {
    const found: any[] = [];
    for (const match of element("assetWorkspace").innerHTML.matchAll(/<button\b([^>]*)>/g)) {
      const classes = /class="([^"]*)"/.exec(match[1])?.[1].split(/\s+/) || [];
      if (!selector.startsWith(".") || !classes.includes(selector.slice(1))) continue;
      const dataset = Object.fromEntries([...match[1].matchAll(/data-([\w-]+)="([^"]*)"/g)]
        .map((a) => [a[1].replace(/-([a-z])/g, (_: string, c: string) => c.toUpperCase()), a[2]]));
      const control = { dataset, handlers: {} as Record<string, () => any>,
        addEventListener(name: string, fn: () => any) { this.handlers[name] = fn; } };
      found.push(control);
    }
    controls.set(selector, found);
    return found;
  } };
  const window: any = {};
  const context = { window, document, URLSearchParams, console };
  runInNewContext(readFileSync(new URL("../../server/web/asset-markdown.js", import.meta.url), "utf8"), context);
  const esc = window.RiskMindAssetMarkdown.esc;
  const previews: { file: any; caseId: string }[] = [];
  let detailRequest = 0;
  runInNewContext(readFileSync(new URL("../../server/web/asset-results.js", import.meta.url), "utf8"),
    context);
  if (charts) {
    runInNewContext(readFileSync(new URL("../../server/web/asset-result-charts.js", import.meta.url), "utf8"), context);
    window.RiskMindResultCharts.init({ esc });
  }
  window.RiskMindAssetResults.init({ api, esc, isActive: () => true,
    renderBinBars: () => "",
    renderAssetMarkdown: window.RiskMindAssetMarkdown.renderMarkdown,
    openDetailModal: ({ bodyHtml }: { bodyHtml: string }) => { detailRequest++; element("assetDetailBody").innerHTML = bodyHtml; },
    getDetailRequest: () => detailRequest,
    isDetailCurrent: (request: number) => request === detailRequest,
    onPreviewFile: (file: any, caseId: string) => previews.push({ file, caseId }),
    renderWorkspace: (html: string) => { element("assetWorkspace").innerHTML = html; },
    pageHead: (title: string, controls: string) => `<h2>${title}</h2>${controls}` });
  return { results: window.RiskMindAssetResults, workspace: element("assetWorkspace"), detailBody: element("assetDetailBody"), previews,
    click: (selector: string, index = 0) => controls.get(selector)![index].handlers.click(),
    search: (value: string) => element("resultFeatureSearch").handlers.input({ target: { value } }),
    metric: (value: string) => element("resultFeatureMetric").handlers.change({ target: { value } }) };
}

const resultFixture = { v2: [], v1: [
  { store: "archive", project_id: "p-one", project_name: "税票贷", run_id: "r-one", revision: "r1", status: "completed",
    primary_experiment_id: "e-lr", experiments: [
      { experiment_id: "e-lr", algorithm: "WOE_LR", selected_feature_count: 8, cv_auc: 0.72 },
      { experiment_id: "e-tree", algorithm: "XGBOOST", selected_feature_count: 12, cv_auc: 0.8 } ],
    validations: [ { experiment_id: "e-lr", algorithm: "WOE_LR", val_auc: 0.71, val_ks: 0.3 },
      { experiment_id: "e-tree", algorithm: "XGBOOST", val_auc: 0.77, val_ks: 0.4 } ] },
  { store: "archive", project_id: "p-two", project_name: "个体户", run_id: "r-two", revision: "r1", status: "incomplete",
    experiments: [], validations: [] },
], counts: { v1: 2, v2: 0 } };

function currentResultFixture(differentSample = false) {
  const models = ["scorecard", "xgboost"].map((family, index) => ({ model_id: `model-${family}`, family,
    algorithm: index ? "XGBOOST" : "WOE_LR", title: "基线", revision: `r${index + 1}`, activeScope: true,
    frozen: true, verified: true, evidenceWarnings: [], model_sha256: `sha-${family}`, scopeFingerprint: "same-scope",
    selected_features: index ? ["turnover", "balance"] : ["turnover"], feature_count: index ? 2 : 1,
    params: {}, terms: { target: "bad", label_definition: "bad=1", sample_unit: "application" },
    development: { auc: index ? .81 : .71, ks: .3, rows: 1200, sample_count: 1200 },
    feature_details: [{ feature_id: "turnover", iv: .2, importance: index ? 5 : undefined }],
    evaluations: [
      { id: "development", label: "开发验证", verified: true, sampleFingerprint: differentSample && index ? "other-sample" : "same-sample",
        metrics: { auc: index ? .81 : .71, ks: .3, sample_count: 1200, roc_curve: [{ fpr: 0, tpr: 0 }, { fpr: 1, tpr: 1 }] }, stability: {} },
      { id: "oot", label: "独立 OOT", verified: true, sampleFingerprint: "oot-sample", metrics: { auc: index ? .8 : .7, ks: .29, sample_count: 300 }, stability: { pd_psi: { psi: .02 } } },
    ], artifacts: [{ name: "model.json", path: `workspace/${family}/model.json`, size: 200, url: `/api/v2/cases/current/files?path=workspace/${family}/model.json` }],
  }));
  return { models, data: { v1: [], v2: [{ caseId: "current", models }] },
    detail: { currentModels: models, experiments: [], research: { championRunId: "EXP01", runs: [{ id: "EXP01", title: "锚点", hypothesis: "实体隔离", changeSummary: "开发验证", metrics: { oof_auc: .73 }, decision: "promoted" }] } } };
}

test("current version dashboards switch evaluation samples and expose that version's downloads", async () => {
  const fixture = currentResultFixture();
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? fixture.data : fixture.detail, true);
  await browser.results.show();
  assert.match(browser.workspace.innerHTML, /result-table/);
  await browser.click(".result-open-model", 1);
  assert.match(browser.workspace.innerHTML, /ROC 曲线/);
  assert.match(browser.workspace.innerHTML, /<dt>AUC<\/dt><dd>0\.8100/);
  await browser.click(".result-evaluation-button", 1);
  assert.match(browser.workspace.innerHTML, /<dt>AUC<\/dt><dd>0\.8000/);
  assert.doesNotMatch(browser.workspace.innerHTML, /0\.7100|0\.7000/);
  await browser.click(".result-section-button", 3);
  assert.match(browser.workspace.innerHTML, /workspace\/xgboost\/model\.json/);
  assert.doesNotMatch(browser.workspace.innerHTML, /workspace\/scorecard\/model\.json/);
  const summary = browser.workspace.innerHTML.match(/download="[^"]*模型摘要\.md" href="data:text\/plain;charset=utf-8,([^"]+)"/)?.[1];
  assert.ok(summary);
  assert.match(decodeURIComponent(summary), /sha-xgboost/);
  assert.doesNotMatch(decodeURIComponent(summary), /sha-scorecard/);
});

test("model comparison calculates differences only for verified identical samples and scopes", async () => {
  for (const { differentSample, differentScope } of [
    { differentSample: false, differentScope: false },
    { differentSample: true, differentScope: false },
    { differentSample: false, differentScope: true },
  ]) {
    const fixture = currentResultFixture(differentSample);
    if (differentScope) fixture.models[1].scopeFingerprint = "other-scope";
    const browser = resultBrowser(async () => fixture.data);
    await browser.results.show();
    await browser.click(".result-compare-toggle", 0);
    await browser.click(".result-compare-toggle", 1);
    await browser.click(".result-compare-open");
    const developmentRow = browser.workspace.innerHTML.match(/<tr><th scope="row">开发 AUC<\/th>.*?<\/tr>/)?.[0];
    const ootRow = browser.workspace.innerHTML.match(/<tr><th scope="row">独立 OOT AUC<\/th>.*?<\/tr>/)?.[0];
    assert.ok(developmentRow);
    assert.ok(ootRow);
    if (differentSample || differentScope) assert.doesNotMatch(developmentRow, /较首列/);
    else assert.match(developmentRow, /较首列 \+0\.1000/);
    if (differentScope) assert.doesNotMatch(ootRow, /较首列/);
    else assert.match(ootRow, /较首列 \+0\.1000/);
    assert.match(browser.workspace.innerHTML, /导出对比/);
    await browser.click(".result-compare-back");
    assert.match(browser.workspace.innerHTML, /已选 2 个模型/);
  }
});

test("project results expose each model and keep unfinished tasks without empty metric cards", async () => {
  const browser = resultBrowser(async () => resultFixture);
  await browser.results.show();
  assert.match(browser.workspace.innerHTML, /0\.7100/);
  assert.match(browser.workspace.innerHTML, /0\.7700/);
  assert.equal((browser.workspace.innerHTML.match(/class="result-open-model"/g) || []).length, 2);
  await browser.click(".result-project-button", 1);
  assert.doesNotMatch(browser.workspace.innerHTML, /0\.7100|0\.7700|验证 AUC/);
  assert.match(browser.workspace.innerHTML, /未完成/);
});

test("the dashboard pairs a validation with its exact experiment rather than another model of that algorithm", async () => {
  const browser = resultBrowser(async (url) => {
    if (url.endsWith("/results")) return resultFixture;
    assert.equal(url, "/api/v2/assets/results/v1-detail?store=archive&runId=r-one&revision=r1");
    return { run_id: "r-one", revision: "r1", features: [], records: [], experiments: [
      { experiment_id: "e-tree", algorithm: "XGBOOST", cv_metrics: { auc: 0.8 } },
      { experiment_id: "unrelated", algorithm: "XGBOOST", cv_metrics: { auc: 0.99 } } ],
      validations: [{ experiment_id: "e-tree", algorithm: "XGBOOST", metrics: { auc: 0.77, ks: 0.4 } }] };
  });
  await browser.results.show();
  await browser.click(".result-open-model", 1);
  assert.match(browser.workspace.innerHTML, /0\.7700/);
  assert.match(browser.workspace.innerHTML, /0\.8000/);
  assert.doesNotMatch(browser.workspace.innerHTML, /0\.9900/);
});

test("a delayed model detail cannot overwrite a different selected project", async () => {
  let release!: (value: any) => void;
  const pending = new Promise((resolve) => { release = resolve; });
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? resultFixture : pending);
  await browser.results.show();
  const opening = browser.click(".result-open-model");
  await browser.click(".result-back-button");
  await browser.click(".result-project-button", 1);
  const secondProject = browser.workspace.innerHTML;
  release({ run_id: "r-one", revision: "r1", experiments: [], validations: [], features: [], records: [] });
  await opening;
  assert.equal(browser.workspace.innerHTML, secondProject);
});

test("archived diagnostic bin rates retain their percentage units in the variable table", async () => {
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? resultFixture : {
    run_id: "r-one", revision: "r1", experiments: [{ experiment_id: "e-lr", algorithm: "WOE_LR", selected_features: ["revenue"] }],
    validations: [], records: [], features: [{ feature_id: "revenue", indicator_name: "营业收入", iv: 0.24,
      bins: [{ label: "B01", rate: 0 }, { label: "B02", rate: 3.22 }] }],
  });
  await browser.results.show();
  await browser.click(".result-open-model");
  await browser.click(".result-section-button", 1);
  assert.match(browser.workspace.innerHTML, /<td>0\.0%<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>3\.2%<\/td>/);
  assert.doesNotMatch(browser.workspace.innerHTML, /<th>WOE<\/th>|322\.0%/);
});

test("variable details use the selected frozen model's bins and coefficient", async () => {
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? resultFixture : {
    run_id: "r-one", revision: "r1", experiments: [{ experiment_id: "e-lr", algorithm: "WOE_LR", selected_features: ["revenue"] }],
    validations: [], records: [], features: [{ feature_id: "revenue", indicator_name: "营业收入", iv: 0.24,
      bins: [{ label: "B01", rate: 3.22 }] }], frozen_models: [
      { algorithm: "WOE_LR", experiment: { experiment_id: "unrelated" }, features: [{ feature_id: "revenue", coefficient: 9.99 }] },
      { algorithm: "WOE_LR", experiment: { experiment_id: "e-lr" }, features: [{ feature_id: "revenue", iv: 0.12, coefficient: 0.35,
        bins: [{ bin_id: "R000", label: "x ≤ 1000", sample_count: 25, bad_rate: 0.2, woe: 0.7 }] }] },
    ],
  });
  await browser.results.show();
  await browser.click(".result-open-model");
  await browser.click(".result-section-button", 1);
  assert.match(browser.workspace.innerHTML, /x ≤ 1000/);
  assert.match(browser.workspace.innerHTML, /<td>25<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>20\.0%<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>0\.7000<\/td>/);
  assert.match(browser.workspace.innerHTML, /0\.3500/);
  assert.doesNotMatch(browser.workspace.innerHTML, /9\.9900|<td>3\.2%<\/td>/);
});

test("current model dashboards preserve the saved PSI distribution bins", async () => {
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? { v1: [], v2: [{ caseId: "current", validated: true,
    validatedModelId: "m-lr", primaryAlgorithm: "WOE_LR", valAuc: 0.71, valKs: 0.3, valPsi: 0.02,
    experiments: [{ model_id: "m-lr", algorithm: "WOE_LR", oof: { auc: 0.72, ks: 0.31 } }] }] } : {
      experiments: [{ model_id: "m-lr", algorithm: "WOE_LR", oof: { auc: 0.72, ks: 0.31 } }],
      validation: { model: { model_id: "m-lr", algorithm: "WOE_LR" }, metrics: { auc: 0.71, ks: 0.3 },
        stability: { pd_psi: { psi: 0.02, bins: [{ bin_id: "B0", expected_rate: 0.2, actual_rate: 0.21,
          expected_count: 20, actual_count: 21 }] } } },
    }, true);
  await browser.results.show();
  await browser.click(".result-open-model");
  assert.match(browser.workspace.innerHTML, /预测概率分布/);
  assert.match(browser.workspace.innerHTML, /开发基线 20\.0%/);
  assert.match(browser.workspace.innerHTML, /独立验证 21\.0%/);
});

test("current model result cards retain nested PSI values and validation sample counts", async () => {
  const detail = { experiments: [{ model_id: "m-one", algorithm: "WOE_LR", kind: "FORMAL", oof: { auc: .8, ks: .4 } }],
    snapshot: { selectedModelId: "m-one", validated: true }, dataFiles: {}, delivery: {},
    validation: { model: { model_id: "m-one", algorithm: "WOE_LR" }, metrics: { auc: .79, ks: .39, sample_count: 1200 },
      stability: { pd_psi: { psi: .034 } } } };
  const service = new AssetsService({ pythonExe: "python", assetsBridgeScriptPath: "", presets: [] }, {
    caseRoot: () => "", listCases: () => [{ caseId: "project" }], getCaseDetail: () => detail });
  const data = await service.getResults();
  assert.equal(data.v2[0].valPsi, .034);
  assert.equal(data.v2[0].valSampleCount, 1200);
  const browser = resultBrowser(async () => data);
  await browser.results.show();
  assert.match(browser.workspace.innerHTML, /验证样本 <b>1,200<\/b>/);
});

test("an empty variable search clears the previous variable's profile", async () => {
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? resultFixture : {
    run_id: "r-one", revision: "r1", experiments: [{ experiment_id: "e-lr", algorithm: "WOE_LR", selected_features: ["revenue"] }],
    validations: [], records: [], features: [{ feature_id: "revenue", indicator_name: "营业收入", iv: .2, bins: [{ label: "B01", rate: 3 }] }],
  });
  await browser.results.show();
  await browser.click(".result-open-model");
  await browser.click(".result-section-button", 1);
  browser.search("nonexistent");
  assert.match(browser.workspace.innerHTML, /没有匹配的变量/);
  assert.doesNotMatch(browser.workspace.innerHTML, /<h4>营业收入<\/h4>|分箱事件率/);
});

test("switching from a tree importance ranking to a scorecard resets to a supported metric", async () => {
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? resultFixture : {
    run_id: "r-one", revision: "r1", experiments: [
      { experiment_id: "e-lr", algorithm: "WOE_LR", selected_features: ["revenue"] },
      { experiment_id: "e-tree", algorithm: "XGBOOST", selected_features: ["revenue"], diagnostics: { explanation: { values: { revenue: .7 } } } },
    ], validations: [], records: [], features: [{ feature_id: "revenue", iv: .24 }],
  });
  await browser.results.show();
  await browser.click(".result-open-model", 1);
  await browser.click(".result-section-button", 1);
  browser.metric("importance");
  assert.match(browser.workspace.innerHTML, /<strong>0\.700<\/strong>/);
  await browser.click(".result-back-button");
  await browser.click(".result-open-model", 0);
  await browser.click(".result-section-button", 1);
  assert.match(browser.workspace.innerHTML, /<strong>0\.240<\/strong>/);
  assert.match(browser.workspace.innerHTML, /value="iv" selected/);
});

test("scorecard results show Chinese business definitions, training bins and separate development and OOT strategies", async () => {
  const fixture = currentResultFixture();
  const model: any = fixture.models[0];
  model.feature_details = [{ feature_id: "turnover", indicator_name: "营业收入", definition: "申请日前 12 个月营业收入合计", unit: "元",
    iv: .24, iv_source: "screening", missing_rate: .04, missing_rate_dev: .06, psi_dev: .034, coefficient: .4, vif: 1.7,
    bins: [{ bin_id: "R01", label: "收入 ≤ 1000", sample_count: 10, bad_rate: .2, woe: .7, points: -14.25 }] }];
  model.scorecard = { base_points: 420.5, score_scale: { base_score: 600, pdo: 20, good_bad_odds: 20 } };
  model.strategyCutoffs = {
    development: [{ approval_rate: .8, cutoff_score: 600, approved_count: 960, approved_bad_rate: .02, rejected_bad_rate: .2, bad_capture_rate: .7, bad_rate_reduction: .4 }],
    oot: [{ approval_rate: .8, cutoff_score: 570, approved_count: 240, approved_bad_rate: .03, rejected_bad_rate: .15, bad_capture_rate: .5, bad_rate_reduction: .3 }],
  };
  model.artifacts.push({ name: "scorecard_scale_r1.csv", path: "workspace/scorecard/scorecard_scale_r1.csv", size: 200,
    url: "/api/v2/cases/current/files?path=workspace/scorecard/scorecard_scale_r1.csv" });
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? fixture.data : fixture.detail);
  await browser.results.show();
  await browser.click(".result-open-model", 0);
  await browser.click(".result-section-button", 1);
  assert.match(browser.workspace.innerHTML, /<h4>营业收入<\/h4>/);
  assert.match(browser.workspace.innerHTML, /申请日前 12 个月营业收入合计/);
  assert.match(browser.workspace.innerHTML, /筛查 IV/);
  assert.match(browser.workspace.innerHTML, /训练→开发 PSI<\/dt><dd>0\.0340/);
  assert.doesNotMatch(browser.workspace.innerHTML, /验证 PSI<\/dt>/);
  assert.match(browser.workspace.innerHTML, /<th>训练坏率<\/th>/);
  assert.match(browser.workspace.innerHTML, /<td>20\.0%<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>-14\.25<\/td>/);

  await browser.click(".result-section-button", 4);
  assert.match(browser.workspace.innerHTML, /评分卡刻度表/);
  assert.match(browser.workspace.innerHTML, /基础分<\/dt><dd>420\.50/);
  assert.match(browser.workspace.innerHTML, /好坏比翻倍时，分数增加 20 分/);
  assert.match(browser.workspace.innerHTML, /<td>600\.00<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>70\.0%<\/td>/);
  await browser.click(".result-strategy-button", 1);
  assert.match(browser.workspace.innerHTML, /<td>570\.00<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>50\.0%<\/td>/);
  assert.doesNotMatch(browser.workspace.innerHTML, /<td>600\.00<\/td>/);
});

test("scorecard tables format saved category and missing bins while retaining field identities and interval boundaries", async () => {
  const fixture = currentResultFixture();
  const model: any = fixture.models[0];
  model.selected_features = ["anchor_buyer_credit_tier", "anchor_buyer_revenue_share"];
  model.feature_details = [
    { feature_id: "anchor_buyer_credit_tier", indicator_name: "核心买方信用等级", iv: .24, coefficient: -.44,
      bins: [{ bin_id: "value:核心买方A档", label: "value:核心买方A档", total: 1457, bad_rate: .057, woe: .53, points: 6.74 }] },
    { feature_id: "anchor_buyer_revenue_share", indicator_name: "核心买方收入占比", iv: .18, coefficient: -.36,
      bins: [
        { bin_id: "(-inf, 0.5982)", label: "(-inf, 0.5982)", total: 300, bad_rate: .06, woe: .3, points: 3.12 },
        { bin_id: "[0.5982, 0.6736)", label: "[0.5982, 0.6736)", total: 400, bad_rate: .08, woe: .2, points: 2.08 },
        { bin_id: "[0.7296, +inf)", label: "[0.7296, +inf)", total: 200, bad_rate: .15, woe: -.2, points: -2.08 },
        { bin_id: "MISSING", label: "MISSING", missing: true, total: 0, bad_rate: 0, woe: 0, points: 0 },
      ] },
  ];
  model.scorecard = { base_points: 578.9910775008773, factor: 28.85390081777927, intercept: -2.2676185037105268,
    score_scale: { base_score: 600, pdo: 20, good_bad_odds: 20 } };
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? fixture.data : fixture.detail);
  await browser.results.show();
  await browser.click(".result-open-model", 0);
  await browser.click(".result-section-button", 4);
  assert.match(browser.workspace.innerHTML, /核心买方信用等级<\/span><small>anchor_buyer_credit_tier<\/small>/);
  assert.match(browser.workspace.innerHTML, /核心买方收入占比<\/span><small>anchor_buyer_revenue_share<\/small>/);
  assert.match(browser.workspace.innerHTML, /<td>核心买方A档<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>\(-∞, 0\.5982\)<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>\[0\.5982, 0\.6736\)<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>\[0\.7296, ∞\)<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>缺失<\/td>/);
  assert.doesNotMatch(browser.workspace.innerHTML, /value:核心买方|MISSING|-inf\b|\+inf\b/);
  assert.match(browser.workspace.innerHTML, /基础分<\/dt><dd>578\.99/);
  assert.match(browser.workspace.innerHTML, /锚点分<\/dt><dd>600/);
  assert.match(browser.workspace.innerHTML, /PDO<\/dt><dd>20/);
  assert.match(browser.workspace.innerHTML, /锚点好坏比<\/dt><dd>20 : 1/);
  assert.match(browser.workspace.innerHTML, /尚未保存策略切分测算表/);
  await browser.click(".result-section-button", 1);
  await browser.click(".result-feature-button", 1);
  assert.match(browser.workspace.innerHTML, /<td>缺失<\/td>/);
  assert.match(browser.workspace.innerHTML, /<td>\[0\.5982, 0\.6736\)<\/td>/);
  assert.doesNotMatch(browser.workspace.innerHTML, /MISSING|-inf\b|\+inf\b/);
});

test("result charts report measured changes and actual cumulative sample coverage without stability or significance claims", async () => {
  const fixture = currentResultFixture();
  const model: any = fixture.models[0];
  model.train = { auc: .74, ks: .33, sample_count: 800 };
  model.evaluations[0].metrics.deciles = [
    { decile: 1, sample_count: 50, bad_count: 10, bad_rate: .2, mean_pd: .18, lift: 2, cum_bad_capture: .7 },
    { decile: 2, sample_count: 50, bad_count: 5, bad_rate: .1, mean_pd: .08, lift: 1, cum_bad_capture: 1 },
  ];
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? fixture.data : fixture.detail, true);
  await browser.results.show();
  await browser.click(".result-open-model", 0);
  assert.match(browser.workspace.innerHTML, /model-chart is-wide/);
  assert.match(browser.workspace.innerHTML, /OOT 较开发 AUC -0\.0100/);
  assert.match(browser.workspace.innerHTML, /前 100\.0% 样本累计捕获 100\.0% 坏样本/);
  assert.doesNotMatch(browser.workspace.innerHTML, /跨期稳定|显著|前 20% 捕获/);
});

test("model reports and artifact previews stay bound to the selected version and project", async () => {
  const fixture = currentResultFixture();
  const model: any = fixture.models[1];
  model.reportPath = "workspace/xgboost/report_r2.md";
  model.reportMarkdown = "# XGBoost 当前版本\n\nsha-xgboost\n";
  model.comparisonReportMarkdown = "# 模型对照\n\n同一开发样本并排评估\n";
  model.artifacts.push({ name: "report_r2.md", path: model.reportPath, size: 200,
    url: "/api/v2/cases/current/files?path=workspace/xgboost/report_r2.md" });
  Object.assign(fixture.detail.research, { reviewReportMarkdown: "# 项目评审\n\n已保存实验依据\n" });
  const browser = resultBrowser(async (url) => url.endsWith("/results") ? fixture.data : fixture.detail);
  await browser.results.show();
  await browser.click(".result-open-model", 1);
  await browser.click(".result-section-button", 3);
  await browser.click(".result-saved-report", 0);
  assert.match(browser.detailBody.innerHTML, /<h1>XGBoost 当前版本<\/h1>/);
  assert.match(browser.detailBody.innerHTML, /sha-xgboost/);
  assert.doesNotMatch(browser.detailBody.innerHTML, /sha-scorecard/);
  await browser.click(".result-saved-report", 2);
  assert.match(browser.detailBody.innerHTML, /<h1>项目评审<\/h1>/);
  await browser.click(".result-preview-file", 0);
  assert.equal(browser.previews[0].caseId, "current");
  assert.equal(browser.previews[0].file.path, "workspace/xgboost/report_r2.md");

  await browser.click(".result-section-button", 2);
  assert.match(browser.workspace.innerHTML, /result-timeline/);
  assert.match(browser.workspace.innerHTML, /实验依据与完整指标/);
  assert.match(browser.workspace.innerHTML, /开发 OOF AUC/);
});
