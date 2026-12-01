(() => {
  let host;
  let request = 0;
  let opening = 0;
  const state = { data: { v1: [], v2: [] }, hasData: false, source: "v2", project: "", query: "", filter: "all",
    selected: null, detail: null, loading: false, refreshing: false, error: "", tab: "overview", feature: "", featureQuery: "", featureMetric: "iv", split: "",
    sort: "latest", comparison: [], comparing: false, evaluation: "development", strategyEvaluation: "development" };
  const $ = (id) => document.getElementById(id);
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const number = (v, digits = 4) => finite(v) ? v.toFixed(digits) : "—";
  const count = (v) => finite(v) ? v.toLocaleString("zh-CN") : "—";
  const percent = (v) => finite(v) ? `${(v * 100).toFixed(1)}%` : "—";
  const esc = (v) => host.esc(v);
  const identity = (...parts) => encodeURIComponent(JSON.stringify(parts));
  const done = (item) => item.source === "v2" ? item.validated || item.hasBundle : String(item.status).toUpperCase() === "COMPLETED";
  const complete = (entry) => entry.current ? entry.current.frozen : done(entry.item);
  const hasMetrics = (entry) => Boolean(entry.algorithm && [entry.metrics, entry.development].some((metrics) => finite(metrics?.auc) || finite(metrics?.ks)));
  const entryTitle = (entry) => `${algorithmName(entry.algorithm)}${entry.current ? ` · ${entry.current.title}` : ""}`;
  const versionName = (entry) => entry.current?.revision?.slice(0, 8) || entry.item.revision || entry.experimentId?.slice(0, 8) || "当前";
  const names = { WOE_LR: "WOE 评分卡", lr_scorecard: "WOE 评分卡", XGBOOST: "XGBoost", xgboost: "XGBoost",
    LIGHTGBM: "LightGBM", CATBOOST: "CatBoost", HIST_GBDT: "梯度提升树", RANDOM_FOREST: "随机森林", EBM: "可解释提升模型" };
  const algorithmName = (code) => names[code] || code || "建模任务";
  const emblem = (code) => /lr|logistic/i.test(code || "") ? ["LR", "lr"] : /xgb/i.test(code || "") ? ["XGB", "xgb"]
    : /light|lgb/i.test(code || "") ? ["LGB", "lgb"] : /cat/i.test(code || "") ? ["CAT", "xgb"] : code ? ["ML", "tree"] : ["↗", "task"];
  const designName = (code) => ({ TIME_OOT: "时间外验证", GROUP_HOLDOUT: "分组留出验证", RANDOM_HOLDOUT: "随机留出验证" })[code] || code || "待验证";
  const qualityName = (code) => ({ PASS: "达到质量目标", NOT_MET: "未达到质量目标", BELOW_TARGET: "未达到质量目标",
    MEASURED_NO_TARGET: "已实测", INSUFFICIENT_EVIDENCE: "证据不足" })[code] || "";
  const bind = (selector, fn) => document.querySelectorAll(selector).forEach((node) => node.addEventListener("click", () => fn(node)));
  const kv = (label, value) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
  const termLabels = { target: "预测目标", label_definition: "标签口径", sample_unit: "样本单位", prediction_time: "预测时点", performance_window: "表现窗口", split_rule: "样本切分" };
  const metricLabels = { oof_auc: "开发 OOF AUC", oof_ks: "开发 OOF KS", train_auc: "训练 AUC", train_ks: "训练 KS", val_auc: "开发验证 AUC", val_ks: "开发验证 KS", dev_auc: "开发验证 AUC", dev_ks: "开发验证 KS", oot_auc: "OOT AUC", oot_ks: "OOT KS", feature_count: "入模变量", max_vif: "最大 VIF", max_feature_psi: "最大变量 PSI", train_val_gap: "训练与验证差值", non_monotonic_count: "非单调变量", neg_coef_count: "负系数变量", top10_lift: "Top 10% Lift", worst_slice_ks: "最差切片 KS" };
  const featureLabel = (name, entry = state.selected) => state.detail?.featureLabels?.[name] || entry?.item.featureLabels?.[name]
    || state.detail?.features?.find((feature) => feature.feature_id === name)?.indicator_name || name;
  const binLabel = (value, missing = false) => {
    const label = String(value ?? "—");
    if (missing || /^MISSING$/i.test(label.trim())) return "缺失";
    if (label.startsWith("value:")) return label.slice(6);
    return /^[[(].*[)\]]$/.test(label) ? label.replace(/-inf(?:inity)?\b/gi, "-∞").replace(/\+?inf(?:inity)?\b/gi, "∞") : label;
  };
  const previewable = (file) => /\.(md|json|csv|tsv|txt|log|py|sql|ipynb|png|jpe?g|webp|gif)$/i.test(file.name || "");
  const table = (headers, body, className = "result-detail-table") => `<div class="result-table-wrap"><table class="${className}"><thead><tr>${headers.map((header) => `<th scope="col">${esc(header)}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table></div>`;
  const cells = (values) => `<tr>${values.map((value) => `<td>${value}</td>`).join("")}</tr>`;

  function rows(item) {
    if (item.source === "v2") {
      const current = (item.models || []).map((model) => ({ item, current: model, experimentId: model.model_id,
        algorithm: model.algorithm, primary: model.model_id === item.selectedModelId,
        featureCount: model.feature_count, development: model.development,
        metrics: model.evaluations?.find((evaluation) => evaluation.id === "oot")?.metrics || null,
        evaluations: model.evaluations || [], createdAt: model.created_at, key: identity(item.caseId, model.model_id) }));
      const experiments = item.experiments || [];
      const legacy = (experiments.length ? experiments : current.length ? [] : [null]).map((experiment) => {
        const primary = experiment ? experiment.model_id === (item.validatedModelId || item.selectedModelId) : true;
        return { item, experimentId: experiment?.model_id, algorithm: experiment?.algorithm || item.primaryAlgorithm,
          primary, featureCount: experiment?.feature_count ?? (primary ? item.featureCount : null),
          metrics: primary && item.validated ? { auc: item.valAuc, ks: item.valKs, psi: item.valPsi, sample_count: item.valSampleCount } : null,
          development: experiment?.oof || { auc: item.bestOofAuc, ks: item.bestOofKs },
          key: identity(item.caseId, experiment?.model_id || "task") };
      });
      return [...current, ...legacy];
    }
    const validations = item.validations || [];
    if (!validations.length) return [{ item, algorithm: null, metrics: null, key: identity(item.store, item.run_id, item.revision, "task") }];
    return validations.map((validation) => {
      const experiment = (item.experiments || []).find((e) => e.experiment_id === validation.experiment_id && e.algorithm === validation.algorithm);
      const primary = item.primary_experiment_id ? validation.experiment_id === item.primary_experiment_id : Boolean(experiment?.is_primary);
      return { item, experimentId: validation.experiment_id, validationId: validation.validation_id,
        algorithm: validation.algorithm, primary, quality: validation.quality_status, design: validation.validation_design,
        featureCount: experiment?.selected_feature_count ?? experiment?.selected_features?.length ?? (primary ? item.selected_feature_count : null),
        metrics: { auc: validation.val_auc, ks: validation.val_ks, psi: validation.val_pd_psi, sample_count: validation.val_sample_count },
        development: { auc: experiment?.cv_auc, ks: experiment?.cv_ks },
        key: identity(item.store, item.run_id, item.revision, validation.validation_id || validation.experiment_id, validation.algorithm) };
    });
  }

  function projects(source = state.source) {
    const groups = new Map();
    for (const raw of state.data[source] || []) {
      const item = { ...raw, source };
      const key = source === "v2" ? identity(source, item.caseId) : identity(source, item.store, item.project_id || item.project_name);
      if (!groups.has(key)) groups.set(key, { key, name: item.project_name || item.caseId, items: [], entries: [] });
      const project = groups.get(key);
      project.items.push(item);
      project.entries.push(...rows(item));
    }
    return [...groups.values()];
  }

  async function show() {
    const ticket = ++request;
    ++opening;
    if (!state.detail) state.selected = null;
    const initial = !state.hasData;
    state.loading = initial;
    state.refreshing = !initial;
    state.error = "";
    render();
    try {
      const data = await host.api("/api/v2/assets/results");
      if (ticket !== request || !host.isActive()) return;
      state.data = data;
      state.hasData = true;
      if (!(data.v2 || []).length && (data.v1 || []).length) state.source = "v1";
      if (initial) state.loading = false;
      state.refreshing = false;
      render();
    } catch (error) {
      if (ticket !== request || !host.isActive()) return;
      state.loading = false; state.refreshing = false; state.error = error.message; render();
    }
  }

  function sourceTabs() {
    return `<div class="result-head-controls"><div class="seg-tabs asset-seg">${[["v2", "当前项目"], ["v1", "历史项目"]].map(([key, label]) =>
      `<button type="button" class="result-source-button stab ${state.source === key ? "active" : ""}" data-source="${key}">${label} ${projects(key).length}</button>`).join("")}</div>
      <button type="button" class="result-refresh ghost-btn sm" ${state.refreshing ? "disabled" : ""}>${state.refreshing ? "读取中…" : "刷新"}</button></div>`;
  }

  function render() {
    if (!host.isActive()) return;
    const q = state.query.trim().toLowerCase();
    const allProjects = projects();
    const visible = allProjects.filter((p) => !q || `${p.name} ${p.items.map((i) => i.goal || "").join(" ")} ${p.entries.map((e) => `${entryTitle(e)} ${versionName(e)}`).join(" ")}`.toLowerCase().includes(q));
    if (!visible.some((p) => p.key === state.project)) {
      state.project = (visible.find((p) => p.entries.some(hasMetrics)) || visible[0])?.key || "";
      state.comparison = []; state.comparing = false;
    }
    const project = visible.find((p) => p.key === state.project);
    state.comparison = state.comparison.filter((key) => project?.entries.some((entry) => entry.key === key));
    let body;
    if (state.loading && !state.selected) body = `<div class="asset-loading">正在读取模型结果…</div>`;
    else if (state.error && !state.hasData && !state.selected) body = `<div class="error-banner">${esc(state.error)}</div><button type="button" class="result-retry ghost-btn">重新读取</button>`;
    else if (!project) body = `<div class="result-empty"><svg aria-hidden="true"><use href="#ic-ref"/></svg><h3>${q ? "没有匹配的结果" : "还没有模型结果"}</h3></div>`;
    else body = `<div class="result-browser ${state.selected ? "is-detail" : ""}">
      <aside class="result-projects" aria-label="结果所属项目"><div class="result-project-list-head">项目<span>${allProjects.length}</span></div>
        <div class="result-project-list">${visible.map((p) => `<button type="button" class="result-project-button ${p.key === state.project ? "active" : ""}" data-project="${p.key}" aria-pressed="${p.key === state.project}"><span>${esc(p.name)}</span><b>${p.entries.length}</b></button>`).join("")}</div></aside>
      <section class="result-content">${state.selected ? detailHtml(project) : state.comparing ? comparisonHtml(project) : galleryHtml(project, q)}</section></div>`;
    host.renderWorkspace(`<div class="asset-inner">${host.pageHead("模型结果", sourceTabs())}
      ${state.selected ? "" : `<div class="asset-toolbar"><input id="resultSearch" class="asset-search" type="search" aria-label="搜索模型结果" placeholder="搜索项目、算法或版本" value="${esc(state.query)}"></div>`}${state.error && state.hasData && !state.selected ? `<div class="error-banner" role="alert">读取失败：${esc(state.error)}</div>` : ""}${body}</div>`);
    bind(".result-source-button", (node) => { ++opening; state.source = node.dataset.source; state.project = ""; state.selected = null; state.detail = null; state.filter = "all"; state.comparison = []; state.comparing = false; render(); });
    bind(".result-project-button", (node) => { ++opening; state.project = node.dataset.project; state.selected = null; state.detail = null; state.error = ""; state.filter = "all"; state.comparison = []; state.comparing = false; render(); });
    bind(".result-filter-button", (node) => { state.filter = node.dataset.filter; render(); });
    bind(".result-open-model", (node) => openModel(project.entries.find((entry) => entry.key === node.dataset.entry)));
    bind(".result-back-button", () => { ++opening; state.selected = null; state.detail = null; state.loading = false; state.error = ""; render(); });
    bind(".result-section-button", (node) => { state.tab = node.dataset.section; render(); });
    bind(".result-feature-button", (node) => { state.feature = node.dataset.feature; render(); });
    bind(".result-retry", show);
    bind(".result-detail-retry", () => openModel(state.selected));
    bind(".result-refresh", show);
    bind(".result-compare-toggle", (node) => {
      const entry = project.entries.find((entry) => entry.key === node.dataset.entry);
      if (!entry || !hasMetrics(entry)) return;
      if (state.comparison.includes(entry.key)) state.comparison = state.comparison.filter((key) => key !== entry.key);
      else if (state.comparison.length < 4) state.comparison.push(entry.key);
      render();
    });
    bind(".result-compare-open", () => { if (state.comparison.length >= 2) { state.comparing = true; render(); } });
    bind(".result-compare-back", () => { state.comparing = false; render(); });
    bind(".result-compare-clear", () => { state.comparison = []; render(); });
    bind(".result-evaluation-button", (node) => { state.evaluation = node.dataset.evaluation; render(); });
    bind(".result-strategy-button", (node) => { state.strategyEvaluation = node.dataset.evaluation; render(); });
    bind(".result-preview-file", (node) => {
      const file = selectedModel().current?.artifacts?.find((file) => file.path === node.dataset.path);
      if (file && previewable(file)) host.onPreviewFile?.(file, state.selected.item.caseId);
    });
    bind(".result-saved-report", (node) => {
      const model = selectedModel().current;
      const report = node.dataset.report === "review" ? { title: "项目评审报告", markdown: state.detail?.research?.reviewReportMarkdown }
        : node.dataset.report === "comparison" ? { title: "评分卡与 XGBoost 对照报告", markdown: model?.comparisonReportMarkdown }
        : { title: "版本建模报告", markdown: model?.reportMarkdown };
      if (report.markdown) host.openDetailModal({ title: `${project.name} · ${report.title}`, bodyHtml: `${downloadLink(`${project.name}_${report.title}.md`, report.markdown, "下载报告")}<div class="md-reader">${host.renderResultMarkdown?.(report.markdown, state.selected.item.caseId) || host.renderAssetMarkdown(report.markdown)}</div>` });
    });
    bind(".res-v1-report-btn", (node) => openReport(project.items.find((item) => identity(item.store, item.run_id, item.revision) === node.dataset.run)));
    bind(".res-v2-report-btn", (node) => { const entry = project.entries.find((entry) => entry.key === node.dataset.entry) || state.selected; return openReport(entry?.item || project.items[0], entry); });
    bind(".res-open-case-btn", () => host.onOpenCase(state.selected?.item.caseId));
    $("resultSearch")?.addEventListener("input", (event) => { state.query = event.target.value; render(); });
    $("resultModelSelect")?.addEventListener("change", (event) => openModel(project.entries.find((entry) => entry.key === event.target.value)));
    $("resultSort")?.addEventListener("change", (event) => { state.sort = event.target.value; render(); });
    $("resultFeatureSearch")?.addEventListener("input", (event) => { state.featureQuery = event.target.value; render(); });
    $("resultFeatureMetric")?.addEventListener("change", (event) => { state.featureMetric = event.target.value; render(); });
    document.querySelectorAll("[data-model-diagnostic-split]").forEach((node) => node.addEventListener("click", () => { state.split = node.dataset.modelDiagnosticSplit; render(); }));
    window.RiskMindResultCharts?.bind?.();
  }

  function galleryHtml(project, q) {
    const completed = project.entries.filter(complete).length;
    const entries = project.entries.filter((e) => (state.filter === "all" || (state.filter === "completed") === Boolean(complete(e)))
      && (!q || project.name.toLowerCase().includes(q) || `${entryTitle(e)} ${versionName(e)} ${e.item.goal || ""}`.toLowerCase().includes(q)));
    entries.sort((a, b) => state.sort === "auc" ? (b.development?.auc ?? -1) - (a.development?.auc ?? -1)
      : state.sort === "features" ? (a.featureCount ?? Infinity) - (b.featureCount ?? Infinity)
      : String(b.createdAt || b.item.updated_at || b.item.createdAt || "").localeCompare(String(a.createdAt || a.item.updated_at || a.item.createdAt || "")));
    const hasCurrent = project.entries.some((entry) => entry.current);
    return `<div class="result-project-heading"><h3>${esc(project.name)}</h3><span>${project.entries.filter((e) => e.algorithm).length} 个模型版本${project.items[0]?.research?.runCount ? ` · ${project.items[0].research.runCount} 条实验记录` : ""}</span></div>
      <div class="result-list-toolbar"><div class="result-filters" role="group" aria-label="按完成状态筛选">${[["all", "全部", project.entries.length], ["completed", hasCurrent ? "已冻结" : "已完成", completed], ["incomplete", "未完成", project.entries.length - completed]].map(([key, label, n]) =>
        `<button type="button" class="result-filter-button ${state.filter === key ? "active" : ""}" data-filter="${key}" aria-pressed="${state.filter === key}">${label}<span>${n}</span></button>`).join("")}</div>
        <div class="result-list-actions"><select id="resultSort" class="asset-select" aria-label="结果排序">${[["latest", "最新版本"], ["auc", "开发 AUC"], ["features", "变量数"]].map(([key, label]) => `<option value="${key}" ${state.sort === key ? "selected" : ""}>${label}</option>`).join("")}</select>
        ${downloadLink(`${project.name}_模型结果.csv`, resultCsv(entries), "导出结果表")}</div></div>
      <div class="result-selection-bar"><span aria-live="polite">${state.comparison.length ? `已选 ${state.comparison.length} 个模型` : "选择模型查看差异"}</span><div>${state.comparison.length ? `<button type="button" class="result-compare-clear ghost-btn sm">清空</button>` : ""}<button type="button" class="result-compare-open ghost-btn sm" ${state.comparison.length < 2 ? "disabled" : ""}>对比模型${state.comparison.length ? ` (${state.comparison.length})` : ""}</button></div></div>
      ${entries.length ? `<div class="result-table-wrap"><table class="result-table"><thead><tr><th scope="col">对比</th><th scope="col">模型 / 版本</th><th scope="col">开发评估</th><th scope="col">${hasCurrent ? "独立 OOT" : "独立验证"}</th><th scope="col">PSI</th><th scope="col">变量</th><th scope="col">状态</th><th scope="col">操作</th></tr></thead><tbody>${entries.map(rowHtml).join("")}</tbody></table></div>` : `<div class="result-empty"><h3>没有符合筛选条件的结果</h3></div>`}
      ${project.items.flatMap((item) => item.resultWarnings || []).map((warning) => `<p class="result-evidence-warning">${esc(warning)}</p>`).join("")}`;
  }

  function rowHtml(entry) {
    const [symbol, tone] = emblem(entry.algorithm);
    const selected = state.comparison.includes(entry.key);
    const oot = entry.evaluations?.find((evaluation) => evaluation.id === "oot");
    const warnings = entry.current?.evidenceWarnings || [];
    const status = warnings.length ? "需复核" : entry.current ? oot?.verified ? "OOT 已核验" : entry.current.verified ? "开发已核验" : entry.current.frozen ? "已冻结" : "未完成" : complete(entry) ? "已完成" : "未完成";
    return `<tr class="${selected ? "is-selected" : ""}"><td><button type="button" class="result-compare-toggle" data-entry="${entry.key}" aria-label="选择${esc(entryTitle(entry))} ${esc(versionName(entry))}参与对比" aria-pressed="${selected}" ${!hasMetrics(entry) || (!selected && state.comparison.length >= 4) ? "disabled" : ""}>${selected ? "✓" : "+"}</button></td>
      <td><div class="result-row-model"><span class="result-emblem tone-${tone}" aria-hidden="true">${symbol}</span><div><strong>${esc(entryTitle(entry))}</strong><small>${esc(versionName(entry))}${entry.primary ? " · 主模型" : ""}${entry.current && !entry.current.activeScope ? " · 历史口径" : ""}</small></div></div></td>
      ${hasMetrics(entry) ? `<td>${metricCell(entry.development, entry.current ? "开发验证" : "OOF / CV")}</td><td>${metricCell(entry.metrics, entry.current ? "独立 OOT" : "独立验证")}</td><td class="result-numeric">${number(oot?.stability?.pd_psi?.psi ?? entry.metrics?.psi)}</td><td class="result-numeric">${count(entry.featureCount)}</td>`
        : `<td colspan="4" class="result-pending-cell">${entry.item.research?.runCount ? `已有 ${entry.item.research.runCount} 条实验记录，尚无冻结模型` : "任务尚无模型指标"}</td>`}
      <td><span class="result-status ${complete(entry) ? "is-done" : "is-pending"}">${status}</span>${warnings.length ? `<small class="result-evidence-warning" title="${esc(warnings.join("；"))}">${esc(warnings[0])}</small>` : qualityName(entry.quality) ? `<small>${qualityName(entry.quality)}</small>` : ""}</td>
      <td><div class="result-row-actions"><button type="button" class="result-open-model" data-entry="${entry.key}">${entry.algorithm ? "查看详情" : "查看记录"}</button>${reportButton(entry.item, "报告", entry)}</div></td></tr>`;
  }

  function metricCell(metrics, label) {
    if (!finite(metrics?.auc) && !finite(metrics?.ks)) return `<span class="result-unmeasured">未执行</span>`;
    return `<div class="result-metric-pair"><span>AUC <b>${number(metrics.auc)}</b></span><span>KS <b>${number(metrics.ks)}</b></span></div>
      <small>${esc(label)}${finite(metrics.sample_count ?? metrics.rows) ? ` · 验证样本 <b>${count(metrics.sample_count ?? metrics.rows)}</b>` : ""}</small>`;
  }

  function downloadLink(filename, content, label) {
    const safe = String(filename).replace(/[\\/:*?"<>|\r\n]/g, "_");
    return `<a class="ghost-btn sm result-download" download="${esc(safe)}" href="data:text/plain;charset=utf-8,${encodeURIComponent(content)}">${esc(label)}</a>`;
  }

  function resultCsv(entries) {
    const cell = (value) => { let text = String(value ?? ""); if (/^[=+@-]/.test(text)) text = `'${text}`; return `"${text.replace(/"/g, '""')}"`; };
    return "\uFEFF" + [["项目", "模型", "版本", "开发口径", "开发 AUC", "开发 KS", "验证口径", "验证 AUC", "验证 KS", "变量数", "模型 SHA256"],
      ...entries.map((entry) => [entry.item.project_name || entry.item.caseId, entryTitle(entry), versionName(entry), entry.current ? "开发验证" : "OOF / CV",
        entry.development?.auc, entry.development?.ks, entry.current ? "独立 OOT" : "独立验证", entry.metrics?.auc, entry.metrics?.ks, entry.featureCount, entry.current?.model_sha256])]
      .map((row) => row.map(cell).join(",")).join("\r\n");
  }

  function comparisonHtml(project) {
    const entries = state.comparison.map((key) => project.entries.find((entry) => entry.key === key)).filter(Boolean);
    const sameScope = entries.length > 1 && entries.every((entry) => entry.current?.scopeFingerprint && entry.current.scopeFingerprint === entries[0].current.scopeFingerprint);
    const comparable = (id) => sameScope && entries.every((entry) => {
      const evaluation = entry.evaluations?.find((evaluation) => evaluation.id === id);
      const first = entries[0].evaluations?.find((evaluation) => evaluation.id === id);
      return evaluation?.verified && evaluation.sampleFingerprint && evaluation.sampleFingerprint === first?.sampleFingerprint;
    });
    const row = (label, values, delta = false, rawValues = values) => `<tr><th scope="row">${esc(label)}</th>${values.map((value, index) => {
      const difference = delta && index && finite(rawValues[index]) && finite(rawValues[0]) ? rawValues[index] - rawValues[0] : null;
      return `<td>${value}${difference !== null ? `<small>较首列 ${difference >= 0 ? "+" : ""}${difference.toFixed(4)}</small>` : ""}</td>`;
    }).join("")}</tr>`;
    const independent = entries.every((entry) => entry.current) ? "独立 OOT" : "独立验证";
    const comparisons = [["训练 AUC", entries.map((entry) => entry.current?.train?.auc)],
      ["训练 KS", entries.map((entry) => entry.current?.train?.ks)],
      ["开发 AUC", entries.map((entry) => entry.development?.auc), comparable("development")],
      ["开发 KS", entries.map((entry) => entry.development?.ks), comparable("development")],
      [`${independent} AUC`, entries.map((entry) => entry.metrics?.auc), comparable("oot")],
      [`${independent} KS`, entries.map((entry) => entry.metrics?.ks), comparable("oot")],
      ["概率 PSI", entries.map((entry) => entry.evaluations?.find((evaluation) => evaluation.id === "oot")?.stability?.pd_psi?.psi ?? entry.metrics?.psi)],
      ["入模变量", entries.map((entry) => entry.featureCount), false, count],
      ["开发样本", entries.map((entry) => entry.development?.sample_count ?? entry.development?.rows), false, count],
      [`${independent}样本`, entries.map((entry) => entry.metrics?.sample_count ?? entry.metrics?.rows), false, count]]
      .filter(([, values]) => values.some(finite));
    const common = entries.length ? entries[0].current?.selected_features?.filter((name) => entries.every((entry) => entry.current?.selected_features?.includes(name))) : [];
    const context = `${comparable("development") ? "开发评估使用同一批样本与标签口径，差值以第一列为参照。" : "开发样本或业务口径未核对一致，指标仅并排查看。"}${entries.some((entry) => entry.metrics) ? comparable("oot") ? "独立 OOT 样本也已核对一致。" : "独立评估样本尚未核对一致。" : ""}`;
    const inline = (value) => String(value ?? "").replace(/[\r\n|]/g, " ");
    const markdown = [`# ${inline(project.name)} · 模型对比`, "", context, "",
      `| 指标 | ${entries.map((entry) => inline(`${entryTitle(entry)} · ${versionName(entry)}`)).join(" | ")} |`,
      `| --- | ${entries.map(() => "---:").join(" | ")} |`,
      ...comparisons.map(([label, values, , format = number]) => `| ${label} | ${values.map((value) => format(value)).join(" | ")} |`)].join("\n");
    return `<div class="result-detail-toolbar"><button type="button" class="result-compare-back asset-back">← 返回模型列表</button>${downloadLink(`${project.name}_模型对比.md`, markdown, "导出对比")}</div>
      <div class="result-project-heading"><h3>模型对比</h3><span>${entries.length} 个版本</span></div>
      <p class="result-comparison-context">${esc(context)}</p>
      <div class="result-table-wrap"><table class="result-comparison-table"><thead><tr><th>指标</th>${entries.map((entry) => `<th>${esc(entryTitle(entry))}<small>${esc(versionName(entry))}</small></th>`).join("")}</tr></thead><tbody>
      ${comparisons.map(([label, values, delta, format = number]) => row(label, values.map((value) => format(value)), delta, values)).join("")}
      ${row("开发口径", entries.map((entry) => entry.current ? "开发验证" : "OOF / CV"))}${row("独立评估", entries.map((entry) => entry.current ? "独立 OOT" : "独立验证"))}
      ${row("样本指纹", entries.map((entry) => `<code>${esc(entry.evaluations?.find((evaluation) => evaluation.id === "development")?.sampleFingerprint?.slice(0, 12) || "未记录")}</code>`))}
      ${row("打开模型", entries.map((entry) => `<button type="button" class="result-open-model" data-entry="${entry.key}">查看详情</button>`))}</tbody></table></div>
      ${common ? `<section class="asset-panel result-feature-difference"><h4>变量差异</h4><p>共有 ${common.length} 个变量${common.length ? `：${esc(common.map((name) => featureLabel(name, entries[0])).join("、"))}` : ""}</p>${entries.map((entry) => `<div><strong>${esc(entryTitle(entry))}</strong><p>${esc(entry.current?.selected_features?.filter((name) => !common.includes(name)).map((name) => featureLabel(name, entry)).join("、") || "无额外变量")}</p></div>`).join("")}</section>` : ""}`;
  }

  function reportButton(item, label = "验证报告", entry = state.selected) {
    if (item.source === "v2") return (entry?.current ? entry.current.reportPath : item.hasReport) ? `<button type="button" class="res-v2-report-btn ghost-btn sm" ${entry ? `data-entry="${entry.key}"` : ""}>${label}</button>` : "";
    return item.has_report ? `<button type="button" class="res-v1-report-btn ghost-btn sm" data-run="${identity(item.store, item.run_id, item.revision)}">${label}</button>` : "";
  }

  function cardHtml(entry) {
    const item = entry.item;
    const [symbol, tone] = emblem(entry.algorithm);
    const measured = entry.metrics || entry.development;
    return `<article class="result-model-card ${entry.primary ? "is-primary" : ""}">
      <div class="result-card-status"><span class="result-status ${done(item) ? "is-done" : "is-pending"}">${done(item) ? "已完成" : "未完成"}</span>${entry.primary ? `<span class="result-primary">主模型</span>` : ""}</div>
      <div class="result-model-heading"><span class="result-emblem tone-${tone}" aria-hidden="true">${symbol}</span><h3>${esc(algorithmName(entry.algorithm))}</h3></div>
      ${entry.algorithm && measured ? `<dl class="result-card-metrics">${kv(entry.metrics ? "验证 AUC" : "开发 OOF AUC", number(measured.auc))}${kv(entry.metrics ? "验证 KS" : "开发 OOF KS", number(measured.ks))}</dl>
        <div class="result-card-facts"><span>验证样本 <b>${count(entry.metrics?.sample_count)}</b></span><span>入模变量 <b>${count(entry.featureCount)}</b></span></div>
        ${qualityName(entry.quality) ? `<p class="result-quality ${entry.quality === "INSUFFICIENT_EVIDENCE" ? "is-attention" : ""}">${qualityName(entry.quality)}</p>` : ""}`
        : `<div class="result-task-state"><strong>${done(item) ? "任务已结束" : "任务尚未完成"}</strong></div>`}
      <div class="result-card-date">${esc(String(item.updated_at || item.createdAt || "").slice(0, 10))}${item.revision ? ` · ${esc(item.revision)}` : ""}</div>
      <div class="result-card-footer"><button type="button" class="result-open-model" data-entry="${entry.key}">${entry.algorithm ? "查看模型看板" : "查看任务记录"}<span aria-hidden="true">↗</span></button>${reportButton(item, "报告")}</div></article>`;
  }

  async function openModel(entry) {
    if (!entry) return;
    const ticket = ++opening;
    const project = state.project;
    state.selected = entry; state.detail = null; state.loading = true; state.error = "";
    state.tab = entry.algorithm ? "overview" : "records"; state.feature = ""; state.featureQuery = ""; state.featureMetric = entry.current?.family === "xgboost" ? "importance" : "iv"; state.split = ""; state.evaluation = "development"; state.strategyEvaluation = "development";
    render();
    try {
      const item = entry.item;
      const response = item.source === "v2" ? await host.api(`/api/v2/cases/${encodeURIComponent(item.caseId)}`)
        : await host.api(`/api/v2/assets/results/v1-detail?${new URLSearchParams({ store: item.store, runId: item.run_id, revision: item.revision })}`);
      if (ticket !== opening || state.project !== project || !host.isActive()) return;
      if (item.source === "v1" && (response.run_id !== item.run_id || response.revision !== item.revision)) throw new Error("模型版本与所选结果不一致");
      if (entry.current) {
        const current = (response.detail || response).currentModels?.find((model) => model.model_id === entry.experimentId);
        if (!current || current.model_sha256 !== entry.current.model_sha256) throw new Error("所选模型版本已变化，请刷新结果列表");
      }
      state.detail = item.source === "v2" ? liveDetail(response.detail || response, item) : response;
      state.loading = false; render();
      $("assetWorkspace")?.scrollTo?.({ top: 0 });
    } catch (error) {
      if (ticket !== opening || state.project !== project || !host.isActive()) return;
      state.loading = false; state.error = error.message; render();
    }
  }

  function liveDetail(detail, item) {
    const validation = detail.validation;
    const savedStability = validation?.stability || {};
    const pdPsi = savedStability.pd_psi;
    const scorePsi = finite(pdPsi) ? pdPsi : pdPsi?.psi ?? savedStability.detail?.pd_psi ?? savedStability.score_psi ?? item.valPsi;
    return { experiments: (detail.experiments || []).map((e) => ({ ...e, experiment_id: e.model_id, cv_metrics: e.oof,
      selected_features: e.selected_features || e.features || [] })),
      validations: validation ? [{ ...validation, experiment_id: validation.model?.model_id || item.validatedModelId || item.selectedModelId,
        algorithm: validation.model?.algorithm || item.primaryAlgorithm, metrics: validation.metrics || validation.holdout_metrics,
        stability: { ...savedStability, pd_psi: { ...(typeof pdPsi === "object" && pdPsi || {}), psi: scorePsi } } }] : [],
      features: detail.features || [], records: detail.records || [], frozen_models: detail.frozen_models || [],
      currentModels: detail.currentModels || [], research: detail.research || null, featureLabels: detail.featureLabels || item.featureLabels || {},
      live: detail };
  }

  function selectedModel() {
    const entry = state.selected;
    const detail = state.detail || {};
    if (entry.current) {
      const current = (detail.currentModels || []).find((model) => model.model_id === entry.experimentId);
      const evaluation = current?.evaluations.find((evaluation) => evaluation.id === state.evaluation) || current?.evaluations[0];
      return { current, experiment: { ...current, cv_metrics: current?.development },
        validation: evaluation ? { metrics: evaluation.metrics, stability: evaluation.stability, label: evaluation.label, id: evaluation.id, design: evaluation.id === "oot" ? "TIME_OOT" : "DEVELOPMENT_HOLDOUT",
          partitions: [...(current.train ? [{ id: "train", label: "训练", metrics: current.train }] : []),
            ...current.evaluations.map((evaluation) => ({ id: evaluation.id, label: evaluation.label, metrics: evaluation.metrics }))] } : null };
    }
    const experiment = (detail.experiments || []).find((e) => e.experiment_id === entry.experimentId && e.algorithm === entry.algorithm);
    const validation = (detail.validations || []).find((v) => v.experiment_id === entry.experimentId && v.algorithm === entry.algorithm);
    return { experiment, validation };
  }

  function detailHtml(project) {
    const entry = state.selected;
    const [symbol, tone] = emblem(entry.algorithm);
    const selector = project.entries.length > 1 ? `<select id="resultModelSelect" class="asset-select" aria-label="切换项目模型">${project.entries.map((e, i) =>
      `<option value="${e.key}" ${e.key === entry.key ? "selected" : ""}>${esc(entryTitle(e))} · ${esc(versionName(e))}${e.primary ? " · 主模型" : ""}</option>`).join("")}</select>` : "";
    const back = `<div class="result-detail-toolbar"><div><button type="button" class="result-back-button asset-back">← 项目全部结果</button>${selector}</div>
      <div>${reportButton(entry.item)}${downloadLink(`${project.name}_${algorithmName(entry.algorithm)}_${versionName(entry)}_模型摘要.md`, modelMarkdown(entry), "导出模型摘要")}${entry.item.source === "v2" ? `<button type="button" class="res-open-case-btn ghost-btn sm">打开项目</button>${entry.item.bundleUrl && !entry.current ? `<a class="ghost-btn sm" href="${esc(entry.item.bundleUrl)}">下载模型包</a>` : ""}` : ""}</div></div>`;
    if (state.loading) return `${back}<div class="asset-loading">正在读取模型看板…</div>`;
    if (state.error) return `${back}<div class="error-banner">${esc(state.error)}</div><button type="button" class="result-detail-retry ghost-btn">重新读取</button>`;
    const model = selectedModel();
    const quality = qualityName(model.validation?.quality?.status || entry.quality);
    return `${back}<div class="result-dashboard-heading"><span class="result-emblem tone-${tone}" aria-hidden="true">${symbol}</span><div><h3>${esc(entryTitle(entry))}</h3><p>${esc(project.name)} · ${esc(versionName(entry))}</p></div>${quality ? `<span class="result-quality-badge ${/不足|未达到/.test(quality) ? "is-attention" : ""}">${quality}</span>` : ""}</div>
      ${(model.current?.evidenceWarnings || []).map((warning) => `<p class="result-evidence-warning" role="alert">${esc(warning)}</p>`).join("")}
      <div class="asset-section-tabs result-section-tabs" role="tablist" aria-label="模型看板内容">${[["overview", "性能概览"], ["features", "入模变量"], ["records", entry.current || state.detail.research ? "实验演进" : "建模记录"], ...(entry.current ? [["artifacts", "成果文件"]] : []), ...(model.current?.family === "scorecard" ? [["scorecard", "评分与策略"]] : [])].map(([key, label]) =>
        `<button type="button" class="result-section-button ${state.tab === key ? "active" : ""}" role="tab" aria-selected="${state.tab === key}" data-section="${key}">${label}</button>`).join("")}</div>
      ${state.tab === "features" ? featuresHtml(model) : state.tab === "records" ? recordsHtml(model) : state.tab === "artifacts" ? artifactsHtml(model) : state.tab === "scorecard" ? scorecardHtml(model) : overviewHtml(model)}`;
  }

  function overviewHtml(model) {
    const validation = model.validation;
    const metrics = validation?.metrics || {};
    const cv = model.experiment?.cv_metrics || {};
    const labels = { ...Object.fromEntries((state.detail.features || []).filter((feature) => feature.indicator_name).map((feature) => [feature.feature_id, feature.indicator_name])),
      ...(state.detail.featureLabels || {}), ...Object.fromEntries((model.current?.feature_details || []).filter((feature) => feature.indicator_name).map((feature) => [feature.feature_id, feature.indicator_name])) };
    const plots = window.RiskMindResultCharts?.render?.(model, state.split, { featureLabels: labels }) || "";
    if (model.current) {
      const current = model.current;
      const evaluation = current.evaluations.find((evaluation) => evaluation.id === state.evaluation) || current.evaluations[0];
      return `<div class="result-evaluation-tabs" role="group" aria-label="评估样本">${current.evaluations.map((evaluation) => `<button type="button" class="result-evaluation-button ${evaluation.id === state.evaluation ? "active" : ""}" data-evaluation="${evaluation.id}" aria-pressed="${evaluation.id === state.evaluation}">${evaluation.label}</button>`).join("")}${!current.evaluations.some((evaluation) => evaluation.id === "oot") ? `<span>独立 OOT 未执行</span>` : ""}</div>
        <dl class="result-kpis result-current-kpis">${kv("AUC", number(metrics.auc))}${kv("KS", number(metrics.ks))}${kv("样本数", count(metrics.sample_count))}${kv("坏率", percent(metrics.event_rate))}${evaluation?.id === "oot" ? kv("概率 PSI", number(validation?.stability?.pd_psi?.psi)) : finite(metrics.brier) ? kv("概率误差 Brier", number(metrics.brier)) : ""}</dl>
        <p class="result-evaluation-context">${evaluation?.id === "oot" ? "独立 OOT · 冻结后测量的时间外样本" : "开发验证 · 模型开发阶段的留出样本"}${evaluation?.verified ? " · 已核对保存文件" : " · 回执待核验"}</p>
        <div class="result-charts">${plots}</div>
        <details class="asset-disclosure result-model-info"><summary>建模口径与模型参数</summary><dl class="result-info-grid">${Object.entries(termLabels).map(([key, label]) => kv(label, current.terms?.[key] || "未记录")).join("")}${kv("模型指纹", current.model_sha256 || "未记录")}${evaluation?.samplePath ? kv("评估样本文件", evaluation.samplePath) : ""}${evaluation?.sampleFingerprint ? kv("评估样本指纹", evaluation.sampleFingerprint) : ""}</dl><pre class="detail-code">${esc(JSON.stringify(current.params || {}, null, 2))}</pre></details>`;
    }
    return `<dl class="result-kpis">${kv("验证 AUC", number(metrics.auc))}${kv("验证 KS", number(metrics.ks))}${kv("验证 PR AUC", number(metrics.pr_auc))}
      ${kv("Brier", number(metrics.brier))}${kv("分数 PSI", number(validation?.stability?.pd_psi?.psi))}${kv("验证样本", count(metrics.sample_count))}</dl>
      <div class="result-charts">${plots}</div>
      <details class="asset-disclosure result-model-info"><summary>模型信息与训练参数</summary><dl class="result-info-grid">${kv("验证方式", designName(validation?.design))}${kv("入模变量", count(model.experiment?.selected_features?.length ?? state.selected.featureCount))}
        ${kv("开发 AUC", number(cv.auc))}${kv("开发 KS", number(cv.ks))}</dl><pre class="detail-code">${esc(JSON.stringify(model.experiment?.params || {}, null, 2))}</pre></details>`;
  }

  function modelFeatures(model) {
    if (model.current) {
      const saved = new Map((model.current.feature_details || []).map((feature) => [feature.feature_id, feature]));
      const metadata = new Map((state.detail.features || []).map((feature) => [feature.feature_id, feature]));
      return (model.current.selected_features || []).map((name) => ({ ...metadata.get(name), ...saved.get(name), feature_id: name,
        indicator_name: saved.get(name)?.indicator_name || featureLabel(name),
        psi: model.validation?.stability?.feature_psi?.[name]?.psi }));
    }
    const diagnostics = new Map((state.detail.features || []).map((f) => [f.feature_id || f.field_name, f]));
    const frozen = (state.detail.frozen_models || []).find((m) => m.algorithm === state.selected.algorithm
      && m.experiment?.experiment_id === state.selected.experimentId
      && (!model.validation?.model_sha || m.model_sha === model.validation.model_sha));
    const measured = new Map((frozen?.features || []).map((f) => [f.feature_id, f]));
    return (model.experiment?.selected_features || []).map((name) => {
      const diagnostic = diagnostics.get(name) || {};
      const saved = measured.get(name) || {};
      const bins = saved.bins?.length ? saved.bins : diagnostic.bins || [];
      return { ...diagnostic, ...Object.fromEntries(Object.entries(saved).filter(([, v]) => v != null)), feature_id: name,
        bins: bins.map((b) => ({ ...b, bad_rate: finite(b.bad_rate) ? b.bad_rate : finite(b.rate) ? b.rate / 100 : null })),
        psi: model.validation?.stability?.feature_psi?.[name]?.psi,
        importance: (frozen?.experiment || model.experiment)?.diagnostics?.explanation?.values?.[name],
        vif: (frozen?.experiment || model.experiment)?.diagnostics?.vif?.[name],
        selection_frequency: model.experiment?.selection_frequency?.[name] };
    });
  }

  function featuresHtml(model) {
    const features = modelFeatures(model);
    if (!features.length) return `<div class="result-empty"><h3>本模型尚无入模变量记录</h3></div>`;
    const ranking = [["iv", "IV"], ...(features.some((feature) => finite(feature.psi)) ? [["psi", "验证 PSI"]] : []),
      ...(features.some((feature) => finite(feature.psi_dev)) ? [["psi_dev", "训练→开发 PSI"]] : []), ["missing_rate", "缺失率"],
      ...(features.some((feature) => finite(feature.importance)) ? [["importance", "Gain 重要性"]] : [])];
    if (!ranking.some(([key]) => key === state.featureMetric)) state.featureMetric = ranking[0][0];
    const q = state.featureQuery.trim().toLowerCase();
    const visible = features.filter((f) => !q || `${f.feature_id} ${f.indicator_name || ""} ${f.definition || ""}`.toLowerCase().includes(q))
      .sort((a, b) => (b[state.featureMetric] ?? -1) - (a[state.featureMetric] ?? -1));
    const toolbar = `<div class="result-feature-toolbar"><input id="resultFeatureSearch" class="asset-search" type="search" aria-label="搜索入模变量" placeholder="搜索入模变量" value="${esc(state.featureQuery)}">
      <select id="resultFeatureMetric" class="asset-select" aria-label="变量排行指标">${ranking.map(([key, label]) => `<option value="${key}" ${state.featureMetric === key ? "selected" : ""}>${label} 排行</option>`).join("")}</select></div>`;
    const selected = visible.find((f) => f.feature_id === state.feature) || visible[0];
    if (!selected) return `${toolbar}<div class="result-empty"><h3>没有匹配的变量</h3></div>`;
    const maximum = Math.max(0.001, ...visible.map((f) => finite(f[state.featureMetric]) ? f[state.featureMetric] : 0));
    const bins = (selected.bins || []).map((bin) => ({ ...bin,
      bin_id: binLabel(bin.bin_id || bin.label || bin.bin, bin.missing === true),
      label: binLabel(bin.label || bin.bin_id || bin.bin, bin.missing === true) }));
    const hasCounts = bins.some((b) => finite(b.sample_count ?? b.count));
    const hasWoe = bins.some((b) => finite(b.woe));
    const hasLabels = bins.some((b) => b.bin_id && b.label && b.bin_id !== b.label);
    const hasPoints = bins.some((b) => finite(b.points));
    const attributes = [[selected.iv_source === "screening" ? "筛查 IV" : model.current ? "训练 IV" : "IV", selected.iv],
      ["验证 PSI", selected.psi], ["训练→开发 PSI", selected.psi_dev], [model.current?.family === "scorecard" ? "WOE 系数" : "有效系数", selected.coefficient],
      [model.current?.family === "xgboost" ? "Gain 重要性" : "模型重要性", selected.importance], ["VIF", selected.vif]];
    return `${toolbar}
      <div class="result-feature-layout"><section class="result-feature-rank asset-panel"><h4>入模变量 <span>${features.length}</span></h4><div class="result-rank-list">${visible.map((f) =>
        `<button type="button" class="result-feature-button ${f.feature_id === selected.feature_id ? "active" : ""}" data-feature="${esc(f.feature_id)}" aria-pressed="${f.feature_id === selected.feature_id}">
          <span title="${esc(f.feature_id)}">${esc(f.indicator_name || f.feature_id)}</span><i><b style="width:${finite(f[state.featureMetric]) ? Math.max(0, f[state.featureMetric] / maximum * 100) : 0}%"></b></i><strong>${state.featureMetric === "missing_rate" ? percent(f.missing_rate) : number(f[state.featureMetric], 3)}</strong></button>`).join("") || `<div class="asset-empty-cell">没有匹配的变量</div>`}</div></section>
      <section class="result-feature-profile asset-panel"><h4>${esc(selected.indicator_name || selected.feature_id)}</h4>${selected.definition ? `<p class="result-feature-definition">${esc(selected.definition)}</p>` : ""}<dl class="result-info-grid">${attributes.filter(([, value]) => finite(value)).map(([label, value]) => kv(label, number(value))).join("")}${finite(selected.missing_rate) ? kv(model.current ? "训练缺失率" : "缺失率", percent(selected.missing_rate)) : ""}${finite(selected.missing_rate_dev) ? kv("开发缺失率", percent(selected.missing_rate_dev)) : ""}${finite(selected.importance_share) ? kv("Gain 占比", percent(selected.importance_share)) : ""}${finite(selected.single_value_rate) ? kv("单值率", percent(selected.single_value_rate)) : ""}</dl>
        ${bins.length ? `<h4>${model.current ? "训练分箱坏率" : "分箱事件率"}</h4>${host.renderBinBars(bins)}` : ""}
        <details class="asset-disclosure"><summary>变量属性与分箱数据</summary><code>${esc(selected.feature_id)}</code>
          <dl class="result-info-grid">${[["单变量 AUC", selected.auc], ["Gini", selected.gini], ["冻结有效系数", selected.coefficient],
            ["模型重要性", selected.importance], ["VIF", selected.vif]].filter(([, value]) => finite(value)).map(([label, value]) => kv(label, number(value))).join("")}
            ${finite(selected.selection_frequency) ? kv("折内入选频率", percent(selected.selection_frequency)) : ""}${selected.unit ? kv("单位", selected.unit) : ""}${selected.available_at ? kv("字段可用时点", selected.available_at) : ""}${selected.missing_meaning ? kv("缺失含义", selected.missing_meaning) : ""}${typeof selected.monotonic === "boolean" ? kv("筛查分箱单调", selected.monotonic ? "是" : "否") : ""}${finite(selected.corr_abs) ? kv("最大绝对相关系数", number(selected.corr_abs)) : ""}${selected.corr_partner ? kv("相关变量", featureLabel(selected.corr_partner)) : ""}</dl>
          ${bins.length ? `<div class="asset-table-wrap"><table class="asset-table"><thead><tr><th>分箱</th>${hasLabels ? "<th>区间 / 类别</th>" : ""}${hasCounts ? "<th>样本</th>" : ""}<th>${model.current ? "训练坏率" : "事件率"}</th>${hasWoe ? "<th>WOE</th>" : ""}${hasPoints ? "<th>分值</th>" : ""}</tr></thead><tbody>${bins.map((b) => `<tr><td>${esc(b.bin_id || b.label)}</td>${hasLabels ? `<td>${esc(b.label || b.bin_id)}</td>` : ""}${hasCounts ? `<td>${count(b.sample_count ?? b.count)}</td>` : ""}<td>${percent(b.bad_rate)}</td>${hasWoe ? `<td>${number(b.woe)}</td>` : ""}${hasPoints ? `<td>${number(b.points, 2)}</td>` : ""}</tr>`).join("")}</tbody></table></div>` : ""}</details></section></div>`;
  }

  function scorecardHtml(model) {
    const current = model.current;
    const scorecard = current?.scorecard;
    const features = modelFeatures(model);
    const rows = features.flatMap((feature) => (feature.bins || []).map((bin) => ({ feature, bin })));
    const scale = scorecard?.score_scale || {};
    const scaleFile = current?.artifacts?.find((file) => /^scorecard_scale_.*\.csv$/i.test(file.name));
    const strategyFile = current?.artifacts?.find((file) => /^strategy_cutoff_.*\.csv$/i.test(file.name));
    const download = (file) => file ? `<a class="ghost-btn sm" href="${esc(file.url)}" download="${esc(file.name)}">下载表格</a>` : "";
    const variable = (feature) => {
      const label = feature.indicator_name || featureLabel(feature.feature_id);
      return `<span title="${esc(feature.feature_id)}">${esc(label)}</span>${label !== feature.feature_id ? `<small>${esc(feature.feature_id)}</small>` : ""}`;
    };
    const scoring = `<section class="asset-panel result-scorecard"><div class="result-project-heading"><h4>评分卡刻度表</h4>${download(scaleFile)}</div>
      ${scorecard ? `<dl class="result-score-scale">${finite(scorecard.base_points) ? kv("基础分", number(scorecard.base_points, 2)) : ""}${finite(scale.base_score) ? kv("锚点分", number(scale.base_score, 0)) : ""}${finite(scale.pdo) ? kv("PDO", number(scale.pdo, 0)) : ""}${finite(scale.good_bad_odds) ? kv("锚点好坏比", `${scale.good_bad_odds} : 1`) : ""}</dl><p class="result-table-context">总分 = 基础分 + 各变量分箱分值之和。分数越高，预测风险越低。${finite(scale.pdo) ? `好坏比翻倍时，分数增加 ${number(scale.pdo, 0)} 分。` : ""}</p>` : ""}
      ${rows.length ? table(["变量", "区间 / 类别", "训练样本", "训练坏率", "WOE", "系数", "分值"], rows.map(({ feature, bin }) => cells([
        variable(feature), esc(binLabel(bin.label || bin.bin_id || bin.bin, bin.missing === true)),
        count(bin.sample_count ?? bin.total), percent(bin.bad_rate), number(bin.woe), number(feature.coefficient), number(bin.points, 2),
      ])).join(""), "result-detail-table result-scorecard-table") : `<div class="asset-empty-cell">尚未保存分箱评分明细</div>`}</section>`;
    const evaluations = Object.entries(current?.strategyCutoffs || {}).filter(([, rows]) => Array.isArray(rows) && rows.length);
    if (!evaluations.length) return `${scoring}<section class="asset-panel result-strategy"><h4>策略切分测算</h4><div class="asset-empty-cell">尚未保存策略切分测算表</div></section>`;
    const selected = evaluations.find(([id]) => id === state.strategyEvaluation) || evaluations[0];
    const labels = { development: "开发验证", oot: "独立 OOT" };
    return `${scoring}<section class="asset-panel result-strategy"><div class="result-project-heading"><h4>策略切分测算</h4>${download(strategyFile)}</div>
      <div class="result-evaluation-tabs" role="group" aria-label="策略测算样本">${evaluations.map(([id]) => `<button type="button" class="result-strategy-button ${id === selected[0] ? "active" : ""}" data-evaluation="${esc(id)}" aria-pressed="${id === selected[0]}">${esc(labels[id] || id)}</button>`).join("")}</div>
      <p class="result-table-context">各评估样本分别按分数从高到低排序测算；同分样本需另定规则。以下为历史样本测算，供策略评审。</p>
      ${table(["通过率", "分数阈值", "通过样本", "通过坏率", "拒绝坏率", "拒绝坏样本捕获率", "通过坏率降幅"], selected[1].map((row) => cells([
        percent(row.approval_rate), number(row.cutoff_score, 2), count(row.approved_count), percent(row.approved_bad_rate), percent(row.rejected_bad_rate), percent(row.bad_capture_rate), percent(row.bad_rate_reduction),
      ])).join(""), "result-detail-table result-strategy-table")}</section>`;
  }

  function recordsHtml(model) {
    if (model.current || state.detail.research) return currentRecordsHtml(model);
    const tools = { "algorithms.catalog": "确认可用算法", "knowledge.search": "查询历史经验", "features.analyze": "字段分析",
      "model.train": "训练模型", "project.context": "核对项目口径", "development.close": "确定开发方案", "development.review": "复核开发结果",
      "model.freeze": "冻结模型", "model.validate": "独立验证", "model.package": "生成模型报告", "intake.prepare": "准备样本", "scorecard.diagnose": "评分卡诊断", "experiment.inspect": "开发诊断" };
    const status = { SUCCEEDED: "已完成", FAILED: "失败", SKIPPED: "未执行", CANCELLED: "已停止", RUNNING: "执行中", PENDING: "待执行", WAITING_INPUT: "待确认", RETRY_PENDING: "等待重试" };
    const records = (state.detail.records || []).filter((r) => !r.algorithm || !state.selected.algorithm || r.algorithm === state.selected.algorithm);
    const item = state.selected.item;
    return `${item.goal ? `<details class="asset-disclosure"><summary>建模目标</summary><p>${esc(item.goal)}</p></details>` : ""}
      <section class="asset-panel result-records"><h4>建模过程</h4>${records.length ? `<ol>${records.map((r, i) => `<li><span class="result-record-node">${String(i + 1).padStart(2, "0")}</span><div><strong>${esc(tools[r.tool] || r.title || "建模处理")}</strong>${r.algorithm ? `<span>${esc(algorithmName(r.algorithm))}</span>` : ""}</div><b class="${r.status === "FAILED" ? "is-attention" : ""}">${esc(status[r.status] || r.status)}</b></li>`).join("")}</ol>` : `<div class="asset-empty-cell">该任务未保存执行过程</div>`}</section>
      <details class="asset-disclosure"><summary>任务版本与训练记录</summary><dl class="result-info-grid">${kv("任务", item.run_id || item.caseId)}${kv("版本", item.revision || "当前")}</dl>
        <div class="asset-table-wrap"><table class="asset-table"><thead><tr><th>模型</th><th>开发 AUC</th><th>开发 KS</th><th>入模变量</th></tr></thead><tbody>${(state.detail.experiments || []).map((e) => `<tr><td>${esc(algorithmName(e.algorithm))}</td><td>${number(e.cv_metrics?.auc)}</td><td>${number(e.cv_metrics?.ks)}</td><td>${count(e.selected_features?.length)}</td></tr>`).join("")}</tbody></table></div></details>`;
  }

  function modelMarkdown(entry) {
    const current = state.detail?.currentModels?.find((model) => model.model_id === entry.experimentId) || entry.current;
    const inline = (value) => String(value ?? "未记录").replace(/[\r\n]+/g, " ").replace(/\|/g, "\\|");
    const evaluations = current ? [...(current.train ? [{ label: "训练", metrics: current.train }] : []), ...current.evaluations]
      : [{ label: "开发 OOF / CV", metrics: entry.development }, { label: "独立验证", metrics: entry.metrics }];
    return [`# ${inline(entry.item.project_name || entry.item.caseId)} · ${inline(entryTitle(entry))}`, "",
      `版本：${inline(current?.revision || versionName(entry))}`,
      ...(current ? [`模型 SHA256：${current.model_sha256 || "未记录"}`, `冻结文件校验：${current.frozen ? "一致" : "未通过"}`] : []), "",
      "| 评估样本 | AUC | KS | 样本数 | 坏率 | 回执 |", "| --- | ---: | ---: | ---: | ---: | --- |",
      ...evaluations.map((evaluation) => `| ${inline(evaluation.label)} | ${number(evaluation.metrics?.auc)} | ${number(evaluation.metrics?.ks)} | ${count(evaluation.metrics?.sample_count ?? evaluation.metrics?.rows)} | ${percent(evaluation.metrics?.event_rate ?? evaluation.metrics?.bad_rate)} | ${evaluation.verified ? "已核对保存文件" : "未核验 / 历史记录"} |`),
       "", ...(current ? ["## 建模口径", "", ...Object.entries(current.terms || {}).filter(([key]) => termLabels[key]).map(([key, value]) => `- ${termLabels[key]}：${inline(value)}`),
         "", "## 入模变量", "", (current.selected_features || []).map((name) => `- ${inline(featureLabel(name, entry))}${featureLabel(name, entry) !== name ? ` (${inline(name)})` : ""}`).join("\n"), "", "## 证据与成果文件", "",
        ...evaluations.filter((evaluation) => evaluation.sampleFingerprint).map((evaluation) => `- ${inline(evaluation.label)} 样本 SHA256：${evaluation.sampleFingerprint}`),
        ...(current.artifacts || []).map((file) => `- ${inline(file.path)}`),
        ...(current.evidenceWarnings || []).map((warning) => `- 待复核：${inline(warning)}`)] : []),
      "", "本摘要整理自已保存的模型和评估记录；冻结与回执核对不代表业务审批或新的训练、验证。"].join("\n");
  }

  function artifactsHtml(model) {
    const artifacts = model.current?.artifacts || [];
    const purposes = { "model.json": "冻结模型", "preprocess.json": "变量处理", "manifest.json": "模型与输入清单", "freeze.json": "冻结指纹",
      "experiment.json": "训练登记", "development-predictions.csv": "开发验证预测", "development-verification.json": "开发验证回执",
      "oot-report.json": "OOT 指标与稳定性", "receipt.json": "OOT 回执", "predictions.csv": "OOT 预测",
      "scorecard_details.json": "变量分箱与评分", "xgboost_details.json": "变量重要性", "scorecard-comparison.md": "模型对照报告", "scorecard-comparison.json": "模型对照数据" };
    const bytes = (value) => host.formatBytes?.(value) || (value >= 1_048_576 ? `${(value / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`);
    const delivery = artifacts.filter((file) => /\.md$|^scorecard_scale_.*\.csv$|^strategy_cutoff_.*\.csv$|^inference.*\.py$|\.zip$/i.test(file.name));
    const supporting = artifacts.filter((file) => !delivery.includes(file));
    const renderFiles = (files) => table(["文件", "用途", "大小", "操作"], files.map((file) => cells([
      `<strong>${esc(file.name)}</strong><small title="${esc(file.path)}">${esc(file.path)}</small>`,
      esc(purposes[file.name] || (/^scorecard_scale_/i.test(file.name) ? "评分卡刻度表" : /^strategy_cutoff_/i.test(file.name) ? "策略测算表" : file.name.endsWith(".md") ? "版本报告" : "模型成果")),
      esc(bytes(file.size)), `<div class="result-file-actions">${previewable(file) ? `<button type="button" class="result-preview-file ghost-btn sm" data-path="${esc(file.path)}">预览</button>` : ""}<a class="ghost-btn sm" href="${esc(file.url)}" download="${esc(file.name)}">下载</a></div>`,
    ])).join(""), "result-artifact-table");
    const reports = [["model", "版本建模报告", model.current?.reportMarkdown], ["comparison", "模型对照报告", model.current?.comparisonReportMarkdown], ["review", "项目评审报告", state.detail.research?.reviewReportMarkdown]];
    return `<section class="asset-panel result-artifacts"><h4>模型成果</h4>${reports.some(([, , markdown]) => markdown) ? `<div class="result-report-actions">${reports.filter(([, , markdown]) => markdown).map(([key, label]) => `<button type="button" class="result-saved-report ghost-btn" data-report="${key}">${label} ↗</button>`).join("")}</div>` : ""}
      ${delivery.length ? renderFiles(delivery) : ""}${supporting.length ? `<details class="asset-disclosure result-supporting-files" ${!delivery.length ? "open" : ""}><summary>模型文件与评估回执 (${supporting.length})</summary>${renderFiles(supporting)}</details>` : ""}${!artifacts.length ? `<div class="asset-empty-cell">尚无可下载的成果文件</div>` : ""}</section>`;
  }

  function currentRecordsHtml(model) {
    const current = model.current;
    const research = state.detail.research;
    const decisions = { candidate: "候选", promoted: "已选用", discarded: "已淘汰", diagnostic_done: "诊断完成", falsified: "已证伪", archived: "已归档" };
    const files = [...(state.detail.live?.artifacts || []), ...(state.detail.live?.charts || [])];
    const evidence = (reference) => {
      const file = files.find((file) => file.path === reference || file.relPath === reference);
      return file?.url ? `<a href="${esc(file.url)}" target="_blank" rel="noopener">${esc(reference)}</a>` : `<code>${esc(reference)}</code>`;
    };
    const runs = (research?.runs || []).map((run, order) => ({ run, order })).sort((a, b) => a.run.createdAt && b.run.createdAt
      ? String(a.run.createdAt).localeCompare(String(b.run.createdAt)) || a.order - b.order : a.order - b.order).map(({ run }) => run);
    return `<section class="asset-panel result-research"><div class="result-project-heading"><h4>项目实验演进</h4>${research?.reviewReportMarkdown ? `<button type="button" class="result-saved-report ghost-btn sm" data-report="review">查看评审报告</button>` : ""}</div>
      ${runs.length ? `<ol class="result-timeline">${runs.map((run) => {
        const metrics = Object.entries(run.metrics || {}).filter(([, value]) => finite(value));
        const leading = metrics.filter(([key]) => ["oof_auc", "oof_ks", "val_auc", "val_ks", "feature_count", "max_feature_psi"].includes(key)).slice(0, 4);
        return `<li class="${run.id === research.championRunId ? "is-current" : ""}"><span class="result-timeline-node" aria-hidden="true"></span><article class="result-timeline-entry">
          <div class="result-timeline-head"><h4>${esc(run.id)} · ${esc(run.title)}</h4><span>${esc(run.id === research.championRunId ? "当前采用" : decisions[run.decision] || run.decision || "已记录")}</span></div>
          ${run.createdAt ? `<time datetime="${esc(run.createdAt)}">${esc(new Date(run.createdAt).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }))}</time>` : ""}
          ${run.changeSummary ? `<p class="result-timeline-change">${esc(run.changeSummary)}</p>` : ""}${leading.length ? `<dl class="result-research-metrics">${leading.map(([key, value]) => kv(metricLabels[key] || key, key === "feature_count" ? count(value) : number(value))).join("")}</dl>` : ""}
          ${run.decisionReason ? `<p class="result-decision-reason">${esc(run.decisionReason)}</p>` : ""}
          <details class="asset-disclosure result-experiment-detail"><summary>实验依据与完整指标</summary><dl class="result-info-grid">${kv("实验假设", run.hypothesis || "未记录")}${kv("父实验", run.parentId || "基线锚点")}${kv("评估协议", run.evalProtocolVersion ? `版本 ${run.evalProtocolVersion}` : "未记录")}${run.critic?.summary ? kv("评审记录", run.critic.summary) : ""}</dl>
          ${metrics.length ? table(["指标", "实测值"], metrics.map(([key, value]) => cells([esc(metricLabels[key] || key), number(value)])).join("")) : ""}
          ${(run.artifactPaths || []).length ? `<div class="result-run-evidence">${run.artifactPaths.map(evidence).join("")}</div>` : ""}</details></article></li>`;
      }).join("")}</ol>` : `<div class="asset-empty-cell">项目尚未登记研究实验</div>`}</section>
      ${current ? `<details class="asset-disclosure result-save-record"><summary>所选模型保存记录</summary><dl class="result-info-grid">${kv("冻结时间", current.created_at || "未记录")}${kv("口径版本", current.revision)}${kv("冻结文件校验", current.frozen ? "一致" : "需复核")}${kv("开发回执", current.verified ? "与保存文件一致" : "尚未核验一致")}</dl></details>` : ""}`;
  }

  async function openReport(item, entry = state.selected) {
    if (!item) return;
    const title = `${item.project_name || item.caseId}${entry?.current ? ` · ${entryTitle(entry)} · ${versionName(entry)}` : ""} · 模型报告`;
    host.openDetailModal({ title, bodyHtml: `<div class="asset-loading">正在读取报告…</div>` });
    const token = host.getDetailRequest();
    try {
      let report;
      if (item.source === "v2" && entry?.current) {
        const cached = state.detail?.currentModels?.find((model) => model.model_id === entry.experimentId);
        const detail = cached ? null : await host.api(`/api/v2/cases/${encodeURIComponent(item.caseId)}`);
        const current = cached || (detail.detail || detail).currentModels?.find((model) => model.model_id === entry.experimentId);
        if (!current || current.model_sha256 !== entry.current.model_sha256 || !current.reportMarkdown) throw new Error("所选模型版本尚无可用报告");
        report = { markdown: current.reportMarkdown };
      } else report = item.source === "v2" ? { markdown: item.reportMarkdown } : await host.api(`/api/v2/assets/results/v1-report?${new URLSearchParams({ store: item.store, runId: item.run_id, revision: item.revision })}`);
      if (!host.isDetailCurrent(token)) return;
       host.openDetailModal({ title, bodyHtml: `${downloadLink(`${item.project_name || item.caseId}_${entry ? versionName(entry) : item.revision || "当前"}_报告.md`, report.markdown, "下载报告")}<div class="md-reader">${item.source === "v2" && entry?.current && host.renderResultMarkdown ? host.renderResultMarkdown(report.markdown, item.caseId) : host.renderAssetMarkdown(report.markdown)}</div>`,
        citeText: `参考项目「${item.project_name || item.caseId}」${item.revision || ""} 的模型验证报告，请结合当前数据核对其适用性。` });
    } catch (error) {
      if (host.isDetailCurrent(token)) host.openDetailModal({ title, bodyHtml: `<div class="error-banner">${esc(error.message)}</div>` });
    }
  }

  window.RiskMindAssetResults = { init: (api) => { host = api; }, show };
})();
