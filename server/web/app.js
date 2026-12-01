(() => {


  const WELCOME_EMBLEM = `
    <svg class="welcome-mark" viewBox="65 20 192 168" aria-hidden="true">
      <defs>
        <radialGradient id="wsMarkAura"><stop stop-color="#e8f3e9" stop-opacity=".75"/><stop offset="1" stop-color="#e8f3e9" stop-opacity="0"/></radialGradient>
        <linearGradient id="wsMarkCore" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#398868"/><stop offset="1" stop-color="#1f6b54"/></linearGradient>
        <linearGradient id="wsMarkMid" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#6da881"/><stop offset="1" stop-color="#438b67"/></linearGradient>
        <linearGradient id="wsMarkSoft" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#c1dcc7"/><stop offset="1" stop-color="#a4ceb1"/></linearGradient>
      </defs>
      <ellipse cx="161" cy="108" rx="111" ry="91" fill="url(#wsMarkAura)"/>
      <g>
        <rect x="73" y="136" width="18" height="36" rx="9" fill="#d1e4d5"/>
        <rect x="99" y="106" width="18" height="75" rx="9" fill="#a8d0b2"/>
        <rect x="125" y="77" width="18" height="38" rx="9" fill="url(#wsMarkSoft)"/>
        <rect x="125" y="121" width="18" height="55" rx="9" fill="url(#wsMarkMid)"/>
        <rect x="151" y="57" width="20" height="117" rx="10" fill="url(#wsMarkCore)"/>
        <circle cx="161" cy="38" r="11" fill="url(#wsMarkCore)"/>
        <rect x="179" y="77" width="18" height="38" rx="9" fill="url(#wsMarkSoft)"/>
        <rect x="179" y="121" width="18" height="55" rx="9" fill="url(#wsMarkMid)"/>
        <rect x="205" y="106" width="18" height="75" rx="9" fill="#a8d0b2"/>
        <rect x="231" y="136" width="18" height="36" rx="9" fill="#d1e4d5"/>
      </g>
    </svg>`;

  const state = {
    cases: [],
    models: [],
    activeCaseId: null,
    activeView: "chat",
    detail: null,
    conversation: null,
    viewedSessionPath: null,
    interaction: null,
    interactionGeneration: 0,
    sse: null,
    streaming: false,
    compacting: false,
    streamBubbleEl: null,
    streamText: "",
    activeModalTab: "blank",
    activeDataTab: "dataset",
    activeSettingsTab: "general",
    drawerOpen: false,
    userClosedDrawer: false,
    pendingPrompt: null,
    settings: null,
    settingsEnv: null,
  };

  const $ = (id) => document.getElementById(id);
  const attachmentDraft = window.RiskMindChatAttachments.createDraft({
    onChange: renderComposerDraft,
    isUrlInUse: (url) => Array.from(document.querySelectorAll("img[src]")).some((img) => img.getAttribute("src") === url),
  });
  const questionDraft = window.RiskMindAgentInteractions.createDraft({ onChange: () => renderInteractionCard() });
  let questionCard = null;

  function greetingText(hasProject) {
    const name = state.settings?.preferences?.userName?.trim() || "";
    const hello = name ? `你好 ${name}，` : "你好，";
    return `${hello}今天想完成什么？`;
  }

  function autoOpenDrawerEnabled() {
    return state.settings?.preferences?.autoOpenDrawer !== false;
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function isReadOnlyProject() {
    return Boolean(state.detail?.snapshot?.readOnly || state.conversation?.readOnly);
  }

  function executionUnavailable() {
    return Boolean(state.activeCaseId && (!state.detail || isReadOnlyProject()));
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function selectedChatModel() {
    const value = $("modelSelect")?.value || "";
    const available = state.models.find((model) => `${model.provider}/${model.id}` === value);
    if (available) return available;
    const active = state.conversation?.activeModel;
    if (!value || (active && `${active.provider}/${active.id}` === value)) return active || {};
    const separator = value.indexOf("/");
    return separator < 0 ? {} : { provider: value.slice(0, separator), id: value.slice(separator + 1) };
  }

  function attachmentCard(attachment, isDraft = false) {
    const card = document.createElement("div");
    card.className = `attachment-card${attachment.kind === "image" ? " is-image" : ""}${attachment.pending ? " is-pending" : ""}`;
    const src = isDraft ? attachment.previewUrl : attachment.url;
    const preview = attachment.kind === "image"
      ? `<button type="button" class="attachment-preview" aria-label="查看 ${esc(attachment.name)}"><img src="${esc(src)}" alt="${esc(attachment.name)}" /></button>`
      : `<span class="attachment-file-icon" aria-hidden="true"><svg width="21" height="21" viewBox="0 0 24 24"><use href="#ic-ref"/></svg></span>`;
    card.innerHTML = `
      ${preview}
      <div class="attachment-meta">
        <span class="attachment-name" title="${esc(attachment.name)}">${esc(attachment.name)}</span>
        <span class="attachment-size">${formatBytes(attachment.size)}</span>
      </div>
      ${isDraft ? `<button type="button" class="attachment-remove" aria-label="移除 ${esc(attachment.name)}" title="移除附件" ${attachment.pending ? "disabled" : ""}>×</button>` : ""}`;
    if (attachment.kind === "image") {
      card.querySelector(".attachment-preview").addEventListener("click", () => openLightbox(src, attachment.name));
    } else if (!isDraft) {
      const link = document.createElement("a");
      link.className = "attachment-download";
      link.href = attachment.url;
      link.download = attachment.name;
      link.setAttribute("aria-label", `下载 ${attachment.name}`);
      link.title = `下载 ${attachment.name}`;
      link.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-download"/></svg>`;
      card.appendChild(link);
    }
    if (isDraft) card.querySelector(".attachment-remove").addEventListener("click", () => attachmentDraft.remove(attachment.key));
    return card;
  }

  function renderComposerDraft(draft = attachmentDraft.getState()) {
    const list = $("chatAttachmentDrafts");
    list.replaceChildren(...draft.items.map((attachment) => attachmentCard(attachment, true)));
    list.hidden = draft.items.length === 0;
    const input = $("chatInput");
    if (input.value !== draft.text) {
      input.value = draft.text;
      autoResizeTextarea();
    }
    $("chatAttachmentInput").accept = draft.limits.accept;
    const validation = attachmentDraft.validate(selectedChatModel());
    const feedback = $("chatComposerFeedback");
    input.disabled = executionUnavailable();
    input.placeholder = isReadOnlyProject() ? "历史项目仅供查看，请新建项目继续工作" : "发消息，或拖入图片和文件…";
    $("composerNewBtn").disabled = executionUnavailable();
    $("chatAttachmentInput").disabled = executionUnavailable();
    feedback.textContent = isReadOnlyProject() ? "历史项目只读。新建项目后可继续编写代码和分析。" : draft.error || validation;
    if (draft.error.startsWith("发送失败")) feedback.textContent += " 再次发送可重试。";
    feedback.hidden = !feedback.textContent;
    feedback.classList.toggle("is-warning", Boolean(validation) && !draft.error.startsWith("发送失败"));
    const sendBtn = $("sendBtn");
    const interactionBlocked = ["waiting_user", "paused", "pausing", "cancelling"].includes(state.interaction?.status);
    sendBtn.disabled = executionUnavailable() || draft.busy || interactionBlocked || (!draft.text.trim() && draft.items.length === 0) || Boolean(validation);
    sendBtn.setAttribute("aria-busy", String(draft.busy));
    sendBtn.title = interactionBlocked ? state.interaction.status === "waiting_user" ? "请先回答上方问题" : state.interaction.status === "cancelling" ? "正在取消任务" : "请先继续当前任务" : draft.busy ? "正在发送" : state.streaming ? "发送补充消息" : "发送消息";
    sendBtn.setAttribute("aria-label", sendBtn.title);
  }

  function userMessageNode(text, attachments = [], entryId = null) {
    const group = document.createElement("div");
    group.className = "msg-group is-user";
    group.retryMessage = { caseId: state.activeCaseId, text: text || "", attachments: attachments.slice(), entryId };
    const wrap = document.createElement("div");
    wrap.className = "msg-user-wrap";
    if (attachments.length) {
      const strip = document.createElement("div");
      strip.className = "message-attachments";
      strip.append(...attachments.map((attachment) => attachmentCard(attachment)));
      wrap.appendChild(strip);
    }
    if (text) {
      const bubble = document.createElement("div");
      bubble.className = "msg-user-bubble";
      bubble.textContent = text;
      wrap.appendChild(bubble);
    }
    if (entryId && !isReadOnlyProject()) {
      const actions = document.createElement("div");
      actions.className = "msg-hover-bar";
      actions.innerHTML = `<button type="button" class="mini-action"><svg width="11" height="11" viewBox="0 0 24 24"><use href="#ic-branch"/></svg><span>另起分支</span></button>`;
      actions.querySelector("button").addEventListener("click", () => forkAt(entryId));
      wrap.appendChild(actions);
    }
    group.appendChild(wrap);
    return group;
  }

  function serverRetryMessage(message, caseId) {
    if (!message || message.caseId !== caseId || typeof message.text !== "string" || !Array.isArray(message.attachments)) return null;
    const validAttachments = message.attachments.every((attachment) => attachment
      && typeof attachment.id === "string" && attachment.id.trim()
      && typeof attachment.name === "string" && attachment.name.trim()
      && ["image", "data"].includes(attachment.kind)
      && typeof attachment.mimeType === "string"
      && Number.isFinite(attachment.size) && attachment.size > 0
      && typeof attachment.url === "string" && attachment.url.trim());
    if (!validAttachments || (!message.text.trim() && message.attachments.length === 0)) return null;
    return { caseId, text: message.text, attachments: message.attachments };
  }

  function retryMessageKey(message) {
    return message ? JSON.stringify([message.caseId, message.text, message.attachments.map((attachment) => attachment.id)]) : "";
  }

  function modelFailureNode(errorMessage, retryMessage) {
    const row = window.RiskMindChatAttachments.createModelErrorNotice({
      document,
      errorMessage,
      retryMessage,
      onRetry: (message) => {
        if (state.activeCaseId !== message.caseId) return;
        attachmentDraft.setText($("chatInput").value);
        attachmentDraft.restoreSavedMessage(message);
        autoResizeTextarea();
        $("chatInput").focus();
      },
    });
    row.modelFailureMessage = errorMessage;
    row.retrySourceKey = retryMessageKey(retryMessage);
    return row;
  }

  function humanToolTitle(toolName, args) {
    if (toolName === "python_exec") return args?.label?.trim() || "运行 Python 代码";
    if (toolName === "dev_read") return `读取文件：${args?.path || ""}`;
    if (toolName === "dev_write" || toolName === "dev_edit") return `保存文件：${args?.path || ""}`;
    if (toolName === "ask_user") return "询问你的选择";
    if (toolName === "search_vknow") return "查询 vKnow 知识库";
    return toolName;
  }

  function vknowStatus(details) {
    return { found: "已找到来源", no_match: "无匹配", timeout: "超时", unavailable: "暂不可用", dataset_unavailable: "知识库未配置", scope_unavailable: "当时无法查询" }[details?.vknowStatus];
  }

  function appendVKnowSources(card, details) {
    if (!Array.isArray(details?.vknowSources)) return;
    for (const source of details.vknowSources) {
      if (!/^vknow-[a-f0-9]{20}-[1-3]$/.test(source.id)) continue;
      const meta = [source.sourceVersion, source.chunkId && `片段 ${source.chunkId}`].filter(Boolean).join(" · ");
      const item = document.createElement("details");
      item.id = source.id;
      item.className = "vknow-source step-body";
      item.innerHTML = `<summary>${esc(source.title)}</summary><p>${esc(source.excerpt)}</p>${meta ? `<small>${esc(meta)}</small>` : ""}`;
      card.appendChild(item);
    }
  }

  function renderMarkdown(md) {
    const src = String(md || "");
    const codeBlocks = [];
    const text = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push(`<pre><code class="lang-${esc(lang)}">${esc(code.trimEnd())}</code></pre>`);
      return `@@CODEBLOCK_${idx}@@`;
    });

    const lines = text.split(/\r?\n/);
    const out = [];
    let inList = false;
    let inTable = false;

    const inlineFmt = (line) =>
      esc(line)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
        .replace(/\[([^\]]+)\]\(#(vknow-[a-f0-9]{20}-[1-3])\)/g, '<a class="vknow-citation" href="#$2">$1</a>');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) {
        if (inList) { out.push("</ul>"); inList = false; }
        if (inTable) { out.push("</tbody></table></div>"); inTable = false; }
        out.push(line.trim());
        continue;
      }
      if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
        const nextLine = lines[i + 1] || "";
        if (!inTable && /^\s*\|[\s:-]+\|/.test(nextLine)) {
          if (inList) { out.push("</ul>"); inList = false; }
          const headers = line.trim().slice(1, -1).split("|").map((c) => `<th>${inlineFmt(c.trim())}</th>`).join("");
          out.push(`<div class="table-wrap"><table><thead><tr>${headers}</tr></thead><tbody>`);
          inTable = true;
          i++;
          continue;
        }
        if (inTable) {
          const cols = line.trim().slice(1, -1).split("|").map((c) => `<td>${inlineFmt(c.trim())}</td>`).join("");
          out.push(`<tr>${cols}</tr>`);
          continue;
        }
      } else if (inTable) {
        out.push("</tbody></table></div>");
        inTable = false;
      }

      if (/^#{1,3}\s+/.test(line)) {
        if (inList) { out.push("</ul>"); inList = false; }
        const lvl = line.match(/^(#+)/)[1].length;
        out.push(`<h${lvl}>${inlineFmt(line.replace(/^#+\s+/, ""))}</h${lvl}>`);
      } else if (/^\s*[-*]\s+/.test(line)) {
        if (!inList) { out.push("<ul>"); inList = true; }
        out.push(`<li>${inlineFmt(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      } else if (line.trim() === "") {
        if (inList) { out.push("</ul>"); inList = false; }
      } else {
        if (inList) { out.push("</ul>"); inList = false; }
        out.push(`<p>${inlineFmt(line)}</p>`);
      }
    }
    if (inList) out.push("</ul>");
    if (inTable) out.push("</tbody></table></div>");

    let html = out.join("\n");
    codeBlocks.forEach((blk, idx) => {
      html = html.replace(`@@CODEBLOCK_${idx}@@`, blk);
    });
    return html;
  }

  async function api(url, opts = {}) {
    if (opts.method === "POST" && /\/(fork|session\/switch)$/.test(url)) state.interactionGeneration++;
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
    return data;
  }

  function setDrawerOpen(open, fromUser = false) {
    state.drawerOpen = open;
    if (fromUser && !open) state.userClosedDrawer = true;
    if (open) state.userClosedDrawer = false;
    $("artifactDrawer").hidden = !open;
    $("workspaceBody").classList.toggle("drawer-open", open);
    $("drawerToggleBtn").classList.toggle("is-active", open);
  }

  function showChatView() {
    state.activeView = "chat";
    $("workspaceBody").hidden = false;
    $("drawerToggleBtn").hidden = false;
    if (state.activeCaseId && state.detail) {
      updateCaseHeaderPills();
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
    }
  }

  async function init() {
    bindStaticEvents();
    try {
      const [health, cfg] = await Promise.all([
        api("/api/v2/health"), api("/api/v2/settings"),
      ]);
      state.models = health.models || [];
      attachmentDraft.setLimits(health.attachmentLimits);
      state.settings = { preferences: cfg.preferences };
      state.settingsEnv = cfg.env || null;
      renderModels();
      await refreshCases();
      const entry = new URLSearchParams(window.location.search);
      const requestedProject = state.cases.find((item) => item.caseId === entry.get("project"));
      if (entry.has("assetDraft")) {
        renderEmptyWelcome();
        $("chatInput").value = sessionStorage.getItem("riskmindAssetCitation") || "";
        sessionStorage.removeItem("riskmindAssetCitation");
        attachmentDraft.setText($("chatInput").value);
        renderComposerDraft();
      }
      else if (state.cases.length) await selectCase((requestedProject || state.cases[0]).caseId);
      else renderEmptyWelcome();
      if (entry.has("newProject")) openNewCaseModal("blank");
    } catch (error) {
      console.error(error);
      $("chatComposerFeedback").textContent = `加载失败：${error.message}。请检查服务后刷新页面。`;
      $("chatComposerFeedback").hidden = false;
    }
  }

  function renderModels() {
    const preferred = state.settings?.preferences?.defaultModel || "";
    const selects = [$("modelSelect"), $("setDefaultModel")].filter(Boolean);
    for (const sel of selects) {
      sel.innerHTML = "";
      if (state.models.length === 0) {
        sel.innerHTML = `<option value="">未配置模型</option>`;
        continue;
      }
      for (const m of state.models) {
        const val = `${m.provider}/${m.id}`;
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = m.name || m.id;
        if (preferred ? val === preferred : m.isDefault) opt.selected = true;
        sel.appendChild(opt);
      }
    }
    renderComposerDraft();
  }

  async function refreshCases() {
    const data = await api("/api/v2/cases");
    state.cases = data.cases || [];
    $("projectCount").textContent = String(state.cases.length);
    renderCaseList();
  }

  function renderCaseList() {
    const el = $("caseList");
    if (!state.cases.length) { el.innerHTML = `<div class="empty-state" style="padding:18px 8px">还没有项目</div>`; return; }
    el.innerHTML = state.cases.map(c => {
      const active = c.caseId === state.activeCaseId ? "active" : "";
      const subText = c.readOnly ? "历史项目 · 只读" : c.goal || "代码与数据分析";
      return `<button type="button" class="project-item ${active}" data-case="${esc(c.caseId)}">
        <div class="project-row-top"><span class="proj-dot"></span><span class="proj-name">${esc(c.caseId)}</span></div>
        <div class="proj-sub" title="${esc(subText)}">${esc(subText)}</div></button>`;
    }).join("");
    el.querySelectorAll(".project-item").forEach(node => node.addEventListener("click", () => selectCase(node.dataset.case).catch(error => alert(error.message))));
  }

  function renderEmptyWelcome() {
    state.interactionGeneration++;
    state.interaction = null;
    renderInteractionCard();
    updateStreamingUI();
    $("activeCaseTitle").textContent = "新对话";
    $("phasePill").hidden = true;
    $("caseDataBtn").hidden = true;
    $("exportNbBtn").hidden = true;
    renderComposerDraft();
    renderChartsTab();
    renderExperimentsTab();
    renderCodeTab();
    renderDeliveryTab();
    const stream = $("chatStream");
    stream.classList.add("is-empty");
    stream.innerHTML = `
      <div class="conversation-inner">
        <div class="welcome-hero">
          ${WELCOME_EMBLEM}
          <h1>${esc(greetingText(false))}</h1>
        </div>
      </div>`;
  }

  async function selectCase(caseId) {
    state.interactionGeneration++;
    attachmentDraft.setText($("chatInput").value);
    state.activeCaseId = caseId;
    state.detail = null;
    state.conversation = null;
    state.viewedSessionPath = null;
    state.interaction = null;
    state.streaming = false;
    state.compacting = false;
    state.streamBubbleEl = null;
    state.streamText = "";
    renderInteractionCard();
    attachmentDraft.selectCase(caseId);
    renderComposerDraft();
    state.userClosedDrawer = false;
    if (state.activeView !== "chat") showChatView();
    renderCaseList();
    if (state.sse) { state.sse.close(); state.sse = null; }
    await reloadActiveCase();
    if (state.activeCaseId === caseId && !isReadOnlyProject()) {
      connectSse(caseId);
      // Refresh after subscribing so an event during initial loading is not lost.
      await reloadActiveCase();
    }
  }

  function updateCaseHeaderPills() {
    const s = state.detail?.snapshot;
    if (!s) return;
    $("activeCaseTitle").textContent = s.caseId;
    $("activeCaseTitle").title = s.goal || "";
    $("phasePill").textContent = s.readOnly ? "历史项目 · 只读" : "历史会话 · 只读";
    $("phasePill").hidden = !isReadOnlyProject();
    $("caseDataBtn").hidden = false;
    const files = state.detail.dataFiles || {};
    const count = Number(Boolean(files.dataset)) + Number(Boolean(files.dictionary)) + (files.rawFiles?.length || 0);
    $("caseDataBadge").textContent = String(count);
    $("caseDataBadge").hidden = count === 0;
  }

  function olderInteractionSnapshot(view) {
    const current = state.interaction;
    return Boolean(current && (!view || current.sessionId === view.sessionId && (view.version ?? 0) < (current.version ?? 0)));
  }

  async function reloadActiveCase() {
    if (!state.activeCaseId) return;
    const caseId = state.activeCaseId;
    const generation = state.interactionGeneration;
    const historyQuery = state.viewedSessionPath ? `?sessionPath=${encodeURIComponent(state.viewedSessionPath)}` : "";
    const data = await api(`/api/v2/cases/${encodeURIComponent(caseId)}${historyQuery}`);
    if (state.activeCaseId !== caseId || state.interactionGeneration !== generation || olderInteractionSnapshot(data.conversation?.interaction)) return;
    if (state.interaction && state.interaction.sessionId !== data.conversation?.sessionId) state.interactionGeneration++;
    state.detail = data.detail;
    state.conversation = data.conversation;
    state.interaction = data.conversation?.interaction || null;
    state.streaming = Boolean(data.conversation?.isStreaming);
    state.compacting = Boolean(data.conversation?.isCompacting);

    updateCaseHeaderPills();

    const totalArtifacts = (state.detail.charts?.length || 0) + (state.detail.artifacts?.length || 0);
    $("artifactTotalBadge").textContent = String(totalArtifacts);
    $("artifactTotalBadge").hidden = totalArtifacts === 0;
    if (state.activeView === "chat") {
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
    }

    // Auto-open right canvas smoothly when charts or models appear (unless disabled or user closed it)
    if (totalArtifacts > 0 && autoOpenDrawerEnabled() && !state.drawerOpen && !state.userClosedDrawer) {
      setDrawerOpen(true, false);
    }

    updateStreamingUI();
    renderBranches();
    renderChatTranscript();
    renderInteractionCard();
    renderChartsTab();
    renderExperimentsTab();
    renderCodeTab();
    renderDeliveryTab();
    if ($("caseDataModal") && !$("caseDataModal").hidden) {
      renderCaseDataModal();
    }
  }

  function connectSse(caseId) {
    state.compacting = false;
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
    const es = new EventSource(`/api/v2/cases/${encodeURIComponent(caseId)}/events`);
    state.sse = es;
    const listen = (type, handler) => es.addEventListener(type, (event) => {
      if (state.activeCaseId === caseId && state.sse === es) return handler(event);
    });

    listen("agent_start", () => {
      state.streaming = true;
      state.compacting = false;
      state.streamText = "";
      state.streamBubbleEl = null;
      updateStreamingUI();
    });

    listen("compaction_start", () => {
      state.interactionGeneration++;
      state.compacting = true;
      updateStreamingUI();
    });

    listen("compaction_end", () => {
      state.interactionGeneration++;
      state.compacting = false;
      updateStreamingUI();
    });

    listen("text_delta", (ev) => {
      const { delta } = JSON.parse(ev.data);
      state.streamText += delta;
      const inner = ensureConversationInner();
      if (!state.streamBubbleEl) {
        const grp = document.createElement("div");
        grp.className = "msg-group";
        grp.innerHTML = `
          <div class="msg-avatar">R</div>
          <div class="msg-assistant-body"></div>`;
        inner.appendChild(grp);
        state.streamBubbleEl = grp.querySelector(".msg-assistant-body");
      }
      state.streamBubbleEl.innerHTML = renderMarkdown(state.streamText);
      scrollChatBottom();
    });

    listen("tool_start", (ev) => {
      const info = JSON.parse(ev.data);
      state.streamBubbleEl = null;
      state.streamText = "";
      const inner = ensureConversationInner();
      const row = document.createElement("div");
      row.className = "step-row";
      row.id = `live-step-${info.toolCallId}`;
      const title = humanToolTitle(info.toolName, info.args);
      row.innerHTML = `
        <div class="step-card is-running">
          <div class="step-summary">
            <span class="step-left"><span class="step-icon">●</span><span class="step-label">${esc(title)}</span></span>
            <span class="step-meta">执行中…</span>
          </div>
        </div>`;
      inner.appendChild(row);
      scrollChatBottom();
    });

    listen("tool_end", (ev) => {
      const info = JSON.parse(ev.data);
      const row = document.getElementById(`live-step-${info.toolCallId}`);
      if (row) {
        const card = row.querySelector(".step-card");
        card.classList.remove("is-running");
        if (info.isError) card.classList.add("is-error");
        const icon = card.querySelector(".step-icon");
        if (icon) icon.textContent = info.isError ? "!" : "✓";
        const meta = card.querySelector(".step-meta");
        if (meta) {
          const sec = info.details?.duration_ms ? `${(info.details.duration_ms / 1000).toFixed(1)}s` : "已完成";
          meta.textContent = info.isError ? "遇到问题" : info.toolName === "ask_user" ? "等待回答"
            : info.toolName === "search_vknow" ? vknowStatus(info.details) || sec : sec;
        }
        if (info.toolName === "search_vknow") appendVKnowSources(card, info.details);

        if (Array.isArray(info.details?.charts) && info.details.charts.length > 0) {
          const strip = document.createElement("div");
          strip.className = "inline-chart-strip";
          for (const c of info.details.charts) {
            const thumb = document.createElement("div");
            thumb.className = "inline-chart-thumb";
            const src = `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/charts/${encodeURIComponent(c.filename)}?t=${Date.now()}`;
            thumb.innerHTML = `<img src="${esc(src)}" alt="${esc(c.title)}" /><span>${esc(c.title || "分析图表")}</span>`;
            thumb.addEventListener("click", () => openLightbox(src, c.title || "分析图表"));
            strip.appendChild(thumb);
          }
          row.after(strip);
        }
      }
      scrollChatBottom();
    });

    listen("case_updated", () => refreshSidePanelsOnly());
    listen("interaction_updated", (ev) => {
      const view = JSON.parse(ev.data);
      if (state.conversation && state.conversation.sessionId !== view.sessionId) return;
      if (olderInteractionSnapshot(view)) return;
      state.interactionGeneration++;
      state.interaction = view;
      renderInteractionCard();
      updateStreamingUI();
    });

    listen("agent_settled", async () => {
      state.streaming = false;
      state.compacting = false;
      state.streamBubbleEl = null;
      state.streamText = "";
      updateStreamingUI();
      await reloadActiveCase();
      await refreshCases();
    });

    listen("error", (ev) => {
      if (ev.data) {
        try {
          const d = JSON.parse(ev.data);
          const inner = ensureConversationInner();
          const retryMessage = serverRetryMessage(d.retryMessage, caseId);
          const errorMessage = d.message || d.errorMessage || "模型未能完成回复";
          const previous = Array.from(inner.querySelectorAll(".model-error-row")).at(-1);
          if (previous?.modelFailureMessage === errorMessage && previous?.retrySourceKey === retryMessageKey(retryMessage)) return;
          inner.appendChild(modelFailureNode(errorMessage, retryMessage));
          scrollChatBottom();
        } catch {}
      }
    });
  }

  function ensureConversationInner() {
    const stream = $("chatStream");
    stream.classList.remove("is-empty");
    let inner = stream.querySelector(".conversation-inner");
    if (!inner || inner.querySelector(".welcome-hero")) {
      stream.innerHTML = `<div class="conversation-inner"></div>`;
      inner = stream.querySelector(".conversation-inner");
    }
    return inner;
  }

  async function refreshSidePanelsOnly() {
    if (!state.activeCaseId) return;
    try {
      const caseId = state.activeCaseId;
      const generation = state.interactionGeneration;
      const data = await api(`/api/v2/cases/${encodeURIComponent(caseId)}`);
      if (state.activeCaseId !== caseId || state.interactionGeneration !== generation || olderInteractionSnapshot(data.conversation?.interaction)) return;
      if (state.conversation && state.conversation.sessionId !== data.conversation?.sessionId) { await reloadActiveCase(); return; }
      state.detail = data.detail;
      state.interaction = data.conversation?.interaction || null;
      renderInteractionCard();
      updateStreamingUI();
      renderComposerDraft();
      updateCaseHeaderPills();
      const totalArtifacts = (state.detail.charts?.length || 0) + (state.detail.artifacts?.length || 0);
      $("artifactTotalBadge").textContent = String(totalArtifacts);
      $("artifactTotalBadge").hidden = totalArtifacts === 0;
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
      if (totalArtifacts > 0 && autoOpenDrawerEnabled() && !state.drawerOpen && !state.userClosedDrawer) {
        setDrawerOpen(true, false);
      }
          renderChartsTab();
      renderExperimentsTab();
      renderCodeTab();
      renderDeliveryTab();
      if ($("caseDataModal") && !$("caseDataModal").hidden) {
        renderCaseDataModal();
      }
    } catch {}
  }

  function updateStreamingUI() {
    const readOnly = isReadOnlyProject();
    const status = readOnly ? "idle" : state.interaction?.status || (state.streaming ? "running" : "idle");
    const labels = { running: "正在思考与分析…", waiting_user: "等待你的回答", pausing: "正在暂停…", paused: "已暂停", cancelling: "正在取消…", cancelled: "已取消", failed: "执行遇到问题" };
    $("streamStatus").hidden = !state.activeCaseId || (status === "idle" && !state.streaming);
    $("streamStatus").textContent = status === "running" && state.compacting ? "正在整理对话，完成后自动继续…" : labels[status] || "正在思考与分析…";
    $("streamStatus").title = state.interaction?.error || "";
    $("abortBtn").hidden = readOnly || !state.streaming && !["running", "waiting_user"].includes(status);
    $("abortBtn").disabled = ["pausing", "cancelling", "cancelled"].includes(status);
    $("resumeAgentBtn").hidden = readOnly || !["paused", "failed"].includes(status);
    $("agentControlMenu").hidden = readOnly || !state.activeCaseId || ["idle", "cancelled"].includes(status) && !state.streaming;
    $("sendBtn").hidden = false;
    renderComposerDraft();
  }

  function renderInteractionCard() {
    const dock = $("askDock");
    questionDraft.select(state.activeCaseId, isReadOnlyProject() ? null : state.interaction);
    const draft = questionDraft.getState();
    if (!draft.key) { dock.hidden = true; dock.replaceChildren(); questionCard = null; return; }
    dock.hidden = false;
    if (questionCard?.key === draft.key) questionCard.update();
    else {
      questionCard = window.RiskMindAgentInteractions.createCard(questionDraft, submitUserAnswer);
      dock.replaceChildren(questionCard.element);
    }
  }

  async function submitUserAnswer() {
    const caseId = state.activeCaseId;
    const sessionId = state.interaction?.sessionId;
    if (executionUnavailable()) return;
    const result = await questionDraft.submit((cid, requestId, payload) => api(`/api/v2/cases/${encodeURIComponent(cid)}/interactions/${encodeURIComponent(requestId)}/answer`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload),
    }));
    if (result.status === "submitted" && state.activeCaseId === caseId && state.interaction?.sessionId === sessionId) await reloadActiveCase();
  }

  async function controlAgent(action) {
    const caseId = state.activeCaseId;
    const sessionId = state.interaction?.sessionId;
    if (!caseId || !sessionId || executionUnavailable()) return;
    const generation = ++state.interactionGeneration;
    try {
      const view = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/session/${action}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId }),
      });
      if (state.activeCaseId !== caseId || state.interaction?.sessionId !== sessionId) return;
      if (state.interactionGeneration === generation && !olderInteractionSnapshot(view)) {
        state.interactionGeneration++;
        state.interaction = view;
        renderInteractionCard(); updateStreamingUI();
      }
      await reloadActiveCase();
    } catch (error) { alert(error.message); }
  }

  function scrollChatBottom() {
    const el = $("chatStream");
    el.scrollTop = el.scrollHeight;
  }

  function renderBranches() {
    const files = state.conversation?.sessionFiles || [];
    const sec = $("branchSection");
    if (files.length <= 1) {
      sec.hidden = true;
      return;
    }
    sec.hidden = false;
    $("branchList").innerHTML = files
      .map(
        (f, i) => `
      <button type="button" class="branch-item ${f.active ? "active" : ""}" data-path="${esc(f.path)}">
        <span>分支 ${files.length - i}</span>
        <small>${[f.active ? "当前" : "", f.readOnly || f.compatible === false || state.detail?.snapshot?.readOnly ? "只读" : ""].filter(Boolean).join(" · ")}</small>
      </button>`,
      )
      .join("");
    $("branchList").querySelectorAll(".branch-item").forEach((node) => {
      node.addEventListener("click", async () => {
        const caseId = state.activeCaseId;
        const file = files.find(item => item.path === node.dataset.path);
        if (!caseId || !file || node.disabled) return;
        const readOnly = state.detail?.snapshot?.readOnly || file.readOnly || file.compatible === false;
        let generation;
        try {
          if (!readOnly) {
            const switching = api(`/api/v2/cases/${encodeURIComponent(caseId)}/session/switch`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionPath: file.path }),
            });
            generation = state.interactionGeneration;
            await switching;
          } else generation = ++state.interactionGeneration;
          if (state.activeCaseId !== caseId || state.interactionGeneration !== generation) return;
          state.viewedSessionPath = readOnly ? file.path : null;
          state.interaction = null;
          state.streaming = false;
          state.compacting = false;
          state.streamBubbleEl = null;
          state.streamText = "";
          if (state.sse) { state.sse.close(); state.sse = null; }
          await reloadActiveCase();
          if (state.activeCaseId === caseId && state.interactionGeneration === generation && !isReadOnlyProject()) {
            connectSse(caseId);
            await reloadActiveCase();
          }
        } catch (error) { alert(error.message); }
      });
    });
  }

  function renderChatTranscript() {
    const container = $("chatStream");
    const msgs = state.conversation?.messages || [];
    const hasMessages = msgs.length > 0;

    if (!hasMessages) {
      container.classList.add("is-empty");
      container.innerHTML = `
        <div class="conversation-inner">
          <div class="welcome-hero">
            ${WELCOME_EMBLEM}
            <h1>${esc(greetingText(true))}</h1>
          </div>
        </div>`;
      return;
    }

    container.classList.remove("is-empty");

    const resultsByCallId = new Map();
    for (const m of msgs) {
      if (m.role === "toolResult" && m.toolResult) {
        resultsByCallId.set(m.toolResult.toolCallId, m.toolResult);
      }
    }

    container.innerHTML = `<div class="conversation-inner"></div>`;
    const inner = container.querySelector(".conversation-inner");
    let retryMessage = null;

    for (const m of msgs) {
      if (m.role === "user") {
        const userNode = userMessageNode(m.text, m.attachments || [], m.entryId);
        retryMessage = userNode.retryMessage;
        inner.appendChild(userNode);
      } else if (m.role === "assistant") {
        if (m.text && m.text.trim()) {
          const grp = document.createElement("div");
          grp.className = "msg-group";
          grp.innerHTML = `
            <div class="msg-avatar">R</div>
            <div class="msg-assistant-body">${renderMarkdown(m.text)}</div>`;
          inner.appendChild(grp);
        }
        for (const tc of m.toolCalls || []) {
          const tr = resultsByCallId.get(tc.id);
          const row = document.createElement("div");
          row.className = "step-row";
          const title = humanToolTitle(tc.name, tc.args);
          const isErr = Boolean(tr?.isError);
          const pendingQuestion = tc.name === "ask_user" && state.interaction?.request?.status === "pending" && state.interaction.request.id === tr?.details?.requestId;
          const sec = tc.name === "ask_user" && !isErr ? pendingQuestion ? "等待回答" : "已询问" : tr?.details?.duration_ms ? `${(tr.details.duration_ms / 1000).toFixed(1)}s` : tr ? "已完成" : "已执行";

          row.innerHTML = `
            <div class="step-card ${isErr ? "is-error" : ""}">
              <div class="step-summary">
                <span class="step-left"><span class="step-icon">${isErr ? "!" : "✓"}</span><span class="step-label">${esc(title)}</span></span>
                <span class="step-meta">${esc(tc.name === "search_vknow" ? vknowStatus(tr?.details) || sec : sec)}</span>
              </div>
            </div>`;
          inner.appendChild(row);
          if (tc.name === "search_vknow") appendVKnowSources(row.querySelector(".step-card"), tr?.details);

          if (Array.isArray(tr?.details?.charts) && tr.details.charts.length > 0) {
            const strip = document.createElement("div");
            strip.className = "inline-chart-strip";
            for (const c of tr.details.charts) {
              const thumb = document.createElement("div");
              thumb.className = "inline-chart-thumb";
              const src = `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/charts/${encodeURIComponent(c.filename)}`;
              thumb.innerHTML = `<img src="${esc(src)}" alt="${esc(c.title)}" /><span>${esc(c.title || "分析图表")}</span>`;
              thumb.addEventListener("click", () => openLightbox(src, c.title || "分析图表"));
              strip.appendChild(thumb);
            }
            inner.appendChild(strip);
          }
        }
        if (m.errorMessage) inner.appendChild(modelFailureNode(m.errorMessage, retryMessage));
      }
    }
    scrollChatBottom();
  }



  function renderChartsTab() {
    const charts = state.detail?.charts || [];
    $("tabCountCharts").textContent = String(charts.length);
    const el = $("tab-charts");
    if (charts.length === 0) {
      el.innerHTML = `<div class="empty-state">分析过程中绘制的图表会自动沉淀在这里，点击可放大查看。</div>`;
      return;
    }
    el.innerHTML = `<div class="chart-stack">${charts
      .slice()
      .reverse()
      .map(
        (c) => `
      <div class="chart-item">
        <img src="${esc(c.url)}" alt="${esc(c.title)}" data-title="${esc(c.title)}" />
        <div class="chart-meta">
          <span>${esc(c.title || c.filename)}</span>
          <small>${esc(c.id)}</small>
        </div>
      </div>`,
      )
      .join("")}</div>`;
    el.querySelectorAll("img").forEach((img) => {
      img.addEventListener("click", () => openLightbox(img.src, img.dataset.title));
    });
  }

  function projectFileUrl(file) {
    return file.url || `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/files?path=${encodeURIComponent(file.relPath || file.path)}`;
  }

  function fileListHtml(files, emptyText) {
    if (!files.length) return `<div class="empty-state">${esc(emptyText)}</div>`;
    return `<div class="file-item-list">${files.map(file => `<div class="file-item-row">
      <div class="file-item-meta"><div class="file-item-name">${esc(file.name)}</div>
      <div class="file-item-sub">${esc(file.relPath || file.path)} · ${formatBytes(file.size)}</div></div>
      <a class="ghost-btn sm" href="${esc(projectFileUrl(file))}" download="${esc(file.name)}">下载</a></div>`).join("")}</div>`;
  }

  function renderExperimentsTab() {
    const data = state.detail?.dataFiles || {};
    const all = [data.dataset, data.dictionary, ...(data.rawFiles || []), ...(state.detail?.artifacts || [])].filter(Boolean);
    const files = [...new Map(all.map(file => [file.relPath || file.path, file])).values()];
    $("tabCountExps").textContent = String(files.length);
    $("tab-experiments").innerHTML = fileListHtml(files, "上传的文件和项目代码会显示在这里。");
  }

  function renderCodeTab() {
    const cells = state.detail?.cells || [];
    $("tabCountCells").textContent = String(cells.length);
    const el = $("tab-code");
    if (cells.length === 0) {
      el.innerHTML = `<div class="empty-state">对话中执行过的分析代码会自动留痕，支持一键导出可复现的 Notebook。</div>`;
      return;
    }
    el.innerHTML =
      `<div style="margin-bottom:10px;display:flex;justify-content:flex-end;">
        <button class="ghost-btn sm" id="innerExportNbBtn" type="button">导出分析代码 (.ipynb)</button>
      </div>` +
      cells
        .slice()
        .reverse()
        .map(
          (c) => `
      <div class="code-step">
        <div class="code-step-head">
          <span>#${c.cell_index} ${esc(c.label || "数据分析")}</span>
          <span style="font-weight:400;color:${c.ok ? "#21664c" : "#a34a3c"}">${c.ok ? `${(c.duration_ms / 1000).toFixed(1)}s` : "报错"}</span>
        </div>
        <pre>${esc(c.code || "")}</pre>
      </div>`,
        )
        .join("");
    $("innerExportNbBtn")?.addEventListener("click", exportNotebook);
  }

  function renderDeliveryTab() {
    const files = state.detail?.artifacts || [];
    const cards = state.detail?.experienceCards || [];
    const pane = $("tab-delivery");
    const caseId = state.activeCaseId;
    const statusLabels = { pending: "待审核", publishing: "等待发布回执", published: "已提交 vKnow", unknown: "发布状态待核对" };
    pane.innerHTML = cards.map((card, index) => `
      <details class="experience-card">
        <summary><span>评分卡经验卡</span><span>${esc(statusLabels[card.status])}</span></summary>
        <div class="experience-card-body">
          <pre>${esc(card.text)}</pre>
          ${card.datasetId ? `<small>vKnow 历史案例库 · ${esc(card.datasetId)}</small>` : ""}
          ${card.collectionId ? `<small>集合编号 ${esc(card.collectionId)}</small>` : ""}
          ${card.status === "unknown" ? `<small>请在 vKnow 核对集合 ${esc(card.name)}。</small>` : ""}
          ${card.canPublish && !isReadOnlyProject() ? `<button class="ghost-btn sm" type="button" data-experience-index="${index}">确认并发布</button>` : ""}
          ${card.status === "pending" && !card.canPublish ? "<small>尚未配置写入凭据或发布目标。</small>" : ""}
          <div role="status" class="experience-card-feedback"></div>
        </div>
      </details>`).join("") + fileListHtml(files, "生成的代码、报告和模型文件会显示在这里，可直接下载。");
    pane.querySelectorAll("[data-experience-index]").forEach(button => {
      button.addEventListener("click", async () => {
        if (button.disabled || caseId !== state.activeCaseId || isReadOnlyProject()) return;
        const card = cards[Number(button.dataset.experienceIndex)];
        if (!confirm("确认将上面审核的经验卡正文发布到 vKnow 历史案例库？")) return;
        button.disabled = true;
        const feedback = button.parentElement.querySelector(".experience-card-feedback");
        feedback.textContent = "正在发布…";
        try {
          await api(`/api/v2/cases/${encodeURIComponent(caseId)}/experience-cards/${encodeURIComponent(card.id)}/publish`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved: true, contentSha256: card.contentSha256, datasetId: card.datasetId }),
          });
          if (caseId === state.activeCaseId) await reloadActiveCase();
        } catch (error) {
          feedback.textContent = error.message;
          button.disabled = false;
        }
      });
    });
  }

  async function sendMessage(customText) {
    if (executionUnavailable() || ["waiting_user", "paused", "pausing", "cancelling"].includes(state.interaction?.status)) return;
    attachmentDraft.setText($("chatInput").value);
    let optimisticMessage = null;
    try {
      const result = await attachmentDraft.send({
        ...(customText !== undefined ? { message: customText } : {}),
        model: selectedChatModel(),
        streamingBehavior: state.streaming ? "steer" : undefined,
        createCase: (goal) => api("/api/v2/cases", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ goal }),
        }),
        onCaseCreated: async (caseId, { active }) => {
          if (active && attachmentDraft.getState().caseId === caseId) await selectCase(caseId);
          await refreshCases();
        },
        upload: (caseId, files) => {
          const form = new FormData();
          files.forEach((file) => form.append("files", file));
          return api(`/api/v2/cases/${encodeURIComponent(caseId)}/attachments`, { method: "POST", body: form });
        },
        beforeSubmit: ({ caseId, message, attachments }) => {
          if (state.activeCaseId !== caseId) return;
          optimisticMessage = userMessageNode(message, attachments);
          ensureConversationInner().appendChild(optimisticMessage);
          scrollChatBottom();
        },
        submit: (caseId, payload) => api(`/api/v2/cases/${encodeURIComponent(caseId)}/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        }),
      });
      if (result.status === "sent") {
        if (state.activeCaseId === result.caseId && !result.response?.streaming) await reloadActiveCase().catch(console.error);
        refreshCases().catch(console.error);
      }
    } catch {
      optimisticMessage?.remove();
      renderComposerDraft();
    }
  }

  async function forkAt(entryId) {
    if (!state.activeCaseId || executionUnavailable()) return;
    if (!confirm("从这一轮对话另起一个新分支继续尝试吗？原记录会完整保留。")) return;
    try {
      await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryId }),
      });
      await reloadActiveCase();
    } catch (err) {
      alert(`创建分支失败：${err.message}`);
    }
  }

  function exportNotebook() {
    if (!state.activeCaseId) return;
    window.location.href = `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/export/notebook`;
  }

  function openLightbox(src, title) {
    $("lightboxImg").src = src;
    $("lightboxTitle").textContent = title || "图表预览";
    $("lightbox").hidden = false;
  }

  function closeLightbox() {
    $("lightbox").hidden = true;
    $("lightboxImg").removeAttribute("src");
    attachmentDraft.releaseUnusedUrls();
  }

  function switchNewModalTab(tab) {
    state.activeModalTab = tab;
    document.querySelectorAll(".new-tab").forEach((b) => b.classList.toggle("active", b.dataset.mtab === tab));
    document.querySelectorAll(".new-panel").forEach((p) => p.classList.toggle("active", p.id === `mtab-${tab}`));
  }

  function openNewCaseModal(initialTab = "blank") {
    $("createCaseError").hidden = true;
    if ($("datasetFileInput")) $("datasetFileInput").value = "";
    if ($("dictFileInput")) $("dictFileInput").value = "";
    if ($("rawFilesInput")) $("rawFilesInput").value = "";
    $("caseIdInput").value = "";
    $("goalInput").value = "";
    switchNewModalTab(initialTab);
    $("newCaseModal").hidden = false;
  }

  function switchDataTab(tab) {
    state.activeDataTab = tab;
    document.querySelectorAll(".data-tab").forEach((b) => b.classList.toggle("active", b.dataset.dtab === tab));
    document.querySelectorAll(".data-panel").forEach((p) => p.classList.toggle("active", p.id === `dtab-${tab}`));
  }

  function showCaseDataFeedback(kind, message) {
    $("caseDataError").hidden = kind !== "error";
    $("caseDataSuccess").hidden = kind !== "success";
    if (kind === "error") $("caseDataError").textContent = message;
    if (kind === "success") $("caseDataSuccess").textContent = message;
  }

  function renderCaseDataModal() {
    if (!state.detail) return;
    const df = state.detail.dataFiles || { rawFiles: [], scratchTables: [] };
    const readOnly = isReadOnlyProject();
    $("caseDataStatus").textContent = readOnly ? "历史项目只读，可查看并下载文件。" : "输入文件保留原始版本；可按需上传或更新。";
    $("currentDatasetInfo").innerHTML = fileListHtml(df.dataset ? [df.dataset] : [], "尚未上传输入表格。");
    $("currentDictInfo").innerHTML = fileListHtml(df.dictionary ? [df.dictionary] : [], "数据字典为可选项，可用于解释字段。");
    $("datasetUploadSection").hidden = readOnly;
    $("dictionaryUploadSection").hidden = readOnly;
    $("scratchLockSection").hidden = readOnly;
    $("rawUploadSection").hidden = readOnly;
    $("askJoinRawBtn").hidden = readOnly || !df.rawFiles?.length;
    $("scratchTablesList").innerHTML = !df.scratchTables?.length ? `<div class="empty-state">项目中保存的表格会显示在这里。</div>` : `<div class="file-item-list">${df.scratchTables.map(file => `<div class="file-item-row">
      <div class="file-item-meta"><div class="file-item-name">${esc(file.relPath)}</div><div class="file-item-sub">${formatBytes(file.size)}</div></div>
      <button type="button" class="ghost-btn sm use-table-btn" data-path="${esc(file.relPath)}">作为输入表格</button></div>`).join("")}</div>`;
    $("scratchTablesList").querySelectorAll(".use-table-btn").forEach(btn => btn.addEventListener("click", async () => {
      if (executionUnavailable()) return;
      btn.disabled = true;
      try {
        await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/dataset`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scratchPath: btn.dataset.path }) });
        await reloadActiveCase(); await refreshCases(); showCaseDataFeedback("success", "已更新输入表格");
      } catch (error) { showCaseDataFeedback("error", error.message); }
      finally { btn.disabled = false; }
    }));
    $("rawFilesList").innerHTML = fileListHtml(df.rawFiles || [], "尚未上传其他文件。");
    if (!readOnly) (df.rawFiles || []).forEach((file, index) => {
      const btn = document.createElement("button");
      btn.className = "danger-link"; btn.type = "button"; btn.textContent = "移除";
      btn.addEventListener("click", async () => {
        if (executionUnavailable()) return;
        btn.disabled = true;
        try {
          await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/raw-files/${encodeURIComponent(file.name)}`, { method: "DELETE" });
          await reloadActiveCase(); await refreshCases(); showCaseDataFeedback("success", `已移除 ${file.name}`);
        } catch (error) { showCaseDataFeedback("error", error.message); }
        finally { btn.disabled = false; }
      });
      $("rawFilesList").querySelectorAll(".file-item-row")[index].appendChild(btn);
    });
  }

  async function openCaseDataModal(initialTab = "dataset") {
    if (!state.activeCaseId) {
      openNewCaseModal("upload");
      return;
    }
    showCaseDataFeedback("none", "");
    if ($("attachDatasetInput")) $("attachDatasetInput").value = "";
    if ($("attachDatasetDictInput")) $("attachDatasetDictInput").value = "";
    if ($("attachDictOnlyInput")) $("attachDictOnlyInput").value = "";
    if ($("uploadRawFilesInput")) $("uploadRawFilesInput").value = "";
    try {
      const data = await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}`);
      state.detail = data.detail;
    } catch {}
    renderCaseDataModal();
    switchDataTab(initialTab);
    $("caseDataModal").hidden = false;
  }

  function switchSettingsTab(tab) {
    state.activeSettingsTab = tab;
    document.querySelectorAll(".set-tab").forEach(b => b.classList.toggle("active", b.dataset.stab === tab));
    document.querySelectorAll(".set-panel").forEach(p => p.classList.toggle("active", p.id === `stab-${tab}`));
    $("saveSettingsBtn").hidden = tab === "about";
  }

  function populateSettingsForm() {
    const prefs = state.settings?.preferences || {};
    renderModels();
    $("setUserName").value = prefs.userName || "";
    if (prefs.defaultModel) $("setDefaultModel").value = prefs.defaultModel;
    $("setReportStyle").value = prefs.reportStyle === "detailed" ? "detailed" : "concise";
    $("setAutoOpenDrawer").checked = prefs.autoOpenDrawer !== false;
    const env = state.settingsEnv || {};
    $("settingsAboutBody").innerHTML = `
      <div class="about-row"><span>对话模型</span><strong>${esc(state.models.map(m => m.name || m.id).join("、") || "未配置")}</strong></div>
      <div class="about-row"><span>模型配置</span><code>${esc(env.modelsConfigPath || "~/.pi/agent/models.json")}</code></div>
      <div class="about-row"><span>项目目录</span><code>${esc(env.workbenchRoot || "-")}</code></div>
      <div class="about-row"><span>运行方式</span><strong>Pi Agent · 持久 Python · 项目文件</strong></div>`;
  }

  async function openSettingsModal() {
    $("settingsError").hidden = true;
    $("settingsSavedHint").hidden = true;
    try {
      const cfg = await api("/api/v2/settings");
      state.settings = { preferences: cfg.preferences };
      state.settingsEnv = cfg.env || null;
    } catch {}
    populateSettingsForm();
    switchSettingsTab(state.activeSettingsTab || "general");
    $("settingsModal").hidden = false;
  }

  function refreshWelcomeGreetingIfVisible() {
    const h1 = $("chatStream").querySelector(".welcome-hero h1");
    if (h1) h1.textContent = greetingText(Boolean(state.activeCaseId));
  }

  function autoResizeTextarea() {
    const ta = $("chatInput");
    ta.style.height = "auto";
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 48), 160)}px`;
  }

  function bindStaticEvents() {
    $("chatStream").addEventListener("click", (event) => {
      const link = event.target.closest?.(".vknow-citation");
      if (!link) return;
      const source = document.getElementById(link.getAttribute("href").slice(1));
      if (!source?.classList.contains("vknow-source")) return;
      event.preventDefault();
      source.setAttribute("open", "");
      source.scrollIntoView?.({ block: "nearest" });
    });
    const unbindFileInputs = window.RiskMindChatAttachments.bindFileInputs({
      input: $("chatInput"),
      fileInput: $("chatAttachmentInput"),
      dropZone: $("chatDropZone"),
      document,
      onFiles: (files) => {
        attachmentDraft.setText($("chatInput").value);
        if (executionUnavailable()) return;
        attachmentDraft.stageFiles(files);
        $("chatInput").focus();
      },
      onDragActive: (active) => {
        $("chatDropZone").classList.toggle("is-dragging", active);
        $("chatDropOverlay").hidden = !active;
      },
    });
    window.addEventListener("pagehide", (event) => {
      // Download navigation can fire beforeunload while this page stays open.
      // Cached pages must retain their live drafts when the user comes back.
      if (event.persisted) return;
      unbindFileInputs();
      closeLightbox();
      attachmentDraft.dispose();
    });
    renderComposerDraft();

    $("sidebarToggleBtn").addEventListener("click", () => {
      $("appShell").classList.toggle("sidebar-collapsed");
    });
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        $("appShell").classList.toggle("sidebar-collapsed");
      }
    });

    $("drawerToggleBtn").addEventListener("click", () => setDrawerOpen(!state.drawerOpen, true));
    $("drawerCloseBtn").addEventListener("click", () => setDrawerOpen(false, true));
    $("backToChatBtn")?.addEventListener("click", showChatView);
    $("exportNbBtn").addEventListener("click", exportNotebook);
    $("sendBtn").addEventListener("click", () => sendMessage());

    $("chatInput").addEventListener("input", () => {
      attachmentDraft.setText($("chatInput").value);
      autoResizeTextarea();
    });
    $("modelSelect").addEventListener("change", () => renderComposerDraft());
    $("chatInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendMessage();
      }
    });

    $("abortBtn").addEventListener("click", async () => {
      await controlAgent("pause");
    });
    $("resumeAgentBtn").addEventListener("click", () => controlAgent("resume"));
    $("cancelAgentBtn").addEventListener("click", () => {
      $("agentControlMenu").open = false;
      if (confirm("取消当前任务？已生成的结果会保留。")) controlAgent("cancel");
    });

    document.querySelectorAll(".dtab").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll(".dtab").forEach((b) => b.classList.remove("active"));
        document.querySelectorAll(".dpanel").forEach((p) => p.classList.remove("active"));
        btn.classList.add("active");
        $(`tab-${btn.dataset.tab}`).classList.add("active");
      });
    });

    const closeModal = () => { $("newCaseModal").hidden = true; };
    $("newCaseBtn").addEventListener("click", () => openNewCaseModal("blank"));
    const setAddMenuOpen = (open) => {
      $("composerAddMenu").hidden = !open;
      $("composerNewBtn").setAttribute("aria-expanded", String(open));
      if (open) $("attachChatFilesBtn").focus();
    };
    $("composerNewBtn")?.addEventListener("click", () => {
      setAddMenuOpen($("composerAddMenu").hidden);
    });
    $("attachChatFilesBtn").addEventListener("click", () => {
      setAddMenuOpen(false);
      $("chatAttachmentInput").click();
    });
    $("manageProjectDataBtn").addEventListener("click", () => {
      setAddMenuOpen(false);
      if (state.activeCaseId) openCaseDataModal("dataset");
      else openNewCaseModal("upload");
    });
    document.addEventListener("click", (event) => {
      if (!$("composerNewBtn").parentElement.contains(event.target)) setAddMenuOpen(false);
    });
    $("composerAddMenu").addEventListener("keydown", (event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const buttons = Array.from($("composerAddMenu").querySelectorAll("button"));
      const index = buttons.indexOf(document.activeElement);
      buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length].focus();
    });
    $("caseDataBtn")?.addEventListener("click", () => openCaseDataModal("dataset"));


    $("closeModalBtn").addEventListener("click", closeModal);
    $("cancelModalBtn").addEventListener("click", closeModal);
    $("newCaseModal")?.addEventListener("click", (e) => {
      if (e.target === $("newCaseModal")) closeModal();
    });

    document.querySelectorAll(".new-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchNewModalTab(btn.dataset.mtab));
    });

    $("newCaseForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("createCaseError").hidden = true;
      $("submitCaseBtn").disabled = true;
      try {
        let created;
        const caseIdVal = $("caseIdInput").value.trim() || undefined;
        const goalVal = $("goalInput").value.trim();

        if (state.activeModalTab === "blank") {
          created = await api("/api/v2/cases", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ caseId: caseIdVal, goal: goalVal }),
          });


        } else {
          const fd = new FormData();
          const ds = $("datasetFileInput").files?.[0];
          const dict = $("dictFileInput").files?.[0];
          const rawFiles = Array.from($("rawFilesInput")?.files || []);
          if (ds) fd.append("dataset", ds);
          if (dict) fd.append("dictionary", dict);
          for (const rf of rawFiles) fd.append("rawFiles", rf);
          if (caseIdVal) fd.append("caseId", caseIdVal);
          if (goalVal) fd.append("goal", goalVal);
          created = await api("/api/v2/cases", { method: "POST", body: fd });
        }
        closeModal();
        await refreshCases();
        await selectCase(created.caseId);
        if (state.pendingPrompt) {
          const queued = state.pendingPrompt;
          state.pendingPrompt = null;
          $("chatInput").value = "";
          attachmentDraft.setText("");
          autoResizeTextarea();
          await sendMessage(queued);
        }
      } catch (err) {
        $("createCaseError").textContent = err.message;
        $("createCaseError").hidden = false;
      } finally {
        $("submitCaseBtn").disabled = false;
      }
    });

    const closeDataModal = () => { $("caseDataModal").hidden = true; };
    $("closeDataModalBtn")?.addEventListener("click", closeDataModal);
    $("closeDataModalFootBtn")?.addEventListener("click", closeDataModal);
    $("caseDataModal")?.addEventListener("click", (e) => {
      if (e.target === $("caseDataModal")) closeDataModal();
    });
    document.querySelectorAll(".data-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchDataTab(btn.dataset.dtab));
    });

    $("uploadDatasetBtn")?.addEventListener("click", async () => {
      const ds = $("attachDatasetInput").files?.[0];
      if (!ds) {
        showCaseDataFeedback("error", "请先选择输入表格");
        return;
      }
      const fd = new FormData();
      fd.append("dataset", ds);
      const dict = $("attachDatasetDictInput").files?.[0];
      if (dict) fd.append("dictionary", dict);
      $("uploadDatasetBtn").disabled = true;
      showCaseDataFeedback("none", "");
      try {
        const res = await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/dataset`, {
          method: "POST",
          body: fd,
        });
        $("attachDatasetInput").value = "";
        $("attachDatasetDictInput").value = "";
        await reloadActiveCase();
        await refreshCases();
        showCaseDataFeedback("success", `已更新输入表格：${res.dataset.name}`);
      } catch (err) {
        showCaseDataFeedback("error", err.message);
      } finally {
        $("uploadDatasetBtn").disabled = false;
      }
    });



    $("uploadDictBtn")?.addEventListener("click", async () => {
      const dict = $("attachDictOnlyInput").files?.[0];
      if (!dict) {
        showCaseDataFeedback("error", "请先选择数据字典文件");
        return;
      }
      const fd = new FormData();
      fd.append("dictionary", dict);
      $("uploadDictBtn").disabled = true;
      showCaseDataFeedback("none", "");
      try {
        const res = await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/dictionary`, {
          method: "POST",
          body: fd,
        });
        $("attachDictOnlyInput").value = "";
        await reloadActiveCase();
        await refreshCases();
        showCaseDataFeedback("success", `已更新数据字典：${res.dictionary.name}`);
      } catch (err) {
        showCaseDataFeedback("error", err.message);
      } finally {
        $("uploadDictBtn").disabled = false;
      }
    });

    $("uploadRawBtn")?.addEventListener("click", async () => {
      const files = Array.from($("uploadRawFilesInput").files || []);
      if (files.length === 0) {
        showCaseDataFeedback("error", "请先选择一个或多个文件");
        return;
      }
      const fd = new FormData();
      for (const f of files) fd.append("files", f);
      $("uploadRawBtn").disabled = true;
      showCaseDataFeedback("none", "");
      try {
        const res = await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/raw-files`, {
          method: "POST",
          body: fd,
        });
        $("uploadRawFilesInput").value = "";
        await reloadActiveCase();
        await refreshCases();
        showCaseDataFeedback("success", `✓ 已上传 ${res.uploaded.length} 个文件`);
      } catch (err) {
        showCaseDataFeedback("error", err.message);
      } finally {
        $("uploadRawBtn").disabled = false;
      }
    });

    $("askJoinRawBtn")?.addEventListener("click", () => {
      closeDataModal();
      sendMessage(
        "请检查 inputs/raw/ 中的文件结构和数据质量，结合项目目标编写并运行分析代码，将代码和成果保存到 workspace/。",
      );
    });

    $("closeLightboxBtn").addEventListener("click", closeLightbox);
    $("lightbox").addEventListener("click", (e) => {
      if (e.target === $("lightbox")) closeLightbox();
    });

    const closeSettings = () => { $("settingsModal").hidden = true; };
    $("settingsBtn")?.addEventListener("click", openSettingsModal);
    $("closeSettingsBtn")?.addEventListener("click", closeSettings);
    $("cancelSettingsBtn")?.addEventListener("click", closeSettings);
    $("settingsModal")?.addEventListener("click", (e) => {
      if (e.target === $("settingsModal")) closeSettings();
    });
    document.querySelectorAll(".set-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchSettingsTab(btn.dataset.stab));
    });



    $("settingsForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      $("settingsError").hidden = true;
      $("settingsSavedHint").hidden = true;
      $("saveSettingsBtn").disabled = true;
      try {
        const payload = {
          preferences: {
            userName: $("setUserName").value.trim(),
            defaultModel: $("setDefaultModel").value,
            reportStyle: $("setReportStyle").value,
            autoOpenDrawer: $("setAutoOpenDrawer").checked,
          },
        };
        const updated = await api("/api/v2/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        state.settings = updated;
        renderModels();
        refreshWelcomeGreetingIfVisible();
        $("settingsSavedHint").textContent = "✓ 已保存并生效";
        $("settingsSavedHint").hidden = false;
      } catch (err) {
        $("settingsError").textContent = `保存失败：${err.message}`;
        $("settingsError").hidden = false;
      } finally {
        $("saveSettingsBtn").disabled = false;
      }
    });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        if (!$("composerAddMenu").hidden) {
          setAddMenuOpen(false);
          $("composerNewBtn").focus();
        }
        if (!$("settingsModal").hidden) closeSettings();
        if (!$("newCaseModal").hidden) closeModal();
        if ($("caseDataModal") && !$("caseDataModal").hidden) closeDataModal();
        if (!$("lightbox").hidden) closeLightbox();
      }
    });
  }

  init();
})();
