(() => {
  let host;
  let request = 0;
  let opening = 0;
  const state = { data: { v1: [], v2: [] }, hasData: false, source: "v2", project: "", query: "", filter: "all",
    selected: null, detail: null, loading: false, error: "", tab: "overview", feature: "", featureQuery: "", featureMetric: "iv", split: "" };
  const $ = (id) => document.getElementById(id);
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const number = (v, digits = 4) => finite(v) ? v.toFixed(digits) : "—";
  const count = (v) => finite(v) ? v.toLocaleString("zh-CN") : "—";
  const percent = (v) => finite(v) ? `${(v * 100).toFixed(1)}%` : "—";
  const esc = (v) => host.esc(v);
  const identity = (...parts) => encodeURIComponent(JSON.stringify(parts));
  const done = (item) => item.source === "v2" ? item.validated || item.hasBundle : String(item.status).toUpperCase() === "COMPLETED";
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

  function rows(item) {
    if (item.source === "v2") {
      const experiments = item.experiments || [];
      return (experiments.length ? experiments : [null]).map((experiment) => {
        const primary = experiment ? experiment.model_id === (item.validatedModelId || item.selectedModelId) : true;
        return { item, experimentId: experiment?.model_id, algorithm: experiment?.algorithm || item.primaryAlgorithm,
          primary, featureCount: experiment?.feature_count ?? (primary ? item.featureCount : null),
          metrics: primary && item.validated ? { auc: item.valAuc, ks: item.valKs, psi: item.valPsi, sample_count: item.valSampleCount } : null,
          development: experiment?.oof || { auc: item.bestOofAuc, ks: item.bestOofKs },
          key: identity(item.caseId, experiment?.model_id || "task") };
      });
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
    state.error = "";
    render();
    try {
      const data = await host.api("/api/v2/assets/results");
      if (ticket !== request || !host.isActive()) return;
      state.data = data;
      state.hasData = true;
      if (!(data.v2 || []).length && (data.v1 || []).length) state.source = "v1";
      if (initial) state.loading = false;
      render();
    } catch (error) {
      if (ticket !== request || !host.isActive() || !initial) return;
      state.loading = false; state.error = error.message; render();
    }
  }

  function sourceTabs() {
    return `<div class="seg-tabs asset-seg">${[["v2", "当前项目"], ["v1", "历史项目"]].map(([key, label]) =>
      `<button type="button" class="result-source-button stab ${state.source === key ? "active" : ""}" data-source="${key}">${label} ${projects(key).length}</button>`).join("")}</div>`;
  }

  function render() {
    if (!host.isActive()) return;
    const q = state.query.trim().toLowerCase();
    const allProjects = projects();
    const visible = allProjects.filter((p) => !q || `${p.name} ${p.items.map((i) => i.goal || "").join(" ")} ${p.entries.map((e) => `${e.algorithm || ""} ${algorithmName(e.algorithm)}`).join(" ")}`.toLowerCase().includes(q));
    if (!visible.some((p) => p.key === state.project)) state.project = (visible.find((p) => p.entries.some((e) => e.metrics)) || visible[0])?.key || "";
    const project = visible.find((p) => p.key === state.project);
    let body;
    if (state.loading && !state.selected) body = `<div class="asset-loading">正在读取模型结果…</div>`;
    else if (state.error && !state.selected) body = `<div class="error-banner">${esc(state.error)}</div><button type="button" class="result-retry ghost-btn">重新读取</button>`;
    else if (!project) body = `<div class="result-empty"><svg aria-hidden="true"><use href="#ic-ref"/></svg><h3>${q ? "没有匹配的结果" : "还没有模型结果"}</h3></div>`;
    else body = `<div class="result-browser ${state.selected ? "is-detail" : ""}">
      <aside class="result-projects" aria-label="结果所属项目"><div class="result-project-list-head">项目<span>${allProjects.length}</span></div>
        <div class="result-project-list">${visible.map((p) => `<button type="button" class="result-project-button ${p.key === state.project ? "active" : ""}" data-project="${p.key}" aria-pressed="${p.key === state.project}"><span>${esc(p.name)}</span><b>${p.entries.length}</b></button>`).join("")}</div></aside>
      <section class="result-content">${state.selected ? detailHtml(project) : galleryHtml(project, q)}</section></div>`;
    host.renderWorkspace(`<div class="asset-inner">${host.pageHead("模型结果", sourceTabs())}
      ${state.selected ? "" : `<div class="asset-toolbar"><input id="resultSearch" class="asset-search" type="search" aria-label="搜索模型结果" placeholder="搜索项目或算法" value="${esc(state.query)}"></div>`}${body}</div>`);
    bind(".result-source-button", (node) => { ++opening; state.source = node.dataset.source; state.project = ""; state.selected = null; state.detail = null; state.filter = "all"; render(); });
    bind(".result-project-button", (node) => { ++opening; state.project = node.dataset.project; state.selected = null; state.detail = null; state.error = ""; state.filter = "all"; render(); });
    bind(".result-filter-button", (node) => { state.filter = node.dataset.filter; render(); });
    bind(".result-open-model", (node) => openModel(project.entries.find((entry) => entry.key === node.dataset.entry)));
    bind(".result-back-button", () => { ++opening; state.selected = null; state.detail = null; state.loading = false; state.error = ""; render(); });
    bind(".result-section-button", (node) => { state.tab = node.dataset.section; render(); });
    bind(".result-feature-button", (node) => { state.feature = node.dataset.feature; render(); });
    bind(".result-retry", show);
    bind(".result-detail-retry", () => openModel(state.selected));
    bind(".res-v1-report-btn", (node) => openReport(project.items.find((item) => identity(item.store, item.run_id, item.revision) === node.dataset.run)));
    bind(".res-v2-report-btn", () => openReport(state.selected?.item || project.items[0]));
    bind(".res-open-case-btn", () => host.onOpenCase(state.selected?.item.caseId));
    $("resultSearch")?.addEventListener("input", (event) => { state.query = event.target.value; render(); });
    $("resultModelSelect")?.addEventListener("change", (event) => openModel(project.entries.find((entry) => entry.key === event.target.value)));
    $("resultFeatureSearch")?.addEventListener("input", (event) => { state.featureQuery = event.target.value; render(); });
    $("resultFeatureMetric")?.addEventListener("change", (event) => { state.featureMetric = event.target.value; render(); });
    document.querySelectorAll("[data-model-diagnostic-split]").forEach((node) => node.addEventListener("click", () => { state.split = node.dataset.modelDiagnosticSplit; render(); }));
    window.RiskMindResultCharts?.bind?.();
  }

  function galleryHtml(project, q) {
    const complete = project.entries.filter((e) => done(e.item)).length;
    const entries = project.entries.filter((e) => (state.filter === "all" || (state.filter === "completed") === Boolean(done(e.item)))
      && (!q || project.name.toLowerCase().includes(q) || `${e.algorithm || ""} ${algorithmName(e.algorithm)} ${e.item.goal || ""}`.toLowerCase().includes(q)));
    return `<div class="result-project-heading"><h3>${esc(project.name)}</h3><span>${project.items.length} 次任务 · ${project.entries.filter((e) => e.algorithm).length} 个模型</span></div>
      <div class="result-filters" role="group" aria-label="按完成状态筛选">${[["all", "全部", project.entries.length], ["completed", "已完成", complete], ["incomplete", "未完成", project.entries.length - complete]].map(([key, label, n]) =>
        `<button type="button" class="result-filter-button ${state.filter === key ? "active" : ""}" data-filter="${key}" aria-pressed="${state.filter === key}">${label}<span>${n}</span></button>`).join("")}</div>
      <div class="result-gallery">${entries.map(cardHtml).join("") || `<div class="result-empty"><h3>没有符合筛选条件的结果</h3></div>`}</div>`;
  }

  function reportButton(item, label = "验证报告") {
    if (item.source === "v2") return item.hasReport ? `<button type="button" class="res-v2-report-btn ghost-btn sm">${label}</button>` : "";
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
    state.tab = entry.algorithm ? "overview" : "records"; state.feature = ""; state.featureQuery = ""; state.featureMetric = "iv"; state.split = "";
    render();
    try {
      const item = entry.item;
      const response = item.source === "v2" ? await host.api(`/api/v2/cases/${encodeURIComponent(item.caseId)}`)
        : await host.api(`/api/v2/assets/results/v1-detail?${new URLSearchParams({ store: item.store, runId: item.run_id, revision: item.revision })}`);
      if (ticket !== opening || state.project !== project || !host.isActive()) return;
      if (item.source === "v1" && (response.run_id !== item.run_id || response.revision !== item.revision)) throw new Error("模型版本与所选结果不一致");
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
      live: detail };
  }

  function selectedModel() {
    const entry = state.selected;
    const detail = state.detail || {};
    const experiment = (detail.experiments || []).find((e) => e.experiment_id === entry.experimentId && e.algorithm === entry.algorithm);
    const validation = (detail.validations || []).find((v) => v.experiment_id === entry.experimentId && v.algorithm === entry.algorithm);
    return { experiment, validation };
  }

  function detailHtml(project) {
    const entry = state.selected;
    const [symbol, tone] = emblem(entry.algorithm);
    const selector = project.entries.length > 1 ? `<select id="resultModelSelect" class="asset-select" aria-label="切换项目模型">${project.entries.map((e, i) =>
      `<option value="${e.key}" ${e.key === entry.key ? "selected" : ""}>${esc(algorithmName(e.algorithm))} · ${esc(e.item.revision || `模型 ${i + 1}`)}${e.primary ? " · 主模型" : ""}</option>`).join("")}</select>` : "";
    const back = `<div class="result-detail-toolbar"><div><button type="button" class="result-back-button asset-back">← 项目全部结果</button>${selector}</div>
      <div>${reportButton(entry.item)}${entry.item.source === "v2" ? `<button type="button" class="res-open-case-btn ghost-btn sm">打开项目</button>${entry.item.bundleUrl ? `<a class="ghost-btn sm" href="${esc(entry.item.bundleUrl)}">下载模型包</a>` : ""}` : ""}</div></div>`;
    if (state.loading) return `${back}<div class="asset-loading">正在读取模型看板…</div>`;
    if (state.error) return `${back}<div class="error-banner">${esc(state.error)}</div><button type="button" class="result-detail-retry ghost-btn">重新读取</button>`;
    const model = selectedModel();
    const quality = qualityName(model.validation?.quality?.status || entry.quality);
    return `${back}<div class="result-dashboard-heading"><span class="result-emblem tone-${tone}" aria-hidden="true">${symbol}</span><div><h3>${esc(algorithmName(entry.algorithm))}</h3><p>${esc(project.name)}${entry.item.revision ? ` · ${esc(entry.item.revision)}` : ""}</p></div>${quality ? `<span class="result-quality-badge ${/不足|未达到/.test(quality) ? "is-attention" : ""}">${quality}</span>` : ""}</div>
      <div class="asset-section-tabs result-section-tabs" role="tablist" aria-label="模型看板内容">${[["overview", "性能概览"], ["features", "入模变量"], ["records", "建模记录"]].map(([key, label]) =>
        `<button type="button" class="result-section-button ${state.tab === key ? "active" : ""}" role="tab" aria-selected="${state.tab === key}" data-section="${key}">${label}</button>`).join("")}</div>
      ${state.tab === "features" ? featuresHtml(model) : state.tab === "records" ? recordsHtml(model) : overviewHtml(model)}`;
  }

  function overviewHtml(model) {
    const validation = model.validation;
    const metrics = validation?.metrics || {};
    const cv = model.experiment?.cv_metrics || {};
    const labels = Object.fromEntries((state.detail.features || []).map((f) => [f.feature_id, f.indicator_name]));
    const plots = window.RiskMindResultCharts?.render?.(model, state.split, { featureLabels: labels }) || "";
    return `<dl class="result-kpis">${kv("验证 AUC", number(metrics.auc))}${kv("验证 KS", number(metrics.ks))}${kv("验证 PR AUC", number(metrics.pr_auc))}
      ${kv("Brier", number(metrics.brier))}${kv("分数 PSI", number(validation?.stability?.pd_psi?.psi))}${kv("验证样本", count(metrics.sample_count))}</dl>
      <div class="result-charts">${plots}</div>
      <details class="asset-disclosure result-model-info"><summary>模型信息与训练参数</summary><dl class="result-info-grid">${kv("验证方式", designName(validation?.design))}${kv("入模变量", count(model.experiment?.selected_features?.length ?? state.selected.featureCount))}
        ${kv("开发 AUC", number(cv.auc))}${kv("开发 KS", number(cv.ks))}</dl><pre class="detail-code">${esc(JSON.stringify(model.experiment?.params || {}, null, 2))}</pre></details>`;
  }

  function modelFeatures(model) {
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
    const q = state.featureQuery.trim().toLowerCase();
    const visible = features.filter((f) => !q || `${f.feature_id} ${f.indicator_name || ""}`.toLowerCase().includes(q))
      .sort((a, b) => (b[state.featureMetric] ?? -1) - (a[state.featureMetric] ?? -1));
    const ranking = [["iv", "IV"], ["psi", "PSI"], ["missing_rate", "缺失率"],
      ...(features.some((f) => finite(f.importance)) ? [["importance", "模型重要性"]] : [])];
    const toolbar = `<div class="result-feature-toolbar"><input id="resultFeatureSearch" class="asset-search" type="search" aria-label="搜索入模变量" placeholder="搜索入模变量" value="${esc(state.featureQuery)}">
      <select id="resultFeatureMetric" class="asset-select" aria-label="变量排行指标">${ranking.map(([key, label]) => `<option value="${key}" ${state.featureMetric === key ? "selected" : ""}>${label} 排行</option>`).join("")}</select></div>`;
    const selected = visible.find((f) => f.feature_id === state.feature) || visible[0];
    if (!selected) return `${toolbar}<div class="result-empty"><h3>没有匹配的变量</h3></div>`;
    const maximum = Math.max(0.001, ...visible.map((f) => finite(f[state.featureMetric]) ? f[state.featureMetric] : 0));
    const bins = selected.bins || [];
    const hasCounts = bins.some((b) => finite(b.sample_count ?? b.count));
    const hasWoe = bins.some((b) => finite(b.woe));
    const hasLabels = bins.some((b) => b.bin_id && b.label && b.bin_id !== b.label);
    return `${toolbar}
      <div class="result-feature-layout"><section class="result-feature-rank asset-panel"><h4>入模变量 <span>${features.length}</span></h4><div class="result-rank-list">${visible.map((f) =>
        `<button type="button" class="result-feature-button ${f.feature_id === selected.feature_id ? "active" : ""}" data-feature="${esc(f.feature_id)}" aria-pressed="${f.feature_id === selected.feature_id}">
          <span title="${esc(f.feature_id)}">${esc(f.indicator_name || f.feature_id)}</span><i><b style="width:${finite(f[state.featureMetric]) ? Math.max(0, f[state.featureMetric] / maximum * 100) : 0}%"></b></i><strong>${state.featureMetric === "missing_rate" ? percent(f.missing_rate) : number(f[state.featureMetric], 3)}</strong></button>`).join("") || `<div class="asset-empty-cell">没有匹配的变量</div>`}</div></section>
      <section class="result-feature-profile asset-panel"><h4>${esc(selected.indicator_name || selected.feature_id)}</h4><dl class="result-info-grid">${kv("IV", number(selected.iv))}${kv("验证 PSI", number(selected.psi))}${kv("缺失率", percent(selected.missing_rate))}${kv("单值率", percent(selected.single_value_rate))}</dl>
        <h4>分箱事件率</h4>${bins.length ? host.renderBinBars(bins) : `<div class="asset-empty-cell">未保存该变量的分箱</div>`}
        <details class="asset-disclosure"><summary>变量属性与分箱数据</summary><code>${esc(selected.feature_id)}</code>
          <dl class="result-info-grid">${[["单变量 AUC", selected.auc], ["Gini", selected.gini], ["冻结有效系数", selected.coefficient],
            ["模型重要性", selected.importance], ["VIF", selected.vif]].filter(([, value]) => finite(value)).map(([label, value]) => kv(label, number(value))).join("")}
            ${finite(selected.selection_frequency) ? kv("折内入选频率", percent(selected.selection_frequency)) : ""}</dl>
          ${bins.length ? `<div class="asset-table-wrap"><table class="asset-table"><thead><tr><th>分箱</th>${hasLabels ? "<th>区间 / 类别</th>" : ""}${hasCounts ? "<th>样本</th>" : ""}<th>事件率</th>${hasWoe ? "<th>WOE</th>" : ""}</tr></thead><tbody>${bins.map((b) => `<tr><td>${esc(b.bin_id || b.label)}</td>${hasLabels ? `<td>${esc(b.label || b.bin_id)}</td>` : ""}${hasCounts ? `<td>${count(b.sample_count ?? b.count)}</td>` : ""}<td>${percent(b.bad_rate)}</td>${hasWoe ? `<td>${number(b.woe)}</td>` : ""}</tr>`).join("")}</tbody></table></div>` : ""}</details></section></div>`;
  }

  function recordsHtml(model) {
    const tools = { "algorithms.catalog": "确认可用算法", "knowledge.search": "检索建模依据", "features.analyze": "字段体检",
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

  async function openReport(item) {
    if (!item) return;
    const title = `${item.project_name || item.caseId} · 验证报告`;
    host.openDetailModal({ title, bodyHtml: `<div class="asset-loading">正在读取报告…</div>` });
    const token = host.getDetailRequest();
    try {
      const report = item.source === "v2" ? { markdown: item.reportMarkdown } : await host.api(`/api/v2/assets/results/v1-report?${new URLSearchParams({ store: item.store, runId: item.run_id, revision: item.revision })}`);
      if (!host.isDetailCurrent(token)) return;
      host.openDetailModal({ title, bodyHtml: `<div class="md-reader">${host.renderAssetMarkdown(report.markdown)}</div>`,
        citeText: `参考项目「${item.project_name || item.caseId}」${item.revision || ""} 的模型验证报告，请结合当前数据核对其适用性。` });
    } catch (error) {
      if (host.isDetailCurrent(token)) host.openDetailModal({ title, bodyHtml: `<div class="error-banner">${esc(error.message)}</div>` });
    }
  }

  window.RiskMindAssetResults = { init: (api) => { host = api; }, show };
})();
