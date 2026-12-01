(() => {
  let host;
  let requestId = 0;
  const state = { mode: "samples", projects: null, query: "", source: "", selected: null,
    detail: null, loading: false, error: "", tab: "overview", fieldQuery: "", fieldPage: 0,
    experiment: "", version: "" };
  const $ = (id) => document.getElementById(id);
  const number = (v) => typeof v === "number" && Number.isFinite(v) ? v.toLocaleString() : "—";
  const metric = (v) => typeof v === "number" && Number.isFinite(v) ? v.toFixed(4) : "—";
  const percent = (v) => typeof v === "number" && Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : "—";
  const key = (p) => `${p.source}:${p.store || ""}:${p.project_id}`;
  const experimentKey = (e) => `${e.id}@${e.revision}`;
  const on = (id, event, fn) => $(id)?.addEventListener(event, fn);
  const bind = (selector, fn) => document.querySelectorAll(selector).forEach((el) => el.addEventListener("click", () => fn(el)));
  const kv = (label, value) => `<div class="detail-kv"><span>${host.esc(label)}</span><b>${host.esc(value ?? "—")}</b></div>`;

  async function show(mode) {
    state.mode = mode;
    const request = ++requestId;
    if (!state.detail) state.selected = null;
    const initial = state.projects === null;
    state.loading = initial;
    state.error = "";
    render();
    try {
      const data = await host.api("/api/v2/assets/projects");
      if (request !== requestId) return;
      state.projects = data.items || [];
      state.error = "";
    } catch (err) { if (request === requestId && initial) state.error = err.message; }
    if (request === requestId) { state.loading = false; render(); }
  }

  function render() {
    if (!host.isProjectView(state.mode)) return;
    const esc = host.esc;
    const headingTabs = state.mode === "indicators"
      ? `<div class="seg-tabs asset-seg"><button class="stab" data-project-exit="global">企业底库</button><button class="stab active">项目指标</button></div>`
      : `<div class="seg-tabs asset-seg"><button class="stab" data-project-exit="catalog">标准样本</button><button class="stab active">项目样本</button></div>`;
    let body;
    if (state.error) body = `<div class="error-banner">${esc(state.error)}</div><button class="ghost-btn sm" id="projectRetry">重新加载</button>`;
    else if (state.loading) body = `<div class="asset-loading">正在读取项目资产…</div>`;
    else if (state.selected && state.detail) body = detailHtml();
    else body = listHtml();
    host.renderWorkspace(`<div class="asset-inner">${host.pageHead(state.mode === "indicators" ? "指标池" : "样本库", headingTabs)}${body}</div>`);
    bind("[data-project-exit]", (el) => host.onProjectExit(state.mode, el.dataset.projectExit));
    on("projectRetry", "click", () => { state.error = ""; state.projects = null; state.selected = null; show(state.mode); });
    if (!state.loading && !state.error) state.selected && state.detail ? bindDetail() : bindList();
  }

  function listHtml() {
    const esc = host.esc;
    const projects = state.projects || [];
    const q = state.query.toLowerCase();
    const items = projects.filter((p) => (!state.source || p.source === state.source)
      && (!q || `${p.name} ${p.goal || ""} ${p.dataset_name} ${p.project_id}`.toLowerCase().includes(q)));
    const ready = projects.filter((p) => p.dataset_name).length;
    return `<div class="asset-kpi-grid cols-3">
      <div class="asset-kpi-card"><span>项目资产</span><b>${number(projects.length)}</b></div>
      <div class="asset-kpi-card"><span>已导入样本</span><b>${number(ready)}</b></div>
      <div class="asset-kpi-card"><span>数据版本</span><b>${number(projects.reduce((n, p) => n + (p.snapshot_count || 0), 0))}</b></div>
    </div>
    <div class="asset-toolbar"><input id="projectSearch" class="asset-search" type="search" aria-label="搜索项目" placeholder="搜索项目或样本" value="${esc(state.query)}">
      <select id="projectSource" class="asset-select" aria-label="项目来源"><option value="">全部来源</option><option value="v2" ${state.source === "v2" ? "selected" : ""}>当前项目</option><option value="v1" ${state.source === "v1" ? "selected" : ""}>历史项目</option></select>
      <button class="pri-btn sm" id="assetNewProject">新建项目</button></div>
    <div class="asset-table-wrap"><table class="asset-table project-table"><thead><tr><th>项目</th><th>建模样本</th><th class="num-cell">字段</th><th class="num-cell">样本量</th><th class="num-cell">版本</th><th>更新日期</th><th class="act-cell"></th></tr></thead><tbody>
    ${items.length ? items.map((p) => `<tr><td><button class="asset-title-link" data-project="${esc(key(p))}">${esc(p.name)}</button></td><td class="project-file" title="${esc(p.dataset_name)}">${esc(p.dataset_name || "未导入")}</td><td class="num-cell">${number(p.indicator_count)}</td><td class="num-cell">${number(p.sample_count)}</td><td class="num-cell">${number(p.snapshot_count)}</td><td class="date-cell">${esc(String(p.updated_at || "").slice(0, 10))}</td><td class="act-cell"><button class="mini-action" data-project="${esc(key(p))}">查看${state.mode === "indicators" ? "指标" : "样本"}<span aria-hidden="true"> →</span></button></td></tr>`).join("") : `<tr><td colspan="7" class="asset-empty-cell">没有匹配的项目</td></tr>`}
    </tbody></table></div><div class="asset-pager"><span>${items.length} 个项目</span></div>`;
  }

  function bindList() {
    on("projectSearch", "input", (e) => { state.query = e.target.value; render(); });
    on("projectSource", "change", (e) => { state.source = e.target.value; render(); });
    on("assetNewProject", "click", () => host.onNewCase());
    bind("[data-project]", (el) => {
      state.selected = (state.projects || []).find((p) => key(p) === el.dataset.project);
      state.tab = "overview"; state.fieldQuery = ""; state.fieldPage = 0; state.experiment = ""; state.version = "";
      loadDetail();
    });
  }

  async function loadDetail(snapshotId = "") {
    const request = ++requestId;
    const project = state.selected;
    state.loading = true; state.error = "";
    render();
    try {
      if (project.source === "v1") {
        const qs = new URLSearchParams({ store: project.store, projectId: project.project_id });
        if (snapshotId) qs.set("snapshotId", snapshotId);
        const data = await host.api(`/api/v2/assets/projects/detail?${qs}`);
        if (request !== requestId) return;
        state.detail = data;
      } else {
        const [response, indicators] = await Promise.all([
          host.api(`/api/v2/cases/${encodeURIComponent(project.caseId)}`),
          host.api(`/api/v2/assets/indicators?scope=project&caseId=${encodeURIComponent(project.caseId)}&limit=200`),
        ]);
        if (request !== requestId) return;
        const fields = [...(indicators.items || [])];
        let more = indicators.has_more;
        while (more) {
          const page = await host.api(`/api/v2/assets/indicators?scope=project&caseId=${encodeURIComponent(project.caseId)}&limit=200&offset=${fields.length}`);
          if (request !== requestId) return;
          if (!(page.items || []).length) throw new Error("字段列表加载不完整，请重新加载");
          fields.push(...page.items);
          more = page.has_more;
        }
        const d = response.detail || response;
        state.detail = { project, fields: fields.map((f) => ({ ...f, latest_metrics: f })),
          snapshots: [], snapshot: { dataset_name: d.dataFiles?.dataset?.name, dictionary_name: d.dataFiles?.dictionary?.name },
          versions: [], indicator_experiments: [], experiments: d.experiments || [], results: [], live: d };
      }
    } catch (err) { if (request === requestId) state.error = err.message; }
    if (request === requestId) { state.loading = false; render(); }
  }

  function detailHtml() {
    const esc = host.esc;
    const d = state.detail;
    const snapshots = d.snapshots || [];
    const snapshotId = d.project.snapshot_id;
    const snapshotsHtml = snapshots.length ? `<select class="asset-select project-version-select" id="projectSnapshot" aria-label="样本快照">${snapshots.map((s, i) => `<option value="${esc(s.snapshot_id)}" ${s.snapshot_id === snapshotId ? "selected" : ""}>样本版本 ${i + 1}${s.snapshot_id === d.project.current_snapshot_id ? " · 当前" : ""} · ${s.column_count} 字段</option>`).join("")}</select>` : "";
    return `<div class="project-detail-head"><div><button class="asset-back" id="projectBack">← 项目资产</button><h3>${esc(state.selected.name)}</h3></div><div class="project-detail-actions">${snapshotsHtml}${state.selected.source === "v2" ? `<button class="ghost-btn sm" id="projectOpenLive">打开项目</button>` : ""}</div></div>${state.mode === "samples" ? sampleDetailHtml() : indicatorDetailHtml()}`;
  }

  function sampleDetailHtml() {
    const esc = host.esc;
    const d = state.detail;
    const versions = (d.versions || []).filter((v) => v.snapshot_id === d.project.snapshot_id);
    const chosen = versions.find((v) => v.version_id === state.version) || versions[0];
    const summary = chosen?.summary || {};
    const live = d.live;
    const rows = summary.sample_count ?? live?.auditSummary?.rows;
    return `<div class="asset-kpi-grid cols-3"><div class="asset-kpi-card"><span>样本总量</span><b>${number(rows)}</b></div><div class="asset-kpi-card"><span>开发样本</span><b>${number(summary.development_count)}</b></div><div class="asset-kpi-card"><span>验证样本</span><b>${number(summary.final_count)}</b></div></div>
      <div class="asset-panel sample-version-panel"><div class="asset-section-head"><h3>数据与版本</h3>${versions.length ? `<select id="preparedVersion" class="asset-select" aria-label="准备后数据版本">${versions.map((v, i) => `<option value="${esc(v.version_id)}" ${chosen.version_id === v.version_id ? "selected" : ""}>准备版本 ${versions.length - i} · ${esc(String(v.created_at || "").slice(0, 10))}</option>`).join("")}</select>` : ""}</div>
      <div class="sample-file-grid"><div class="sample-file"><svg aria-hidden="true"><use href="#ic-sample"/></svg><div><span>建模样本</span><b>${esc(d.snapshot.dataset_name || "未导入")}</b></div></div><div class="sample-file"><svg aria-hidden="true"><use href="#ic-ref"/></svg><div><span>字段字典</span><b>${esc(d.snapshot.dictionary_name || "未导入")}</b></div></div></div>
      <div class="detail-meta-grid">${kv("字段数", number(d.snapshot.column_count ?? state.selected.indicator_count))}${kv("验证方式", chosen?.design || (live?.snapshot?.splitLocked ? "已锁定" : "尚未准备"))}${kv("坏样本率", percent(summary.bad_rate))}</div>
      ${chosen ? `<details class="asset-disclosure"><summary>样本概况与准备记录</summary><div class="detail-meta-grid">${Object.entries(summary).filter(([k]) => !["sample_count", "development_count", "final_count", "bad_rate"].includes(k)).map(([k, v]) => kv(k, typeof v === "object" ? JSON.stringify(v) : v)).join("")}</div>${Object.keys(chosen.cleaning || {}).length ? `<pre class="detail-code">${esc(JSON.stringify(chosen.cleaning, null, 2))}</pre>` : ""}</details>` : `<div class="asset-empty-cell">该样本尚未生成准备版本</div>`}
      </div>`;
  }

  function currentFields() {
    const d = state.detail;
    if (state.tab === "experiments") {
      const experiments = (d.indicator_experiments || []).filter((e) => e.snapshot_id === d.project.snapshot_id);
      const chosen = experiments.find((e) => experimentKey(e) === state.experiment) || experiments[0];
      return (chosen?.metrics || []).map((m) => ({ ...((d.fields || []).find((f) => f.field_name === m.field_name) || {}), ...m, latest_metrics: m }));
    }
    if (state.tab === "overview") {
      const selected = new Map();
      for (const experiment of d.indicator_experiments || []) {
        for (const m of experiment.metrics || []) {
          if (m.selected !== true) continue;
          const item = selected.get(m.field_name) || { ...m, latest_metrics: m, selection_count: 0, algorithms: [] };
          item.selection_count++;
          if (!item.algorithms.includes(experiment.label)) item.algorithms.push(experiment.label);
          selected.set(m.field_name, item);
        }
      }
      if (!selected.size) for (const f of d.fields || []) if (f.selected || f.latest_metrics?.selected) selected.set(f.field_name, { ...f, selection_count: 1, algorithms: [] });
      return [...selected.values()];
    }
    return d.fields || [];
  }

  function indicatorDetailHtml() {
    const esc = host.esc;
    const d = state.detail;
    const all = currentFields();
    const q = state.fieldQuery.toLowerCase();
    const filtered = all.filter((f) => !q || `${f.field_name} ${f.indicator_name || ""} ${f.description || ""}`.toLowerCase().includes(q));
    const items = filtered.slice(state.fieldPage * 30, (state.fieldPage + 1) * 30);
    const history = (d.indicator_experiments || []).filter((e) => e.snapshot_id === d.project.snapshot_id);
    const chosen = history.find((e) => experimentKey(e) === state.experiment) || history[0];
    return `<div class="asset-section-tabs"><button data-ind-project-tab="overview" class="${state.tab === "overview" ? "active" : ""}">入模指标总览</button><button data-ind-project-tab="experiments" class="${state.tab === "experiments" ? "active" : ""}">历史实验指标</button><button data-ind-project-tab="fields" class="${state.tab === "fields" ? "active" : ""}">当前版本字段 <span>${(d.fields || []).length}</span></button></div>
    ${state.tab === "overview" && history.some((e) => e.trained) ? `<div class="asset-chip-bar">${[...new Set(history.filter((e) => e.trained).map((e) => `${e.label} · ${JSON.stringify(e.params)}`))].map((config) => `<button class="achip" data-project-config="${esc(config)}">${esc(config.split(" · ")[0])} · 参数</button>`).join("")}</div>` : ""}
    <div class="asset-toolbar"><input id="projectFieldSearch" class="asset-search" type="search" aria-label="搜索项目指标" placeholder="搜索字段或指标名称" value="${esc(state.fieldQuery)}">${state.tab === "experiments" && history.length ? `<select class="asset-select" id="projectExperiment" aria-label="选择历史实验">${history.map((e, i) => `<option value="${esc(experimentKey(e))}" ${chosen === e ? "selected" : ""}>${esc(e.label)} · ${esc(e.revision)} · 实验 ${history.length - i}</option>`).join("")}</select>` : ""}</div>
    <div class="asset-table-wrap"><table class="asset-table"><thead><tr><th>指标 / 字段</th><th>${state.tab === "overview" ? "算法" : "类型"}</th><th class="num-cell">IV</th><th class="num-cell">Gini</th><th class="num-cell">缺失率</th><th class="num-cell">单值率</th><th class="num-cell">PSI</th><th class="act-cell">${state.tab === "overview" ? "入模次数" : "状态"}</th><th></th></tr></thead><tbody>${items.length ? items.map((f) => { const m = f.latest_metrics || {}; return `<tr><td><button class="asset-title-link" data-project-field="${esc(f.field_name)}">${esc(f.indicator_name || f.field_name)}</button>${f.indicator_name && f.indicator_name !== f.field_name ? `<div class="cell-sub"><code>${esc(f.field_name)}</code></div>` : ""}</td><td>${esc(state.tab === "overview" ? (f.algorithms || []).join(" / ") || "—" : f.data_type || "—")}</td><td class="num-cell"><strong>${metric(m.iv)}</strong></td><td class="num-cell">${metric(m.gini)}</td><td class="num-cell">${percent(m.missing_rate)}</td><td class="num-cell">${percent(m.single_value_rate)}</td><td class="num-cell">${metric(m.psi)}</td><td class="act-cell">${state.tab === "overview" ? number(f.selection_count) : (m.selected || f.selected) ? `<span class="tag tag-formal">已入模</span>` : m.iv != null ? "已体检" : "—"}</td><td class="act-cell"><button class="mini-action" data-project-field="${esc(f.field_name)}">详情</button></td></tr>`; }).join("") : `<tr><td colspan="9" class="asset-empty-cell">${state.tab === "overview" ? "还没有入模指标记录" : state.tab === "experiments" ? "还没有可展示的实验指标" : "没有匹配的字段"}</td></tr>`}</tbody></table></div>
    <div class="asset-pager"><span>${filtered.length} 个指标</span><div class="pager-btns"><button class="ghost-btn sm" id="projectFieldPrev" ${state.fieldPage === 0 ? "disabled" : ""}>上一页</button><button class="ghost-btn sm" id="projectFieldNext" ${(state.fieldPage + 1) * 30 >= filtered.length ? "disabled" : ""}>下一页</button></div></div>`;
  }

  function bindDetail() {
    on("projectBack", "click", () => { ++requestId; state.selected = null; state.detail = null; render(); });
    on("projectOpenLive", "click", () => host.onOpenCase(state.selected.caseId));
    on("projectSnapshot", "change", (e) => { state.fieldPage = 0; state.version = ""; state.experiment = ""; loadDetail(e.target.value); });
    on("preparedVersion", "change", (e) => { state.version = e.target.value; render(); });
    bind("[data-ind-project-tab]", (el) => { state.tab = el.dataset.indProjectTab; state.fieldPage = 0; state.fieldQuery = ""; render(); });
    on("projectFieldSearch", "input", (e) => { state.fieldQuery = e.target.value; state.fieldPage = 0; render(); });
    on("projectFieldPrev", "click", () => { state.fieldPage--; render(); });
    on("projectFieldNext", "click", () => { state.fieldPage++; render(); });
    on("projectExperiment", "change", (e) => {
      state.experiment = e.target.value; state.fieldPage = 0;
      const chosen = state.detail.indicator_experiments.find((x) => experimentKey(x) === state.experiment);
      if (chosen?.snapshot_id && chosen.snapshot_id !== state.detail.project.snapshot_id) loadDetail(chosen.snapshot_id);
      else render();
    });
    bind("[data-project-config]", (el) => {
      const config = el.dataset.projectConfig; const index = config.indexOf(" · ");
      host.openDetailModal({ title: `${config.slice(0, index)} · 算法参数`, bodyHtml: `<pre class="detail-code">${host.esc(JSON.stringify(JSON.parse(config.slice(index + 3)), null, 2))}</pre>` });
    });
    bind("[data-project-field]", (el) => {
      const f = currentFields().find((x) => x.field_name === el.dataset.projectField);
      if (!f) return;
      const m = f.latest_metrics || {};
      const esc = host.esc;
      host.openDetailModal({ title: f.indicator_name || f.field_name, sub: f.indicator_name && f.indicator_name !== f.field_name ? f.field_name : "",
        bodyHtml: `<div class="detail-meta-grid">${kv("IV", metric(m.iv))}${kv("Gini", metric(m.gini))}${kv("PSI", metric(m.psi))}${kv("缺失率", percent(m.missing_rate))}${kv("单值率", percent(m.single_value_rate))}${kv("数据类型", f.data_type)}</div>${f.description ? `<div class="detail-block"><h4>字段含义</h4><p>${esc(f.description)}</p></div>` : ""}<div class="detail-block"><h4>分箱坏率</h4>${host.renderBinBars(m.bins)}</div><details class="asset-disclosure"><summary>字典与字段元数据</summary><pre class="detail-code">${esc(JSON.stringify(f, null, 2))}</pre></details>`,
        citeText: `参考项目「${state.selected.name}」的指标「${f.indicator_name || f.field_name}」（字段 ${f.field_name}，IV ${metric(m.iv)}），请结合当前数据分析其适用性。` });
    });
  }

  window.RiskMindAssetProjects = { init: (api) => { host = api; }, show };
})();
