(() => {
  const { esc, renderMarkdown } = window.RiskMindAssetMarkdown;
  const $ = (id) => document.getElementById(id);
  const shell = $("appShell");
  const narrow = window.matchMedia("(max-width: 760px)");
  let sampleCatalog;
  if (narrow.matches) shell.classList.add("sidebar-collapsed");
  const collapse = () => shell.classList.add("sidebar-collapsed");
  $("assetSidebarToggle").addEventListener("click", () => shell.classList.toggle("sidebar-collapsed"));
  $("assetSidebarShade").addEventListener("click", collapse);
  narrow.addEventListener("change", (event) => shell.classList.toggle("sidebar-collapsed", event.matches));

  async function api(url, options) {
    const caseMatch = /^\/api\/v2\/cases\/([^/]+)$/.exec(url);
    const endpoint = caseMatch && !options ? `/api/v2/model-assets/projects/detail?caseId=${caseMatch[1]}`
      : url.replace(/^\/api\/v2\/assets\//, "/api/v2/model-assets/");
    const response = await fetch(endpoint, options);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `读取失败 (${response.status})`);
    if (endpoint === "/api/v2/model-assets/samples") sampleCatalog = data.catalog;
    return data;
  }

  function openProject(caseId) { window.location.assign(`/?project=${encodeURIComponent(caseId)}`); }
  function cite(text) {
    sessionStorage.setItem("riskmindAssetCitation", text);
    window.location.assign("/?assetDraft=1");
  }
  window.RiskMindAssets.init({ api, esc, renderMarkdown,
    onEnterAssetView(key, title) {
      $("activeAssetTitle").textContent = title;
      $("assetWorkspace").scrollTop = 0;
      history.replaceState(null, "", `#${key}`);
      if (narrow.matches) collapse();
    },
    onOpenCase: openProject, onOpenCaseData: openProject, onNewCase: () => window.location.assign("/?newProject=1"),
    onCiteToChat: cite, getActiveCaseId: () => null, getActiveCaseDetail: () => null,
    phaseLabel: (value) => ({ DRAFT: "待准备", DATA_READY: "样本就绪", VALIDATED: "已验证", DELIVERED: "已完成" })[value] || value || "当前项目",
    formatBytes: (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.round(bytes / 1024)} KB`,
    async onCreateCaseFromSample(presetId, goal) {
      if (!sampleCatalog) await api("/api/v2/assets/samples");
      const sample = sampleCatalog.find((item) => item.id === presetId);
      if (!sample?.datasetPath) throw new Error("样本文件不可用");
      const result = await api("/api/v2/cases", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ goal, datasetPath: sample.datasetPath, dictionaryPath: sample.dictionaryPath }) });
      openProject(result.caseId);
    },
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && window.RiskMindAssets.isDetailOpen()) window.RiskMindAssets.closeDetailModal();
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b") { event.preventDefault(); shell.classList.toggle("sidebar-collapsed"); }
  });
  window.addEventListener("hashchange", () => window.RiskMindAssets.openAsset(location.hash.slice(1) || "samples"));
  window.RiskMindAssets.openAsset(location.hash.slice(1) || "samples");
})();
