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

  const THEME_STORAGE_KEY = "riskmind.theme";
  const DRAWER_WIDTH_KEY = "riskmind.drawerWidth";

  const state = {
    cases: [],
    models: [],
    activeCaseId: null,
    expandedCases: new Set(),
    caseSessions: new Map(),
    blankCaseSessions: new Set(),
    sidebarDeletions: new Set(),
    activeView: "chat",
    detail: null,
    liveCharts: new Map(),
    conversation: null,
    thinkingOverride: null,
    viewedSessionPath: null,
    interaction: null,
    interactionGeneration: 0,
    sse: null,
    streaming: false,
    compacting: false,
    streamBubbleEl: null,
    streamText: "",
    streamThinkingEl: null,
    streamThinking: "",
    streamThinkingStartedAt: 0,
    streamTurnThinkingEls: [],
    streamStepGroupEl: null,
    streamChartStripEl: null,
    activeModalTab: "blank",
    activeDataTab: "dataset",
    activeSettingsTab: "general",
    drawerOpen: false,
    userClosedDrawer: false,
    pendingPrompt: null,
    settings: null,
    settingsEnv: null,
    telemetry: null,
    capabilitiesCatalog: null,
    themePref: "light",
    caseSearchQuery: "",
    autoScrollPinned: true,
    activePreview: null,
    confirmResolver: null,
    chartSortOrder: "asc",
    chartCategoryFilter: "all",
    lightboxGallery: null,
    fileFilterQuery: "",
    fileFilterGroup: "all",
    research: null,
    researchSettingsOpen: false,
    selectedCompareIds: [],
  };

  const $ = (id) => document.getElementById(id);

  function safeStorageGet(key) {
    try { return globalThis.localStorage?.getItem(key) || ""; } catch { return ""; }
  }
  function safeStorageSet(key, val) {
    try { globalThis.localStorage?.setItem(key, val); } catch {}
  }

  function resolveTheme(pref) {
    if (pref === "system") {
      try {
        return globalThis.matchMedia?.("(prefers-color-scheme: dark)")?.matches ? "dark" : "light";
      } catch {
        return "light";
      }
    }
    return pref === "dark" ? "dark" : "light";
  }

  function applyTheme(pref, persist = false) {
    const normalized = ["light", "dark", "system"].includes(pref) ? pref : "light";
    state.themePref = normalized;
    if (persist) safeStorageSet(THEME_STORAGE_KEY, normalized);
    const resolved = resolveTheme(normalized);
    const root = document.documentElement;
    if (root?.dataset) {
      if (resolved === "dark") root.dataset.theme = "dark";
      else delete root.dataset.theme;
    }
    const btn = $("themeToggleBtn");
    if (btn) {
      const iconId = normalized === "dark" ? "ic-moon" : normalized === "system" ? "ic-monitor" : "ic-sun";
      const label = normalized === "dark" ? "当前：深色（点击切换）" : normalized === "system" ? "当前：跟随系统（点击切换）" : "当前：浅色（点击切换）";
      btn.title = label;
      btn.setAttribute("aria-label", label);
      btn.innerHTML = `<svg width="16" height="16" viewBox="0 0 24 24"><use href="#${iconId}"/></svg>`;
    }
    document.querySelectorAll?.(".theme-opt")?.forEach((opt) => {
      opt.classList?.toggle("active", opt.dataset?.themeChoice === normalized);
    });
  }

  function showToast(message, tone = "info") {
    const text = String(message || "").trim();
    if (!text) return;
    const stack = $("toastStack");
    if (!stack || typeof document.createElement !== "function") return;
    const item = document.createElement("div");
    item.className = `toast-item is-${tone}`;
    const iconId = tone === "error" ? "ic-alert" : tone === "success" ? "ic-check" : "ic-sparkle";
    item.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><use href="#${iconId}"/></svg><span>${esc(text)}</span>`;
    stack.appendChild(item);
    setTimeout(() => { item.remove?.(); }, 3200);
  }

  function settleConfirmDialog(result) {
    const modal = $("confirmModal");
    if (modal) modal.hidden = true;
    const resolver = state.confirmResolver;
    state.confirmResolver = null;
    if (resolver) resolver(Boolean(result));
  }

  function ensureConfirmModalWired() {
    const modal = $("confirmModal");
    if (!modal || modal._wired) return;
    modal._wired = true;
    $("confirmModalOkBtn")?.addEventListener("click", () => settleConfirmDialog(true));
    $("confirmModalCancelBtn")?.addEventListener("click", () => settleConfirmDialog(false));
    $("closeConfirmModalBtn")?.addEventListener("click", () => settleConfirmDialog(false));
    modal.addEventListener("click", (e) => {
      if (e.target === modal) settleConfirmDialog(false);
    });
  }

  function openConfirmDialog({ title = "确认操作", message = "", confirmLabel = "确认", tone = "primary" } = {}) {
    const modal = $("confirmModal");
    if (!modal || !$("confirmModalOkBtn")) {
      return Promise.resolve(Boolean(globalThis.confirm?.(message)));
    }
    ensureConfirmModalWired();
    if (state.confirmResolver) settleConfirmDialog(false);
    $("confirmModalTitle").textContent = title;
    $("confirmModalMessage").textContent = message;
    const okBtn = $("confirmModalOkBtn");
    okBtn.textContent = confirmLabel;
    okBtn.classList?.toggle("is-danger", tone === "danger");
    modal.hidden = false;
    okBtn.focus?.();
    return new Promise((resolve) => { state.confirmResolver = resolve; });
  }

  async function copyTextToClipboard(text, btn) {
    const raw = String(text ?? "");
    let ok = false;
    try {
      if (globalThis.navigator?.clipboard?.writeText) {
        await globalThis.navigator.clipboard.writeText(raw);
        ok = true;
      }
    } catch {}
    if (!ok) {
      try {
        const ta = document.createElement("textarea");
        ta.value = raw;
        if (ta.style) { ta.style.position = "fixed"; ta.style.opacity = "0"; }
        document.body?.appendChild?.(ta);
        ta.select?.();
        ok = Boolean(document.execCommand?.("copy"));
        ta.remove?.();
      } catch {}
    }
    if (!ok) {
      showToast("复制失败，请手动选中复制", "error");
      return;
    }
    if (btn) {
      btn.classList?.add("is-copied");
      const lbl = btn.querySelector?.("span");
      const prev = lbl ? lbl.textContent : "";
      if (lbl) lbl.textContent = "已复制";
      setTimeout(() => {
        btn.classList?.remove("is-copied");
        if (lbl) lbl.textContent = prev || "复制";
      }, 1600);
    } else {
      showToast("已复制到剪贴板", "success");
    }
  }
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
    if ($("modelPickerBtn")) $("modelPickerBtn").disabled = executionUnavailable();
    if ($("thinkingPickerBtn")) $("thinkingPickerBtn").disabled = executionUnavailable();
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

  function assistantAvatarHtml() {
    return `<div class="msg-avatar" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 18 18" fill="currentColor">
        <g transform="rotate(-8 9 9)">
          <rect x="2" y="2" width="6" height="6" rx="1.25" />
          <rect x="10" y="2" width="6" height="6" rx="1.25" />
          <rect x="2" y="10" width="6" height="6" rx="1.25" opacity=".78" />
          <rect x="10" y="10" width="6" height="6" rx="1.25" opacity=".55" />
        </g>
      </svg>
    </div>`;
  }

  function createAssistantMessageGroup(rawMarkdown = "") {
    const grp = document.createElement("div");
    grp.className = "msg-group";
    grp._rawMarkdown = String(rawMarkdown || "");
    grp.innerHTML = `
      ${assistantAvatarHtml()}
      <div class="msg-assistant-wrap">
        <div class="msg-assistant-body">${rawMarkdown ? renderMarkdown(rawMarkdown) : ""}</div>
        <div class="msg-assistant-actions">
          <button type="button" class="msg-act-btn msg-copy-btn" title="复制 Markdown 原文"><svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-copy"/></svg><span>复制</span></button>
        </div>
      </div>`;
    return grp;
  }

  const USER_INTERACTION_TOOLS = new Set(["ask_user", "propose_experiments"]);

  function humanToolTitle(toolName, args) {
    if (toolName === "python_exec") return args?.label?.trim() || "运行 Python 代码";
    if (toolName === "dev_read") return `读取文件：${args?.path || ""}`;
    if (toolName === "dev_write" || toolName === "dev_edit") return `保存文件：${args?.path || ""}`;
    if (toolName === "dev_glob") return `检索文件：${args?.pattern || ""}`;
    if (toolName === "dev_grep") return `检索内容：${args?.pattern || ""}`;
    if (toolName === "read_doc") return `读取文档：${args?.path || ""}`;
    if (toolName === "web_search") return "搜索公开网页";
    if (toolName === "fetch_content" || toolName === "get_search_content") return "读取网页正文";
    if (toolName === "telemetry") return "查询运行追踪";
    if (toolName === "search_model_assets") return `查询模型资产：${args?.action || ""}`;
    if (toolName === "deliver_scorecard_baseline") return "交付首版评分卡";
    if (toolName === "deliver_xgboost_baseline") return "交付首版 XGBoost";
    if (toolName === "ask_user") return "询问你的选择";
    if (toolName === "propose_experiments") return "生成实验方案供选择";
    if (toolName === "research_state_read") return "读取实验台状态";
    if (toolName === "research_record_experiment") return "记录实验结果";
    if (toolName === "research_update_state") return "更新实验台状态";
    if (toolName === "search_vknow") return "查询 vKnow 知识库";
    return toolName;
  }

  function toolCategory(toolName) {
    if (toolName === "python_exec") return "Python";
    if (["dev_read", "dev_write", "dev_edit", "dev_glob", "dev_grep", "read_doc"].includes(toolName)) return "文件";
    if (["search_vknow", "web_search", "fetch_content", "get_search_content"].includes(toolName)) return "检索";
    if (toolName === "search_model_assets") return "资产";
    if (["deliver_scorecard_baseline", "deliver_xgboost_baseline"].includes(toolName)) return "交付";
    if (["ask_user", "propose_experiments"].includes(toolName)) return "交互";
    if (["research_state_read", "research_record_experiment", "research_update_state"].includes(toolName)) return "实验";
    if (toolName === "telemetry") return "追踪";
    return "工具";
  }

  function stepStatusIconHtml(status) {
    if (status === "running") return `<span class="step-spinner" aria-hidden="true"></span>`;
    if (status === "error") return `<svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-alert"/></svg>`;
    return `<svg width="10" height="10" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-check"/></svg>`;
  }

  function highlightCode(code, lang) {
    const raw = String(code ?? "");
    const l = String(lang || "").trim().toLowerCase();
    if (!l || raw.length > 40000) return esc(raw);
    let rx = null;
    let kwSet = null;
    let isJson = false;
    let isSql = false;
    if (l === "json") {
      isJson = true;
      rx = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;
    } else if (["py", "python"].includes(l)) {
      kwSet = new Set(["False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "return", "try", "while", "with", "yield"]);
      rx = /(#[^\n]*)|('''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b(?=\s*\()|\b([A-Za-z_]\w*)\b/g;
    } else if (l === "sql") {
      isSql = true;
      kwSet = new Set(["SELECT", "FROM", "WHERE", "GROUP", "BY", "ORDER", "HAVING", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "ON", "AS", "AND", "OR", "NOT", "IN", "IS", "NULL", "CASE", "WHEN", "THEN", "ELSE", "END", "COUNT", "SUM", "AVG", "MIN", "MAX", "DISTINCT", "LIMIT", "WITH", "UNION", "ALL", "ASC", "DESC", "OVER", "PARTITION"]);
      rx = /(--[^\n]*)|('(?:''|\\.|[^'\\])*')|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;
    } else if (["sh", "bash", "shell", "zsh"].includes(l)) {
      kwSet = new Set(["if", "then", "else", "elif", "fi", "for", "while", "do", "done", "case", "esac", "export", "local", "return", "exit", "echo", "cd", "ls", "rg", "python", "pytest", "npm", "git", "curl"]);
      rx = /(#[^\n]*)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_]\w*)\b/g;
    } else if (["js", "javascript", "ts", "typescript"].includes(l)) {
      kwSet = new Set(["async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "else", "export", "extends", "false", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "interface", "let", "new", "null", "of", "return", "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while"]);
      rx = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")|\b(\d+(?:\.\d+)?)\b|\b([A-Za-z_$][\w$]*)\b(?=\s*\()|\b([A-Za-z_$][\w$]*)\b/g;
    } else {
      return esc(raw);
    }

    let out = "";
    let last = 0;
    let match;
    while ((match = rx.exec(raw)) !== null) {
      if (match.index > last) out += esc(raw.slice(last, match.index));
      const full = match[0];
      if (isJson) {
        if (match[1] !== undefined) {
          out += `<span class="${match[2] ? "tok-fn" : "tok-str"}">${esc(match[1])}</span>${match[2] ? esc(match[2]) : ""}`;
        } else if (match[3] !== undefined) {
          out += `<span class="tok-kw">${esc(full)}</span>`;
        } else {
          out += `<span class="tok-num">${esc(full)}</span>`;
        }
      } else if (isSql) {
        if (match[1] !== undefined) out += `<span class="tok-com">${esc(full)}</span>`;
        else if (match[2] !== undefined) out += `<span class="tok-str">${esc(full)}</span>`;
        else if (match[3] !== undefined) out += `<span class="tok-num">${esc(full)}</span>`;
        else if (match[4] !== undefined && kwSet.has(match[4].toUpperCase())) out += `<span class="tok-kw">${esc(full)}</span>`;
        else out += esc(full);
      } else {
        if (match[1] !== undefined) out += `<span class="tok-com">${esc(full)}</span>`;
        else if (match[2] !== undefined) out += `<span class="tok-str">${esc(full)}</span>`;
        else if (match[3] !== undefined) out += `<span class="tok-num">${esc(full)}</span>`;
        else if (match[4] !== undefined) out += kwSet.has(match[4]) ? `<span class="tok-kw">${esc(full)}</span>` : `<span class="tok-fn">${esc(full)}</span>`;
        else if (match[5] !== undefined && kwSet.has(match[5])) out += `<span class="tok-kw">${esc(full)}</span>`;
        else out += esc(full);
      }
      last = rx.lastIndex;
    }
    if (last < raw.length) out += esc(raw.slice(last));
    return out;
  }

  function stepDetailsHtml(toolName, args, resultText, expandByDefault = false) {
    const isPy = toolName === "python_exec";
    const codeText = isPy
      ? String(args?.code || "")
      : JSON.stringify(args ?? {}, null, 2);
    const outText = String(resultText || "").trim();
    if (!codeText && !outText) return "";
    const highlighted = codeText ? highlightCode(codeText.slice(0, 3000), isPy ? "python" : "json") : "";
    return `<div class="step-body"${expandByDefault ? "" : " hidden"}>
      ${highlighted ? `<pre class="step-code">${highlighted}</pre>` : ""}
      ${outText ? `<pre class="step-out">${esc(outText.slice(0, 2000))}</pre>` : ""}
    </div>`;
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

  function createStepNoteElement(rawMarkdown = "") {
    const note = document.createElement("div");
    note.className = "step-note";
    note.innerHTML = `<div class="step-note-body">${renderMarkdown(rawMarkdown)}</div>`;
    return note;
  }

  function createStepRowElement({ id = "", toolName, args, resultText = "", status = "ok", metaText = "", isError = false, isRecovered = false, durationMs = 0 }) {
    const row = document.createElement("div");
    row.className = "step-row";
    if (id) row.id = id;
    row.dataset.toolName = toolName || "";
    row.dataset.durationMs = String(Number(durationMs || 0));
    const title = humanToolTitle(toolName, args);
    const cat = toolCategory(toolName);
    const expandBody = Boolean(isError && !isRecovered);
    const bodyHtml = stepDetailsHtml(toolName, args, resultText, expandBody);
    const hasBody = Boolean(bodyHtml);
    const cardClasses = [
      "step-card",
      status === "running" ? "is-running" : "",
      isError ? "is-error" : "",
      isError && isRecovered ? "is-recovered" : "",
      expandBody && hasBody ? "is-expanded" : "",
    ].filter(Boolean).join(" ");
    row.innerHTML = `
      <div class="${cardClasses}">
        <div class="step-summary">
          <span class="step-left">
            <span class="step-icon">${stepStatusIconHtml(isError ? "error" : status)}</span>
            <span class="step-cat">${esc(cat)}</span>
            <span class="step-label">${esc(title)}</span>
          </span>
          <span class="step-right">
            <span class="step-meta">${esc(metaText)}</span>
            ${hasBody ? `<svg class="step-chevron" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg>` : ""}
          </span>
        </div>
        ${bodyHtml}
      </div>`;
    return row;
  }

  function createStepGroupElement(collapsed = false) {
    const group = document.createElement("div");
    group.className = `step-group${collapsed ? " is-collapsed" : ""}`;
    group.innerHTML = `
      <button type="button" class="step-group-toggle" aria-expanded="${String(!collapsed)}">
        <span class="step-group-left">
          <span class="step-group-icon" aria-hidden="true"><svg width="11" height="11" viewBox="0 0 24 24"><use href="#ic-check"/></svg></span>
          <span class="step-group-title">执行过程</span>
        </span>
        <span class="step-group-right">
          <span class="step-group-meta"></span>
          <svg class="step-group-chev" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg>
        </span>
      </button>
      <div class="step-group-list"></div>`;
    return group;
  }

  function setStepGroupCollapsed(group, collapsed) {
    if (!group) return;
    group.classList?.toggle?.("is-collapsed", Boolean(collapsed));
    group.querySelector?.(".step-group-toggle")?.setAttribute?.("aria-expanded", String(!collapsed));
  }

  function markPriorErrorsRecovered(group, stopBeforeRow = null) {
    if (!group || !stopBeforeRow?.dataset?.toolName) return;
    const list = group.querySelector?.(".step-group-list") || group.children?.[1];
    if (!list) return;
    for (const child of Array.from(list.children || [])) {
      if (stopBeforeRow && child === stopBeforeRow) break;
      if (!child.classList?.contains?.("step-row")) continue;
      if (child.dataset.toolName !== stopBeforeRow.dataset.toolName) continue;
      const card = child.querySelector?.(".step-card");
      if (!card?.classList?.contains?.("is-error") || card.classList.contains("is-recovered")) continue;
      card.classList.add("is-recovered");
      card.classList.remove("is-expanded");
      const body = card.querySelector?.(":scope > .step-body:not(.vknow-source)");
      if (body) body.hidden = true;
      const meta = card.querySelector?.(".step-meta");
      if (meta && meta.textContent === "遇到问题") meta.textContent = "曾失败 · 后续同工具调用成功";
    }
  }

  function hasUnresolvedErrorsInGroup(group) {
    if (!group) return false;
    const list = group.querySelector?.(".step-group-list") || group.children?.[1];
    if (!list) return false;
    for (const child of Array.from(list.children || [])) {
      if (!child.classList?.contains?.("step-row")) continue;
      const card = child.querySelector?.(".step-card");
      if (card?.classList?.contains?.("is-error") && !card.classList.contains("is-recovered")) return true;
    }
    return false;
  }

  function updateStepGroupSummary(group) {
    if (!group) return;
    const list = group.querySelector?.(".step-group-list") || group.children?.[1];
    if (!list) return;
    const children = Array.from(list.children || []);
    const rows = children.filter((el) => el.classList?.contains?.("step-row") || /\bstep-row\b/.test(el.className || ""));
    const thinkingBlocks = children.filter((el) => el.classList?.contains?.("thinking-block"));
    const activeThinking = thinkingBlocks.some((el) => el.classList?.contains?.("is-thinking"));
    let runningCount = 0;
    let unresolvedErrorCount = 0;
    let recoveredErrorCount = 0;
    let totalMs = 0;
    let lastRunningLabel = "";
    let singleStepLabel = "";
    for (const row of rows) {
      const card = row.querySelector?.(".step-card") || row.children?.[0];
      const label = row.querySelector?.(".step-label")?.textContent || "";
      if (rows.length === 1) singleStepLabel = label;
      if (card?.classList?.contains?.("is-running")) {
        runningCount++;
        lastRunningLabel = label;
      }
      if (card?.classList?.contains?.("is-error")) {
        if (card.classList.contains("is-recovered")) recoveredErrorCount++;
        else unresolvedErrorCount++;
      }
      totalMs += Number(row.dataset?.durationMs || 0);
    }
    const isActive = runningCount > 0 || activeThinking;
    group.classList?.toggle?.("is-error", unresolvedErrorCount > 0 && !isActive);
    group.classList?.toggle?.("has-retries", recoveredErrorCount > 0 && !isActive);
    const titleEl = group.querySelector?.(".step-group-title");
    const metaEl = group.querySelector?.(".step-group-meta");
    const iconEl = group.querySelector?.(".step-group-icon");
    if (titleEl) {
      if (runningCount > 0) {
        titleEl.textContent = lastRunningLabel ? `正在执行 (${rows.length}) · ${lastRunningLabel}` : `正在执行 ${rows.length} 个步骤…`;
      } else if (activeThinking) {
        titleEl.textContent = rows.length > 0 ? `正在思考…（已完成 ${rows.length} 个步骤）` : "正在思考…";
      } else if (unresolvedErrorCount > 0) {
        titleEl.textContent = `执行了 ${rows.length} 个步骤（${unresolvedErrorCount} 个遇到问题）`;
      } else if (recoveredErrorCount > 0) {
        titleEl.textContent = `执行了 ${rows.length} 个步骤（${recoveredErrorCount} 次失败，后续调用成功）`;
      } else if (rows.length === 1 && singleStepLabel) {
        titleEl.textContent = `已完成 1 个步骤 · ${singleStepLabel}`;
      } else if (rows.length > 0) {
        titleEl.textContent = `已完成 ${rows.length} 个步骤`;
      } else {
        titleEl.textContent = "执行过程";
      }
    }
    if (metaEl) {
      const metaParts = [];
      if (thinkingBlocks.length > 0) metaParts.push(thinkingBlocks.length === 1 ? "含思考" : `思考 ${thinkingBlocks.length} 次`);
      if (totalMs > 0) metaParts.push(`${(totalMs / 1000).toFixed(1)}s`);
      metaEl.textContent = metaParts.join(" · ");
    }
    if (iconEl) {
      iconEl.innerHTML = isActive
        ? `<span class="step-spinner" aria-hidden="true"></span>`
        : unresolvedErrorCount > 0
          ? `<svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-alert"/></svg>`
          : `<svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-check"/></svg>`;
    }
  }

  function renderMarkdown(md, options = {}) {
    const src = String(md || "");
    const codeBlocks = [];
    const text = src.replace(/```([\w-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
      const idx = codeBlocks.length;
      const cleanLang = String(lang || "").trim();
      const langBadge = esc(cleanLang || "text");
      const highlighted = highlightCode(code.trimEnd(), cleanLang);
      codeBlocks.push(
        `<div class="code-block"><div class="code-block-head"><span class="code-lang">${langBadge}</span><button type="button" class="code-copy-btn" aria-label="复制代码"><svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-copy"/></svg><span>复制</span></button></div><pre><code class="lang-${esc(cleanLang)}">${highlighted}</code></pre></div>`,
      );
      return `@@CODEBLOCK_${idx}@@`;
    });

    const lines = text.split(/\r?\n/);
    const out = [];
    let listTag = null;
    let inQuote = false;
    let inTable = false;

    const closeList = () => { if (listTag) { out.push(`</${listTag}>`); listTag = null; } };
    const closeQuote = () => { if (inQuote) { out.push("</blockquote>"); inQuote = false; } };
    const closeTable = () => { if (inTable) { out.push("</tbody></table></div>"); inTable = false; } };

    const resolveSafeChartUrl = (rawSrc) => {
      const s = String(rawSrc || "").trim();
      const mLocal = s.match(/^(?:\.?\/|\.\.\/\.\.\/)?scratch\/charts\/([^/\\]+)$/i);
      const caseId = options.caseId || state.activeCaseId;
      if (mLocal && caseId) {
        let filename;
        try { filename = decodeURIComponent(mLocal[1]); } catch { return null; }
        if (!/^[\w\u4e00-\u9fff .-]+\.(?:png|jpe?g|webp|gif)$/i.test(filename)) return null;
        return `/api/v2/cases/${encodeURIComponent(caseId)}/charts/${encodeURIComponent(filename)}`;
      }
      const mApi = s.match(/^\/api\/v2\/cases\/[^/]+\/charts\/([\w\u4e00-\u9fff.-]+\.(?:png|jpe?g|webp|gif))(?:\?.*)?$/i);
      if (mApi) return s;
      return null;
    };

    const inlineFmt = (line) =>
      esc(line)
        .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (full, alt, rawSrc) => {
          const safeUrl = resolveSafeChartUrl(rawSrc);
          if (!safeUrl) return full;
          return `<figure class="md-figure"><img class="md-figure-img" src="${esc(safeUrl)}" alt="${esc(alt)}" data-title="${esc(alt)}" loading="lazy" /><figcaption>${esc(alt)}</figcaption></figure>`;
        })
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/~~([^~]+)~~/g, "<del>$1</del>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
        .replace(/\[([^\]]+)\]\(#(vknow-[a-f0-9]{20}-[1-3])\)/g, '<a class="vknow-citation" href="#$2">$1</a>')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) {
        closeList(); closeQuote(); closeTable();
        out.push(line.trim());
        continue;
      }
      if (line.trim().startsWith("|") && line.trim().endsWith("|")) {
        const nextLine = lines[i + 1] || "";
        if (!inTable && /^\s*\|[\s:-]+\|/.test(nextLine)) {
          closeList(); closeQuote();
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
      } else {
        closeTable();
      }

      if (/^#{1,6}\s+/.test(line)) {
        closeList(); closeQuote();
        const lvl = line.match(/^(#+)/)[1].length;
        out.push(`<h${lvl}>${inlineFmt(line.replace(/^#+\s+/, ""))}</h${lvl}>`);
      } else if (/^\s*!\[[^\]]*\]\([^)\s]+\)\s*$/.test(line)) {
        closeList(); closeQuote();
        const renderedImg = inlineFmt(line.trim());
        out.push(renderedImg.startsWith("<figure") ? renderedImg : `<p>${renderedImg}</p>`);
      } else if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        closeList(); closeQuote();
        out.push("<hr>");
      } else if (/^\s*>\s?(.*)$/.test(line)) {
        closeList();
        if (!inQuote) { out.push("<blockquote>"); inQuote = true; }
        const content = line.replace(/^\s*>\s?/, "");
        if (content.trim()) out.push(`<p>${inlineFmt(content)}</p>`);
      } else if (/^\s*[-*]\s+/.test(line)) {
        closeQuote();
        if (listTag !== "ul") { closeList(); out.push("<ul>"); listTag = "ul"; }
        out.push(`<li>${inlineFmt(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
      } else if (/^\s*\d+\.\s+/.test(line)) {
        closeQuote();
        if (listTag !== "ol") { closeList(); out.push("<ol>"); listTag = "ol"; }
        out.push(`<li>${inlineFmt(line.replace(/^\s*\d+\.\s+/, ""))}</li>`);
      } else if (line.trim() === "") {
        closeList(); closeQuote();
      } else {
        closeList(); closeQuote();
        out.push(`<p>${inlineFmt(line)}</p>`);
      }
    }
    closeList(); closeQuote(); closeTable();

    let html = out.join("\n");
    codeBlocks.forEach((blk, idx) => {
      html = html.replace(`@@CODEBLOCK_${idx}@@`, () => blk);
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

  function setWorkspaceView(assetKey = null, title = "") {
    const showingAssets = Boolean(assetKey);
    state.activeView = assetKey || "chat";
    $("workspaceBody").hidden = showingAssets;
    $("caseCrumbs").hidden = showingAssets;
    $("caseStatus").hidden = showingAssets;
    $("caseContextActions").hidden = showingAssets;
    $("assetCrumbs").hidden = !showingAssets;
    $("assetWorkspace").hidden = !showingAssets;
    $("backToChatBtn").hidden = !showingAssets;
    if (showingAssets) {
      $("activeAssetTitle").textContent = title;
      $("assetWorkspace").scrollTop = 0;
      if (window.matchMedia?.("(max-width: 760px)").matches) $("appShell").classList.add("sidebar-collapsed");
    }
  }

  function showChatView(updateLocation = true) {
    if (state.activeView !== "chat") window.RiskMindAssets.clearActiveAsset();
    setWorkspaceView();
    if (updateLocation && window.RiskMindAssets?.isAssetKey(window.location.hash?.slice(1))) {
      window.history.pushState(null, "", window.location.pathname + window.location.search);
    }
    if (state.activeCaseId && state.detail) {
      updateCaseHeaderPills();
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
    }
  }

  function bindAssetNavigation() {
    const assets = window.RiskMindAssets;
    if (!assets) return;
    const showAssetActionError = (error) => showToast(error.message, "error");
    assets.init({
      async api(url) {
        const assetCase = /^\/api\/v2\/cases\/([^/]+)$/.exec(url);
        const endpoint = assetCase ? `/api/v2/model-assets/projects/detail?caseId=${assetCase[1]}`
          : url.replace(/^\/api\/v2\/assets\//, "/api/v2/model-assets/");
        return api(endpoint);
      },
      esc,
      renderMarkdown: window.RiskMindAssetMarkdown.renderMarkdown,
      onEnterAssetView: setWorkspaceView,
      onOpenCase: (caseId) => openProjectConversation(caseId).catch(showAssetActionError),
      onOpenCaseData: (caseId) => openProjectConversation(caseId).then(() => openCaseDataModal()).catch(showAssetActionError),
      onPreviewFile: (file, caseId) => openFilePreview(file.url, file.name, file.size, { modal: true, caseId }),
      renderResultMarkdown: (markdown, caseId) => renderMarkdown(markdown, { caseId }),
      onNewCase: () => openNewCaseModal("blank"),
      async onCiteToChat(text) {
        if (isReadOnlyProject()) await selectCase(null);
        else showChatView();
        attachmentDraft.setText([$("chatInput").value.trimEnd(), text].filter(Boolean).join("\n\n"));
        $("chatInput").focus();
      },
      getActiveCaseId: () => null,
      getActiveCaseDetail: () => null,
      phaseLabel: (value) => ({ DRAFT: "待准备", DATA_READY: "样本就绪", VALIDATED: "已验证", DELIVERED: "已完成" })[value] || value || "当前项目",
      formatBytes,
      async onCreateCaseFromSample(sample, goal) {
        if (!sample?.datasetPath) throw new Error("样本文件不可用");
        const created = await api("/api/v2/cases", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ goal, datasetPath: sample.datasetPath, dictionaryPath: sample.dictionaryPath }) });
        await refreshCases();
        await selectCase(created.caseId);
      },
    });

    function syncAssetLocation() {
      const key = window.location.hash?.slice(1);
      if (assets.isAssetKey(key)) {
        if (key !== state.activeView) void assets.openAsset(key);
      } else if (state.activeView !== "chat") {
        showChatView(false);
      }
    }

    $("modelAssetsGroup").querySelectorAll("a[data-asset]").forEach((link) => {
      link.addEventListener("click", (event) => {
        if (event.defaultPrevented || event.button > 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const key = link.dataset.asset;
        if (window.location.hash !== `#${key}`) window.history.pushState(null, "", `#${key}`);
        void assets.openAsset(key);
      });
    });
    window.addEventListener("hashchange", syncAssetLocation);
    syncAssetLocation();
  }

  function restoreSavedDrawerWidth() {
    const saved = safeStorageGet(DRAWER_WIDTH_KEY);
    if (saved && /^\d+px$/.test(saved) && $("workspaceBody")?.style?.setProperty) {
      $("workspaceBody").style.setProperty("--drawer-w", saved);
    }
  }

  async function init() {
    applyTheme(safeStorageGet(THEME_STORAGE_KEY) || "light", false);
    restoreSavedDrawerWidth();
    bindStaticEvents();
    try {
      const [health, cfg, caps] = await Promise.all([
        api("/api/v2/health"),
        api("/api/v2/settings"),
        api("/api/v2/capabilities").catch(() => null),
      ]);
      state.models = health.models || [];
      if (caps?.items) state.capabilitiesCatalog = caps.items;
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
      else if (state.cases.length) await selectCase((requestedProject || state.cases[0]).caseId, { showChat: false });
      else renderEmptyWelcome();
      if (entry.has("newProject")) openNewCaseModal("blank");
    } catch (error) {
      console.error(error);
      $("chatComposerFeedback").textContent = `加载失败：${error.message}。请检查服务后刷新页面。`;
      $("chatComposerFeedback").hidden = false;
    }
  }

  function renderModelPicker() {
    const wrap = $("modelPickerWrap");
    const btn = $("modelPickerBtn");
    const menu = $("modelPickerMenu");
    const sel = $("modelSelect");
    if (!wrap || !btn || !menu || !sel) return;
    const current = sel.value || "";
    const curModel = state.models.find((m) => `${m.provider}/${m.id}` === current) || state.models[0] || null;
    const lbl = btn.querySelector?.(".picker-lbl");
    const caps = btn.querySelector?.(".picker-caps");
    if (lbl) lbl.textContent = curModel ? (curModel.name || curModel.id) : "未配置模型";
    if (caps) {
      const badges = [];
      if (curModel?.supportsImages) badges.push(`<svg width="12" height="12" viewBox="0 0 24 24" title="支持图片"><use href="#ic-eye"/></svg>`);
      if (curModel?.reasoning) badges.push(`<svg width="12" height="12" viewBox="0 0 24 24" title="支持深度思考"><use href="#ic-sparkle"/></svg>`);
      caps.innerHTML = badges.join("");
    }
    if (!state.models.length) {
      menu.innerHTML = `<div class="empty-state" style="padding:14px 8px">未配置可用模型</div>`;
      return;
    }
    const groups = new Map();
    for (const m of state.models) {
      const p = m.provider || "default";
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(m);
    }
    let html = "";
    for (const [provider, items] of groups) {
      if (groups.size > 1) html += `<div class="picker-group-lbl">${esc(provider)}</div>`;
      for (const m of items) {
        const val = `${m.provider}/${m.id}`;
        const active = val === current;
        const tags = [];
        if (m.supportsImages) tags.push(`<span class="picker-tag">视觉</span>`);
        if (m.reasoning) tags.push(`<span class="picker-tag">推理</span>`);
        html += `<button type="button" class="picker-option${active ? " active" : ""}" role="option" aria-selected="${String(active)}" data-model-val="${esc(val)}">
          <span class="picker-opt-main"><span class="picker-opt-name">${esc(m.name || m.id)}</span></span>
          <span class="picker-opt-tags">${tags.join("")}<svg class="picker-check" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-check"/></svg></span>
        </button>`;
      }
    }
    menu.innerHTML = html;
    menu.querySelectorAll?.("[data-model-val]")?.forEach((item) => {
      item.addEventListener("click", () => {
        sel.value = item.dataset.modelVal;
        menu.hidden = true;
        btn.setAttribute?.("aria-expanded", "false");
        syncThinkingSelect();
        renderComposerDraft();
      });
    });
  }

  function renderThinkingPicker() {
    const wrap = $("thinkingPickerWrap");
    const btn = $("thinkingPickerBtn");
    const menu = $("thinkingPickerMenu");
    const sel = $("thinkingSelect");
    if (!wrap || !btn || !menu || !sel) return;
    wrap.hidden = Boolean(sel.hidden);
    if (sel.hidden) { menu.hidden = true; return; }
    const val = sel.value || "off";
    const labels = { off: "思考: 关", low: "思考: 低", medium: "思考: 中", high: "思考: 高" };
    const lbl = btn.querySelector?.(".picker-lbl");
    if (lbl) lbl.textContent = labels[val] || "思考: 关";
    menu.innerHTML = ["off", "low", "medium", "high"].map((lvl) => {
      const active = lvl === val;
      return `<button type="button" class="picker-option${active ? " active" : ""}" role="option" aria-selected="${String(active)}" data-thinking-val="${lvl}">
        <span class="picker-opt-main"><span class="picker-opt-name">${esc(labels[lvl])}</span></span>
        <svg class="picker-check" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-check"/></svg>
      </button>`;
    }).join("");
    menu.querySelectorAll?.("[data-thinking-val]")?.forEach((item) => {
      item.addEventListener("click", () => {
        sel.value = item.dataset.thinkingVal;
        state.thinkingOverride = sel.value;
        menu.hidden = true;
        btn.setAttribute?.("aria-expanded", "false");
        renderThinkingPicker();
      });
    });
  }

  function renderModels() {
    const preferred = state.settings?.preferences?.defaultModel || "";
    const configured = state.models.some((model) => `${model.provider}/${model.id}` === preferred);
    const fallback = state.models.find((model) => model.isDefault) || state.models[0];
    const selected = configured ? preferred : fallback ? `${fallback.provider}/${fallback.id}` : "";
    const selects = [$("modelSelect"), $("setDefaultModel")].filter(Boolean);
    for (const sel of selects) {
      sel.innerHTML = "";
      sel.disabled = state.models.length === 0;
      if (state.models.length === 0) {
        sel.innerHTML = `<option value="">未配置模型</option>`;
        continue;
      }
      for (const m of state.models) {
        const val = `${m.provider}/${m.id}`;
        const opt = document.createElement("option");
        opt.value = val;
        opt.textContent = m.name || m.id;
        opt.selected = val === selected;
        sel.appendChild(opt);
      }
    }
    syncThinkingSelect();
    renderModelPicker();
    renderComposerDraft();
  }

  function syncThinkingSelect() {
    const sel = $("thinkingSelect");
    if (!sel) return;
    const model = selectedChatModel();
    const supportsReasoning = Boolean(model?.reasoning);
    sel.hidden = !supportsReasoning;
    if (!supportsReasoning) {
      sel.value = "off";
      renderThinkingPicker();
      return;
    }
    const desired = state.thinkingOverride || state.conversation?.thinkingLevel || state.settings?.preferences?.thinkingLevel || "off";
    if (["off", "low", "medium", "high"].includes(desired)) sel.value = desired;
    renderThinkingPicker();
  }

  async function refreshCases() {
    const data = await api("/api/v2/cases");
    state.cases = data.cases || [];
    $("projectCount").textContent = String(state.cases.length);
    renderCaseList();
  }

  function dateBucket(iso) {
    if (!iso) return "更早";
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return "更早";
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    if (t >= startOfToday) return "今天";
    if (t >= startOfToday - 6 * 86400000) return "近 7 天";
    return "更早";
  }

  function sidebarDeleteMenu(caseId, label, instanceId, sessionPath = "") {
    const action = sessionPath ? "删除对话" : "删除项目";
    return `<details class="sidebar-row-menu" name="sidebar-row-actions">
      <summary class="icon-btn sm" aria-label="${esc(label)}的更多操作" title="更多操作"><svg width="15" height="15" aria-hidden="true"><use href="#ic-more"/></svg></summary>
      <div class="sidebar-menu-popover"><button type="button" class="sidebar-delete-action" data-case="${esc(caseId)}" data-label="${esc(label)}" data-instance-id="${esc(instanceId)}" data-session-path="${esc(sessionPath)}">${action}</button></div>
    </details>`;
  }

  function projectItemHtml(c) {
    const active = c.caseId === state.activeCaseId ? "active" : "";
    const running = c.caseId === state.activeCaseId && state.streaming;
    const expanded = state.expandedCases.has(c.caseId);
    const groupId = `project-conversations-${encodeURIComponent(c.caseId)}`;
    const totalOut = (c.chartCount || 0) + (c.artifactCount || 0);
    return `<div class="project-folder">
      <div class="sidebar-project-row"><button type="button" class="project-item ${active}" data-case="${esc(c.caseId)}" aria-controls="${groupId}" aria-expanded="${expanded}">
        <svg class="project-chevron" width="12" height="12" aria-hidden="true"><use href="#ic-chevron"/></svg>
        <svg class="project-folder-icon" width="16" height="16" aria-hidden="true"><use href="#ic-project-folder"/></svg>
        <span class="proj-name" title="${esc(c.caseId)}">${esc(c.caseId)}</span>
        ${running ? '<span class="proj-dot is-running" role="img" aria-label="运行中"></span>' : ""}
        ${totalOut > 0 ? `<span class="proj-meta-badge">${totalOut}</span>` : ""}
      </button>${c.readOnly ? "" : sidebarDeleteMenu(c.caseId, c.caseId, c.instanceId)}</div>
      <div class="branch-list" id="${groupId}"${expanded ? "" : " hidden"}>${expanded ? projectConversationsHtml(c) : ""}</div>
    </div>`;
  }

  function rememberCaseSessions(caseId, conversation, viewingHistory = false) {
    const files = conversation?.sessionFiles || [];
    state.caseSessions.set(caseId, files);
    if (viewingHistory) return;
    if (conversation && !conversation.readOnly && !files.some(file => file.active)) state.blankCaseSessions.add(caseId);
    else state.blankCaseSessions.delete(caseId);
  }

  function projectConversationsHtml(c) {
    const current = state.activeCaseId === c.caseId;
    const files = current && state.conversation ? state.conversation.sessionFiles || [] : state.caseSessions.get(c.caseId);
    if (files === null) return '<span class="project-conversation-status" role="status">正在加载对话…</span>';
    const defaultRow = { active: current && Boolean(state.conversation) && !state.viewedSessionPath, readOnly: c.readOnly };
    const showDefault = !files?.length || state.blankCaseSessions.has(c.caseId);
    const sessions = showDefault ? [defaultRow, ...(files || [])] : files;
    return sessions.map((file, i) => {
      const selected = current && file.active;
      const readOnly = c.readOnly || file.readOnly || file.compatible === false;
      const label = file.path ? `对话 ${sessions.length - i}` : c.readOnly ? "打开项目" : "当前对话";
      return `<div class="sidebar-project-row"><button type="button" class="branch-item${selected ? " active" : ""}" data-case="${esc(c.caseId)}"${file.path ? ` data-path="${esc(file.path)}"` : ""}${selected ? ' aria-current="true"' : ""}>
        <svg width="14" height="14" aria-hidden="true"><use href="#ic-project-chat"/></svg>
        <span>${label}</span>${readOnly ? "<small>只读</small>" : ""}
      </button>${file.path && !readOnly ? sidebarDeleteMenu(c.caseId, label, c.instanceId, file.path) : ""}</div>`;
    }).join("");
  }

  async function finishSidebarDeletion(caseId, sessionPath, wasActive) {
    if (!sessionPath) {
      state.cases = state.cases.filter(project => project.caseId !== caseId);
      state.expandedCases.delete(caseId);
      state.caseSessions.delete(caseId);
      state.blankCaseSessions.delete(caseId);
      $("projectCount").textContent = String(state.cases.length);
      if (state.activeCaseId === caseId) {
        closeDataModal();
        await selectCase(null);
      }
      attachmentDraft.forgetCase(caseId);
    } else {
      const remaining = files => files.filter(file => file.path !== sessionPath);
      const cached = state.caseSessions.get(caseId);
      if (cached) state.caseSessions.set(caseId, remaining(cached));
      if (state.activeCaseId === caseId) {
        if (state.viewedSessionPath === sessionPath || (wasActive && !state.viewedSessionPath)) await selectCase(caseId);
        else if (state.conversation?.sessionFiles) state.conversation.sessionFiles = remaining(state.conversation.sessionFiles);
      }
    }
    renderCaseList();
  }

  async function deleteSidebarItem({ case: caseId, label, instanceId, sessionPath }) {
    if (state.sidebarDeletions.has(caseId)) return;
    const title = sessionPath ? "删除对话" : "删除项目";
    const message = sessionPath
      ? `将「${label}」的对话记录移入本地回收目录。项目文件和产物会保留。`
      : `将项目「${label}」及其全部对话、文件和产物移入本地回收目录。`;
    const confirmed = openConfirmDialog({ title, message, confirmLabel: title, tone: "danger" });
    $("confirmModalCancelBtn")?.focus();
    if (!await confirmed) return;

    state.sidebarDeletions.add(caseId);
    try {
      const base = `/api/v2/cases/${encodeURIComponent(caseId)}`;
      const endpoint = sessionPath ? `${base}/session?sessionPath=${encodeURIComponent(sessionPath)}` : base;
      const result = await api(endpoint, { method: "DELETE", headers: { "If-Match": JSON.stringify(instanceId) } });
      await finishSidebarDeletion(caseId, sessionPath, result.wasActive);
      showToast(sessionPath ? "对话已移至回收站" : "项目已移至回收站", "success");
    } finally {
      state.sidebarDeletions.delete(caseId);
    }
  }

  async function toggleProjectFolder(caseId) {
    if (state.expandedCases.delete(caseId)) {
      renderCaseList();
      return;
    }
    state.expandedCases.add(caseId);
    if (caseId === state.activeCaseId || state.caseSessions.has(caseId)) {
      renderCaseList();
      return;
    }

    state.caseSessions.set(caseId, null);
    renderCaseList();
    try {
      const data = await api(`/api/v2/cases/${encodeURIComponent(caseId)}`);
      if (state.caseSessions.get(caseId) === null) rememberCaseSessions(caseId, data.conversation);
    } catch (error) {
      if (state.caseSessions.get(caseId) === null) {
        state.caseSessions.delete(caseId);
        if (state.expandedCases.has(caseId)) showToast(error.message, "error");
      }
    }
    renderCaseList();
  }

  function renderCaseList() {
    const el = $("caseList");
    if (!el) return;
    const focus = document.activeElement;
    const focusedCase = focus && el.contains(focus) ? focus.dataset?.case : null;
    const openMenu = el.querySelector(".sidebar-row-menu[open]");
    const openAction = openMenu?.querySelector(".sidebar-delete-action")?.dataset;
    const menuHasFocus = openMenu?.contains(focus);
    if (!state.cases.length) { el.innerHTML = `<div class="empty-state" style="padding:18px 8px">还没有项目</div>`; return; }
    const q = String(state.caseSearchQuery || "").trim().toLowerCase();
    const list = q
      ? state.cases.filter((c) => c.caseId.toLowerCase().includes(q) || String(c.goal || "").toLowerCase().includes(q))
      : state.cases;
    if (!list.length) {
      el.innerHTML = `<div class="empty-state" style="padding:18px 8px">未找到匹配项目</div>`;
      return;
    }
    const hasDates = !q && list.length >= 2 && list.some((c) => Boolean(c.createdAt));
    if (hasDates) {
      const buckets = new Map([["今天", []], ["近 7 天", []], ["更早", []]]);
      for (const c of list) buckets.get(dateBucket(c.createdAt)).push(c);
      let html = "";
      for (const [label, items] of buckets) {
        if (!items.length) continue;
        html += `<div class="proj-group-label">${esc(label)}</div>` + items.map(projectItemHtml).join("");
      }
      el.innerHTML = html;
    } else {
      el.innerHTML = list.map(projectItemHtml).join("");
    }
    el.querySelectorAll(".project-item, .branch-item").forEach((node) => {
      const folder = node.classList.contains("project-item");
      node.addEventListener("click", () => {
        const action = folder ? toggleProjectFolder(node.dataset.case) : openProjectConversation(node.dataset.case, node.dataset.path);
        action.catch((error) => showToast(error.message, "error"));
      });
      if (focusedCase === node.dataset.case && folder === focus.classList.contains("project-item") && node.dataset.path === focus.dataset.path) node.focus();
    });
    el.querySelectorAll(".sidebar-delete-action").forEach(button => {
      const menu = button.closest("details");
      if (openAction && openAction.case === button.dataset.case && openAction.sessionPath === button.dataset.sessionPath && openAction.instanceId === button.dataset.instanceId) {
        menu.setAttribute("open", "");
        if (menuHasFocus) (focus.tagName === "BUTTON" ? button : menu.querySelector("summary"))?.focus();
      }
      button.addEventListener("click", () => {
        menu.removeAttribute("open");
        deleteSidebarItem(button.dataset).catch(error => showToast(error.message, "error"));
      });
    });
  }

  function welcomeHeroHtml(hasProject) {
    return `
      <div class="conversation-inner">
        <div class="welcome-hero">
          ${WELCOME_EMBLEM}
          <h1>${esc(greetingText(hasProject))}</h1>
        </div>
      </div>`;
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
    closeFilePreview();
    renderComposerDraft();
    syncThinkingSelect();
    renderChartsTab();
    renderExperimentsTab();
    renderCodeTab();
    renderDeliveryTab();
    renderResearchTab();
    renderProposalCard();
    const stream = $("chatStream");
    stream.classList.add("is-empty");
    stream.innerHTML = welcomeHeroHtml(false);
  }

  function resetStreamTurnState() {
    state.streamBubbleEl = null;
    state.streamText = "";
    state.streamThinkingEl = null;
    state.streamThinking = "";
    state.streamThinkingStartedAt = 0;
    state.streamTurnThinkingEls = [];
    state.streamStepGroupEl = null;
    state.streamChartStripEl = null;
    state.streamTurnHasVisibleReply = false;
  }

  function appendChartThumbToStrip(strip, chart, cacheBust = false) {
    const thumb = document.createElement("div");
    thumb.className = "inline-chart-thumb";
    const baseSrc = `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/charts/${encodeURIComponent(chart.filename)}`;
    const src = cacheBust ? `${baseSrc}?t=${Date.now()}` : baseSrc;
    thumb.innerHTML = `<img src="${esc(src)}" alt="${esc(chart.title)}" /><span>${esc(chart.title || "分析图表")}</span>`;
    thumb.addEventListener("click", () => openLightbox(src, chart.title || "分析图表", { caption: chart.caption, downloadUrl: src, filename: chart.filename }));
    strip.appendChild(thumb);
  }

  async function selectCase(caseId, { showChat = true } = {}) {
    state.interactionGeneration++;
    attachmentDraft.setText($("chatInput").value);
    state.activeCaseId = caseId;
    if (caseId) state.expandedCases.add(caseId);
    state.detail = null;
    state.liveCharts.clear();
    state.fileFilterQuery = "";
    state.fileFilterGroup = "all";
    state.chartCategoryFilter = "all";
    state.conversation = null;
    state.thinkingOverride = null;
    state.viewedSessionPath = null;
    state.interaction = null;
    state.streaming = false;
    state.compacting = false;
    state.research = null;
    state.researchSettingsOpen = false;
    state.selectedCompareIds = [];
    renderResearchTab();
    renderProposalCard();
    resetStreamTurnState();
    state.autoScrollPinned = true;
    closeFilePreview();
    renderInteractionCard();
    attachmentDraft.selectCase(caseId);
    renderComposerDraft();
    state.userClosedDrawer = false;
    if (showChat && state.activeView !== "chat") showChatView();
    renderCaseList();
    if (state.sse) { state.sse.close(); state.sse = null; }
    if (!caseId) {
      state.telemetry = null;
      setDrawerOpen(false);
      renderEmptyWelcome();
      return;
    }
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
    if (state.thinkingOverride && data.conversation?.thinkingLevel === state.thinkingOverride) {
      state.thinkingOverride = null;
    }
    rememberCaseSessions(caseId, data.conversation, Boolean(historyQuery));
    state.interaction = data.conversation?.interaction || null;
    state.streaming = Boolean(data.conversation?.isStreaming);
    state.compacting = Boolean(data.conversation?.isCompacting);
    state.telemetry = null;
    try {
      const tel = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/telemetry`);
      if (state.activeCaseId === caseId && state.conversation === data.conversation && tel?.available) state.telemetry = tel;
    } catch {}
    if (state.activeCaseId !== caseId || state.conversation !== data.conversation) return;

    updateCaseHeaderPills();

    updateCanvasBadge();
    if (state.activeView === "chat") {
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
    }

    updateStreamingUI();
    syncThinkingSelect();
    renderChatTranscript();
    renderInteractionCard();
    renderChartsTab();
    renderExperimentsTab();
    renderCodeTab();
    renderDeliveryTab();
    await refreshResearchState();
    if ($("caseDataModal") && !$("caseDataModal").hidden) {
      renderCaseDataModal();
    }
  }

  function finalizeLiveThinking() {
    if (!state.streamThinkingEl) return;
    state.streamThinkingEl.open = false;
    state.streamThinkingEl.classList?.remove?.("is-thinking");
    const elapsed = state.streamThinkingStartedAt ? ((Date.now() - state.streamThinkingStartedAt) / 1000).toFixed(1) : "";
    const lbl = state.streamThinkingEl.querySelector?.(".thinking-lbl") || state.streamThinkingEl.querySelector?.("summary");
    if (lbl) lbl.textContent = elapsed && Number(elapsed) > 0 ? `思考了 ${elapsed}s` : "思考过程";
    state.streamThinkingEl = null;
    state.streamThinking = "";
    state.streamThinkingStartedAt = 0;
    if (state.streamStepGroupEl) updateStepGroupSummary(state.streamStepGroupEl);
  }

  function absorbLiveBubbleIntoProcessGroup() {
    const bubbleGroup = state.streamBubbleEl?._ownerGroup;
    const rawText = String(state.streamText || "").trim();
    state.streamBubbleEl = null;
    state.streamText = "";
    if (!bubbleGroup) return;
    if (state.streamStepGroupEl && rawText) {
      const list = state.streamStepGroupEl.querySelector?.(".step-group-list") || state.streamStepGroupEl;
      list.appendChild(createStepNoteElement(rawText));
    }
    bubbleGroup.remove?.();
  }

  function finalizeLiveProcessGroup() {
    if (state.streamThinkingEl) finalizeLiveThinking();
    const group = state.streamStepGroupEl;
    if (!group) return;
    updateStepGroupSummary(group);
    if (!group.dataset?.userToggled && !hasUnresolvedErrorsInGroup(group)) {
      setStepGroupCollapsed(group, true);
    }
  }

  function createThinkingDetailsElement(content = "", isThinking = false) {
    const block = document.createElement("details");
    block.className = `thinking-block${isThinking ? " is-thinking" : ""}`;
    if (isThinking) block.open = true;
    block.innerHTML = `<summary><svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-sparkle"/></svg><span class="thinking-lbl">${isThinking ? "正在思考…" : "查看思考过程"}</span><svg class="thinking-chev" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg></summary><div class="thinking-content"></div>`;
    if (content) block.querySelector(".thinking-content").textContent = content;
    block.addEventListener?.("toggle", () => {
      if (block.open && block.classList?.contains?.("is-thinking")) {
        const contentEl = block.querySelector(".thinking-content");
        if (contentEl) contentEl.scrollTop = contentEl.scrollHeight || 0;
      }
    });
    return block;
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
      resetStreamTurnState();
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

    listen("thinking_delta", (ev) => {
      const { delta } = JSON.parse(ev.data);
      state.streamThinking += delta;
      const inner = ensureConversationInner();
      if (!state.streamThinkingEl) {
        state.streamThinkingStartedAt = Date.now();
        const block = createThinkingDetailsElement("", true);
        if (state.streamStepGroupEl) {
          absorbLiveBubbleIntoProcessGroup();
          const list = state.streamStepGroupEl.querySelector?.(".step-group-list") || state.streamStepGroupEl;
          list.appendChild(block);
          updateStepGroupSummary(state.streamStepGroupEl);
        } else {
          inner.appendChild(block);
          state.streamTurnThinkingEls.push(block);
        }
        state.streamThinkingEl = block;
      }
      const contentEl = state.streamThinkingEl.querySelector(".thinking-content");
      if (contentEl) {
        const dist = (contentEl.scrollHeight || 0) - (contentEl.scrollTop || 0) - (contentEl.clientHeight || 0);
        const shouldScroll = dist < 48;
        contentEl.textContent = state.streamThinking;
        if (shouldScroll) contentEl.scrollTop = contentEl.scrollHeight || 0;
      }
      scrollChatBottom(false);
    });

    listen("text_delta", (ev) => {
      const { delta } = JSON.parse(ev.data);
      state.streamText += delta;
      if (state.streamThinkingEl) finalizeLiveThinking();
      const inner = ensureConversationInner();
      if (!state.streamBubbleEl) {
        const grp = createAssistantMessageGroup("");
        inner.appendChild(grp);
        state.streamBubbleEl = grp.querySelector(".msg-assistant-body");
        state.streamBubbleEl._ownerGroup = grp;
      }
      if (state.streamBubbleEl._ownerGroup) state.streamBubbleEl._ownerGroup._rawMarkdown = state.streamText;
      state.streamBubbleEl.innerHTML = renderMarkdown(state.streamText);
      scrollChatBottom(false);
    });

    listen("tool_start", (ev) => {
      const info = JSON.parse(ev.data);
      const isUserInteractionTool = USER_INTERACTION_TOOLS.has(info.toolName);
      if (state.streamThinkingEl) finalizeLiveThinking();
      const inner = ensureConversationInner();
      const existingBubbleGroup = state.streamBubbleEl?._ownerGroup || null;
      if (!state.streamStepGroupEl) {
        const group = createStepGroupElement(false);
        const anchorEl = state.streamTurnThinkingEls.find((el) => el.parentNode === inner)
          || (existingBubbleGroup && existingBubbleGroup.parentNode === inner ? existingBubbleGroup : null);
        if (anchorEl && typeof inner.insertBefore === "function") inner.insertBefore(group, anchorEl);
        else inner.appendChild(group);
        state.streamStepGroupEl = group;
        const list = group.querySelector?.(".step-group-list") || group;
        for (const tb of state.streamTurnThinkingEls) {
          if (tb && tb !== group) list.appendChild(tb);
        }
        state.streamTurnThinkingEls = [];
      }
      if (existingBubbleGroup) {
        if (!isUserInteractionTool) {
          absorbLiveBubbleIntoProcessGroup();
        } else {
          if (String(state.streamText || "").trim()) state.streamTurnHasVisibleReply = true;
          state.streamBubbleEl = null;
          state.streamText = "";
        }
      }
      const list = state.streamStepGroupEl.querySelector?.(".step-group-list") || state.streamStepGroupEl;
      const row = createStepRowElement({
        id: `live-step-${info.toolCallId}`,
        toolName: info.toolName,
        args: info.args,
        resultText: "",
        status: "running",
        metaText: "执行中…",
        isError: false,
      });
      row.dataset.toolArgs = JSON.stringify(info.args ?? {});
      list.appendChild(row);
      updateStepGroupSummary(state.streamStepGroupEl);
      scrollChatBottom(false);
    });

    listen("tool_end", (ev) => {
      const info = JSON.parse(ev.data);
      const row = document.getElementById(`live-step-${info.toolCallId}`);
      if (row) {
        const card = row.querySelector(".step-card");
        card.classList.remove("is-running");
        if (info.isError) card.classList.add("is-error");
        const icon = card.querySelector(".step-icon");
        if (icon) icon.innerHTML = stepStatusIconHtml(info.isError ? "error" : "ok");
        const meta = card.querySelector(".step-meta");
        const durationMs = Number(info.details?.duration_ms || 0);
        row.dataset.durationMs = String(durationMs);
        if (meta) {
          const sec = durationMs ? `${(durationMs / 1000).toFixed(1)}s` : "已完成";
          meta.textContent = info.isError ? "遇到问题" : info.toolName === "ask_user" ? "等待回答"
            : info.toolName === "search_vknow" ? vknowStatus(info.details) || sec : sec;
        }
        const oldBody = card.querySelector(":scope > .step-body:not(.vknow-source)");
        if (oldBody) oldBody.remove();
        let parsedArgs = {};
        try { parsedArgs = JSON.parse(row.dataset.toolArgs || "{}"); } catch {}
        const bodyHtml = stepDetailsHtml(info.toolName, parsedArgs, info.textPreview, Boolean(info.isError));
        if (bodyHtml) {
          card.insertAdjacentHTML("beforeend", bodyHtml);
          if (info.isError) card.classList.add("is-expanded");
          const right = card.querySelector(".step-right");
          if (right && !right.querySelector(".step-chevron")) {
            right.insertAdjacentHTML("beforeend", `<svg class="step-chevron" width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg>`);
          }
        }
        if (info.toolName === "search_vknow") appendVKnowSources(card, info.details);

        const group = row.closest?.(".step-group") || state.streamStepGroupEl;
        if (group) {
          if (!info.isError) markPriorErrorsRecovered(group, row);
          updateStepGroupSummary(group);
        }

        if (Array.isArray(info.details?.charts) && info.details.charts.length > 0) {
          let strip = state.streamChartStripEl;
          if (!strip || !strip.parentNode) {
            strip = document.createElement("div");
            strip.className = "inline-chart-strip";
            const anchor = group || row;
            anchor.after ? anchor.after(strip) : row.parentNode?.appendChild?.(strip);
            state.streamChartStripEl = strip;
          }
          for (const c of info.details.charts) appendChartThumbToStrip(strip, c, true);
        }
      }
      scrollChatBottom(false);
    });

    listen("chart_saved", (event) => {
      const chart = JSON.parse(event.data);
      if (state.liveCharts.has(chart.filename) || state.detail?.charts?.some((item) => item.filename === chart.filename)) return;
      const url = `/api/v2/cases/${encodeURIComponent(caseId)}/charts/${encodeURIComponent(chart.filename)}`;
      state.liveCharts.set(chart.filename, { ...chart, url });
      updateCanvasBadge();
      renderChartsTab(chart.filename);
      renderResearchTab();
    });
    listen("case_updated", () => refreshSidePanelsOnly());
    listen("project_deleted", () => {
      if (!state.sidebarDeletions.has(caseId)) finishSidebarDeletion(caseId).catch(error => showToast(error.message, "error"));
    });
    listen("conversation_deleted", event => {
      const { sessionPath, wasActive } = JSON.parse(event.data);
      if (!state.sidebarDeletions.has(caseId)) finishSidebarDeletion(caseId, sessionPath, wasActive).catch(error => showToast(error.message, "error"));
    });
    listen("research_updated", () => refreshResearchState());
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
      finalizeLiveProcessGroup();
      resetStreamTurnState();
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
          scrollChatBottom(false);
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
      updateCanvasBadge();
      $("exportNbBtn").hidden = (state.detail.cells?.length || 0) === 0;
      renderChartsTab();
      renderExperimentsTab();
      renderCodeTab();
      renderDeliveryTab();
      refreshResearchState();
      if ($("caseDataModal") && !$("caseDataModal").hidden) {
        renderCaseDataModal();
      }
    } catch {}
  }

  function updateStreamingUI() {
    const readOnly = isReadOnlyProject();
    const status = readOnly ? "idle" : state.interaction?.status || (state.streaming ? "running" : "idle");
    const labels = { running: "正在思考与分析…", waiting_user: "等待你的回答", pausing: "正在暂停…", paused: "已暂停", cancelling: "正在取消…", cancelled: "已取消", failed: "执行遇到问题" };
    const statusEl = $("streamStatus");
    const statusHidden = !state.activeCaseId || (status === "idle" && !state.streaming);
    const isWaiting = status === "waiting_user";
    const isPaused = status === "paused" || status === "pausing";
    const isError = status === "failed";
    statusEl.hidden = statusHidden;
    statusEl.textContent = status === "running" && state.compacting ? "正在整理对话，完成后自动继续…" : labels[status] || "正在思考与分析…";
    statusEl.title = state.interaction?.error || "";
    statusEl.classList?.toggle("is-waiting", isWaiting);
    statusEl.classList?.toggle("is-paused", isPaused);
    statusEl.classList?.toggle("is-error", isError);
    const abortHidden = readOnly || !state.streaming && !["running", "waiting_user"].includes(status);
    const resumeHidden = readOnly || !["paused", "failed"].includes(status);
    const menuHidden = readOnly || !state.activeCaseId || ["idle", "cancelled"].includes(status) && !state.streaming;
    $("abortBtn").hidden = abortHidden;
    $("abortBtn").disabled = ["pausing", "cancelling", "cancelled"].includes(status);
    $("resumeAgentBtn").hidden = resumeHidden;
    $("agentControlMenu").hidden = menuHidden;
    const statusBar = $("composerStatusBar");
    if (statusBar) {
      statusBar.hidden = statusHidden;
      statusBar.classList?.toggle("is-waiting", isWaiting);
      statusBar.classList?.toggle("is-paused", isPaused);
      statusBar.classList?.toggle("is-error", isError);
    }
    $("sendBtn").hidden = false;
    renderCaseList();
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
    } catch (error) { showToast(error.message, "error"); }
  }

  function syncScrollBottomBtn() {
    const el = $("chatStream");
    const btn = $("scrollBottomBtn");
    if (!el || !btn) return;
    const dist = (el.scrollHeight || 0) - (el.scrollTop || 0) - (el.clientHeight || 0);
    state.autoScrollPinned = dist < 96;
    const askVisible = Boolean($("askDock") && !$("askDock").hidden);
    btn.hidden = askVisible || dist < 220 || el.classList?.contains?.("is-empty");
  }

  function scrollChatBottom(force = true) {
    const el = $("chatStream");
    if (!el) return;
    if (force || state.autoScrollPinned) {
      el.scrollTop = el.scrollHeight;
      if ($("scrollBottomBtn")) $("scrollBottomBtn").hidden = true;
    }
  }

  async function openProjectConversation(caseId, sessionPath) {
    if (state.activeCaseId !== caseId || !state.conversation) await selectCase(caseId);
    if (state.activeCaseId !== caseId) return;
    if (state.activeView !== "chat") showChatView();
    if (!sessionPath) {
      if (state.viewedSessionPath) await selectCase(caseId);
      return;
    }

    const file = state.conversation?.sessionFiles?.find(item => item.path === sessionPath);
    if (!file || file.active) return;
    const readOnly = state.detail?.snapshot?.readOnly || file.readOnly || file.compatible === false;
    let generation;
    if (readOnly) {
      generation = ++state.interactionGeneration;
    } else {
      const switching = api(`/api/v2/cases/${encodeURIComponent(caseId)}/session/switch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionPath: file.path }),
      });
      generation = state.interactionGeneration;
      await switching;
    }
    if (state.activeCaseId !== caseId || state.interactionGeneration !== generation) return;
    state.viewedSessionPath = readOnly ? file.path : null;
    state.interaction = null;
    state.streaming = false;
    state.compacting = false;
    state.research = null;
    state.researchSettingsOpen = false;
    state.selectedCompareIds = [];
    resetStreamTurnState();
    if (state.sse) { state.sse.close(); state.sse = null; }
    await reloadActiveCase();
    if (state.activeCaseId === caseId && state.interactionGeneration === generation && !isReadOnlyProject()) {
      connectSse(caseId);
      await reloadActiveCase();
    }
  }

  function renderChatTranscript() {
    const container = $("chatStream");
    const msgs = state.conversation?.messages || [];
    const hasMessages = msgs.length > 0;

    if (!hasMessages) {
      container.classList.add("is-empty");
      container.innerHTML = welcomeHeroHtml(true);
      syncScrollBottomBtn();
      return;
    }

    container.classList.remove("is-empty");

    const resultsByCallId = new Map();
    for (const m of msgs) {
      if (m.role === "toolResult" && m.toolResult) {
        resultsByCallId.set(m.toolResult.toolCallId, m.toolResult);
      }
    }

    const segments = [];
    for (const m of msgs) {
      if (m.role === "user") {
        segments.push({ type: "user", message: m });
      } else if (m.role === "assistant") {
        const prev = segments[segments.length - 1];
        if (prev && prev.type === "turn") prev.messages.push(m);
        else segments.push({ type: "turn", messages: [m] });
      }
    }

    container.innerHTML = `<div class="conversation-inner"></div>`;
    const inner = container.querySelector(".conversation-inner");
    let retryMessage = null;

    const renderAssistantTurn = (turnMessages, isLastTurn) => {
      const totalToolCalls = turnMessages.reduce((sum, m) => sum + (m.toolCalls?.length || 0), 0);
      if (totalToolCalls === 0) {
        for (const m of turnMessages) {
          if (m.thinking && m.thinking.trim()) inner.appendChild(createThinkingDetailsElement(m.thinking, false));
          if (m.text && m.text.trim()) inner.appendChild(createAssistantMessageGroup(m.text));
          if (m.errorMessage) inner.appendChild(modelFailureNode(m.errorMessage, retryMessage));
        }
        return;
      }

      let lastToolMsgIndex = -1;
      for (let i = 0; i < turnMessages.length; i++) {
        if ((turnMessages[i].toolCalls?.length || 0) > 0) lastToolMsgIndex = i;
      }

      const isFinalTextAt = (idx) => {
        const m = turnMessages[idx];
        if (!m?.text || !m.text.trim()) return false;
        if (idx > lastToolMsgIndex) return true;
        if (
          idx === lastToolMsgIndex &&
          (m.toolCalls || []).some((tc) => USER_INTERACTION_TOOLS.has(tc.name)) &&
          !turnMessages.slice(idx + 1).some((later) => later.text && later.text.trim())
        ) {
          return true;
        }
        return false;
      };

      const hasLaterSuccessfulCall = (idx, toolName) => turnMessages.slice(idx + 1).some((message) =>
        (message.toolCalls || []).some((call) => call.name === toolName && resultsByCallId.has(call.id) && !resultsByCallId.get(call.id)?.isError));

      const group = createStepGroupElement(false);
      const list = group.querySelector?.(".step-group-list") || group;
      const turnCharts = [];
      const finalOutputs = [];
      let hasUnresolvedError = false;

      for (let i = 0; i < turnMessages.length; i++) {
        const m = turnMessages[i];
        if (m.thinking && m.thinking.trim()) {
          list.appendChild(createThinkingDetailsElement(m.thinking, false));
        }
        if (m.text && m.text.trim()) {
          if (isFinalTextAt(i)) finalOutputs.push({ type: "text", text: m.text });
          else list.appendChild(createStepNoteElement(m.text));
        }
        for (const tc of m.toolCalls || []) {
          const tr = resultsByCallId.get(tc.id);
          const isErr = Boolean(tr?.isError);
          const isRecovered = isErr && hasLaterSuccessfulCall(i, tc.name);
          if (isErr && !isRecovered) hasUnresolvedError = true;
          const pendingQuestion = tc.name === "ask_user" && state.interaction?.request?.status === "pending" && state.interaction.request.id === tr?.details?.requestId;
          const durationMs = Number(tr?.details?.duration_ms || 0);
          const sec = tc.name === "ask_user" && !isErr
            ? (pendingQuestion ? "等待回答" : "已询问")
            : durationMs ? `${(durationMs / 1000).toFixed(1)}s` : tr ? "已完成" : "已执行";
          const metaText = isErr
            ? (isRecovered ? "曾失败 · 后续同工具调用成功" : "遇到问题")
            : tc.name === "search_vknow" ? vknowStatus(tr?.details) || sec : sec;
          const row = createStepRowElement({
            toolName: tc.name,
            args: tc.args,
            resultText: tr?.text,
            status: isErr ? "error" : "ok",
            metaText,
            isError: isErr,
            isRecovered,
            durationMs,
          });
          list.appendChild(row);
          if (tc.name === "search_vknow") appendVKnowSources(row.querySelector(".step-card"), tr?.details);
          if (Array.isArray(tr?.details?.charts) && tr.details.charts.length > 0) {
            turnCharts.push(...tr.details.charts);
          }
        }
        if (m.errorMessage) {
          finalOutputs.push({ type: "error", errorMessage: m.errorMessage });
        }
      }

      updateStepGroupSummary(group);
      const isLiveTurn = isLastTurn && state.streaming;
      setStepGroupCollapsed(group, !isLiveTurn && !hasUnresolvedError);
      inner.appendChild(group);

      if (turnCharts.length > 0) {
        const strip = document.createElement("div");
        strip.className = "inline-chart-strip";
        for (const c of turnCharts) appendChartThumbToStrip(strip, c, false);
        inner.appendChild(strip);
      }

      for (const out of finalOutputs) {
        if (out.type === "text") inner.appendChild(createAssistantMessageGroup(out.text));
        else if (out.type === "error") inner.appendChild(modelFailureNode(out.errorMessage, retryMessage));
      }
    };

    for (let segIdx = 0; segIdx < segments.length; segIdx++) {
      const seg = segments[segIdx];
      if (seg.type === "user") {
        const m = seg.message;
        const userNode = userMessageNode(m.text, m.attachments || [], m.entryId);
        retryMessage = userNode.retryMessage;
        inner.appendChild(userNode);
      } else {
        renderAssistantTurn(seg.messages, segIdx === segments.length - 1);
      }
    }

    scrollChatBottom(true);
    syncScrollBottomBtn();
  }



  function canvasCharts() {
    const charts = new Map((state.detail?.charts || []).map((chart) => [chart.filename, chart]));
    for (const [filename, chart] of state.liveCharts) {
      if (!charts.has(filename)) charts.set(filename, chart);
    }
    return Array.from(charts.values());
  }

  function updateCanvasBadge() {
    const total = canvasCharts().length + (state.detail?.artifacts?.length || 0) + (state.research?.state?.runs?.length || 0);
    $("artifactTotalBadge").textContent = String(total);
    $("artifactTotalBadge").hidden = total === 0;
    if (total && autoOpenDrawerEnabled() && !state.drawerOpen && !state.userClosedDrawer) setDrawerOpen(true, false);
  }

  async function refreshResearchState() {
    const caseId = state.activeCaseId;
    if (!caseId) return;
    try {
      const data = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research`);
      if (state.activeCaseId !== caseId || !data || !data.state) return;
      state.research = data;
      const validIds = new Set((data.state.runs || []).map((r) => r.id));
      state.selectedCompareIds = (state.selectedCompareIds || []).filter((id) => validIds.has(id));
      renderResearchTab();
      renderProposalCard();
      updateCanvasBadge();
    } catch {}
  }

  function renderResearchTab() {
    const count = state.research?.state?.runs?.length || 0;
    if ($("tabCountResearch")) $("tabCountResearch").textContent = String(count);
    const container = $("tab-research");
    const rw = window.RiskMindResearchWorkbench;
    if (!container || !rw) return;
    if (!state.activeCaseId) {
      container.innerHTML = `<div class="empty-state">开始对话后可查看项目实验记录。</div>`;
      return;
    }
    const caseId = state.activeCaseId;
    rw.renderResearchPanel(container, state.research, {
      readOnly: isReadOnlyProject(),
      settingsOpen: Boolean(state.researchSettingsOpen),
      selectedCompareIds: state.selectedCompareIds,
      charts: canvasCharts(),
      onOpenChart: (chart, allCharts, idx) => {
        openLightbox(chart.url, chart.title || chart.filename, { gallery: allCharts, index: idx });
      },
      onToggleSettings: (open) => {
        state.researchSettingsOpen = Boolean(open);
        renderResearchTab();
      },
      onQuickStart: (action) => {
        if (executionUnavailable()) return;
        if (action === "audit") {
          sendMessage("请先检查当前数据集的数据质量（包括异常切片、跨期稳定性和字段可用性），并把关键问题记到实验台。");
        } else {
          sendMessage("请先基于当前数据跑一版基线评分卡模型，完成后把主要指标和校验结果记到实验台。");
        }
      },
      onToggleCompare: (runId, checked) => {
        const current = (state.selectedCompareIds || []).filter((id) => id !== runId);
        if (checked) {
          if (current.length >= 2) current.shift();
          current.push(runId);
        }
        state.selectedCompareIds = current;
        renderResearchTab();
      },
      onClearCompare: () => {
        state.selectedCompareIds = [];
        renderResearchTab();
      },
      onAutonomyChange: async (autonomyMode) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/autonomy`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ autonomyMode }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast(autonomyMode === "stage_cruise" ? "已切换为自动推进" : "已切换为每步确认", "success");
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onOotToggle: async (nextLocked) => {
        if (!caseId || isReadOnlyProject()) return;
        if (!nextLocked) {
          const ok = await openConfirmDialog({
            title: "放开时间外样本（OOT）验证",
            message: "时间外样本（OOT）建议只在模型基本定型后验证一次，避免调参过程中反复查看导致过拟合。确认现在放开吗？",
            confirmLabel: "确认放开",
          });
          if (!ok) return;
        }
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/oot-lock`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ootLocked: nextLocked }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast(nextLocked ? "已重新锁定时间外样本（OOT）" : "已放开时间外样本（OOT）", "success");
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onPromoteRun: async (runId) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/runs/${encodeURIComponent(runId)}/promote`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast(`已将 ${runId} 设为当前采用模型`, "success");
          }
        } catch (err) {
          if (String(err.message || "").includes("强制晋升")) {
            const forceOk = await openConfirmDialog({
              title: "未通过验收标准确认",
              message: `${err.message}。仍要设为当前采用模型吗？`,
              confirmLabel: "确认采用",
              tone: "danger",
            });
            if (!forceOk) return;
            try {
              const forced = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/runs/${encodeURIComponent(runId)}/promote`, {
                method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ force: true, reason: "人工确认强制采用" }),
              });
              if (state.activeCaseId === caseId && forced?.state) {
                state.research = { ...state.research, state: forced.state };
                renderResearchTab();
                showToast(`已将 ${runId} 设为当前采用模型`, "success");
              }
            } catch (e2) { showToast(e2.message, "error"); }
          } else {
            showToast(err.message, "error");
          }
        }
      },
      onDiscardRun: async (runId) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/runs/${encodeURIComponent(runId)}/discard`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason: "在实验台人工标记放弃" }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast(`已放弃 ${runId}`, "success");
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onBranchRun: (runId) => {
        if (executionUnavailable()) return;
        sendMessage(`请基于版本 ${runId} 继续优化：先简述它的主要短板，再给出 2-3 个单因素调整方案供我选择。`);
      },
      onDiagnoseRun: (runId) => {
        if (executionUnavailable()) return;
        sendMessage(`请分析版本 ${runId} 的效果瓶颈或指标波动原因，并把诊断结论记到实验台。`);
      },
      onAddGuardrail: async ({ name, expression }) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/guardrails`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, expression }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast(`已添加验收标准「${name}」并重新校验`, "success");
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onToggleGuardrail: async (ruleId, active) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/guardrails/${encodeURIComponent(ruleId)}`, {
            method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ active }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onRemoveGuardrail: async (ruleId) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/guardrails/${encodeURIComponent(ruleId)}`, {
            method: "DELETE",
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
          }
        } catch (err) { showToast(err.message, "error"); }
      },
      onExportReport: async () => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/report`, { method: "POST" });
          await reloadActiveCase();
          if (res?.reportPath) {
            const url = projectFileUrl({ relPath: res.reportPath });
            openFilePreview(url, res.reportPath.split("/").pop() || "review-report.md", 0);
          }
          showToast("已生成模型评审报告", "success");
        } catch (err) { showToast(err.message, "error"); }
      },
      onDistillExperience: async () => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/distill-experience`, { method: "POST" });
          await reloadActiveCase();
          showToast("已生成经验卡，可在「成果」中查看", "success");
        } catch (err) { showToast(err.message, "error"); }
      },
      onOpenFile: (relPath) => {
        const url = projectFileUrl({ relPath });
        openFilePreview(url, relPath.split("/").pop() || relPath, 0);
      },
      onResolveBelief: async (beliefId) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/beliefs/${encodeURIComponent(beliefId)}/resolve`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ status: "resolved" }),
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderResearchTab();
            showToast("已将该异常标为已解决", "success");
          }
        } catch (err) { showToast(err.message, "error"); }
      },
    });
  }

  function renderProposalCard() {
    const dock = $("proposalDock");
    const rw = window.RiskMindResearchWorkbench;
    if (!dock || !rw) return;
    const caseId = state.activeCaseId;
    rw.renderProposalDock(dock, state.research, {
      readOnly: isReadOnlyProject(),
      onSubmitProposal: async (batchId, selectedIds, userNote) => {
        if (!caseId || executionUnavailable()) return;
        const model = selectedChatModel();
        const thinkingSel = $("thinkingSelect");
        const payload = {
          selectedIds,
          userNote,
          ...(model?.provider && model?.id ? { provider: model.provider, modelId: model.id } : {}),
          ...(thinkingSel && !thinkingSel.hidden ? { thinkingLevel: thinkingSel.value } : {}),
        };
        const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/proposals/${encodeURIComponent(batchId)}/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (state.activeCaseId === caseId && res?.state) {
          state.research = { ...state.research, state: res.state };
          renderProposalCard();
          renderResearchTab();
          if (res.chat?.accepted) {
            state.streaming = true;
            updateStreamingUI();
          }
          await reloadActiveCase();
        }
      },
      onDismissProposal: async (batchId) => {
        if (!caseId || isReadOnlyProject()) return;
        try {
          const res = await api(`/api/v2/cases/${encodeURIComponent(caseId)}/research/proposals/${encodeURIComponent(batchId)}/dismiss`, {
            method: "POST",
          });
          if (state.activeCaseId === caseId && res?.state) {
            state.research = { ...state.research, state: res.state };
            renderProposalCard();
          }
        } catch (err) { showToast(err.message, "error"); }
      },
    });
  }

  function inferChartCategory(c) {
    if (c?.category) return c.category;
    const text = `${c?.filename || ""} ${c?.title || ""}`.toLowerCase();
    if (/scorecard|roc|ks|psi|stability|profile|feature-diagnostics/.test(text)) return "review";
    if (/ceiling|forest|ablation|bootstrap|diagnostic/.test(text)) return "diagnostic";
    return "eda";
  }

  function renderChartsTab(newFilename) {
    const charts = canvasCharts();
    $("tabCountCharts").textContent = String(charts.length);
    const el = $("tab-charts");
    if (charts.length === 0) {
      el.innerHTML = `<div class="empty-state">分析生成的图表会显示在这里，点击可放大查看。</div>`;
      return;
    }
    const items = charts.map((chart, index) => ({
      chart,
      index,
      figNo: index + 1,
      category: inferChartCategory(chart),
    }));
    const catLabels = [
      { id: "all", label: "全部" },
      { id: "review", label: "模型评审" },
      { id: "diagnostic", label: "实验诊断" },
      { id: "eda", label: "探索分析" },
    ];
    const presentCats = new Set(items.map((it) => it.category));
    const activeCat = presentCats.has(state.chartCategoryFilter) ? state.chartCategoryFilter : "all";
    const filtered = activeCat === "all" ? items : items.filter((it) => it.category === activeCat);
    const ordered = state.chartSortOrder === "desc" ? filtered.slice().reverse() : filtered;

    const filterPills = presentCats.size > 1
      ? `<div class="chart-filter-pills" role="group" aria-label="图表分类筛选">${catLabels
          .filter((c) => c.id === "all" || presentCats.has(c.id))
          .map((c) => `<button type="button" class="files-filter-pill${activeCat === c.id ? " is-active" : ""}" data-chart-cat="${c.id}">${c.label}</button>`)
          .join("")}</div>`
      : "";

    const toolbar = (charts.length > 1 || presentCats.size > 1)
      ? `<div class="canvas-toolbar-wrap">
          <div class="canvas-toolbar">
            <span class="canvas-toolbar-count">共 ${charts.length} 幅图表</span>
            ${charts.length > 1 ? `<div class="seg-mini" role="group" aria-label="图表排序">
              <button type="button" data-chart-sort="asc" class="${state.chartSortOrder === "asc" ? "is-active" : ""}">按顺序</button>
              <button type="button" data-chart-sort="desc" class="${state.chartSortOrder === "desc" ? "is-active" : ""}">最新优先</button>
            </div>` : ""}
          </div>
          ${filterPills}
        </div>`
      : "";
    el.innerHTML = toolbar + `<div class="chart-stack">${ordered
      .map(({ chart: c, index, figNo }) => {
        const title = c.title || c.filename || `图表 ${figNo}`;
        const caption = c.caption
          ? `<div class="fig-card-caption">${esc(c.caption)}</div>`
          : (c.size ? `<div class="fig-card-caption is-meta">${esc(c.filename || "")} · ${formatBytes(c.size)}</div>` : "");
        return `
      <figure class="chart-item fig-card${c.filename === newFilename ? " is-new" : ""}">
        <div class="fig-card-head">
          <div class="fig-card-title-wrap">
            <span class="fig-badge">Fig. ${figNo}</span>
            <figcaption class="fig-title">${esc(title)}</figcaption>
          </div>
          <div class="fig-card-actions">
            <button type="button" class="icon-btn sm fig-zoom-btn" data-fig-index="${index}" title="放大查看" aria-label="放大查看 ${esc(title)}"><svg width="13" height="13" viewBox="0 0 24 24"><use href="#ic-expand"/></svg></button>
            <a class="icon-btn sm" href="${esc(c.url)}" download="${esc(c.filename || `figure-${figNo}.png`)}" title="下载原图" aria-label="下载 ${esc(title)}"><svg width="13" height="13" viewBox="0 0 24 24"><use href="#ic-download"/></svg></a>
          </div>
        </div>
        <div class="fig-card-media">
          <img src="${esc(c.url)}" alt="${esc(title)}" data-title="${esc(title)}" data-fig-index="${index}" loading="lazy" />
        </div>
        ${caption}
      </figure>`;
      })
      .join("")}</div>`;
    el.querySelectorAll("[data-chart-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.dataset.chartSort;
        if (next && next !== state.chartSortOrder) {
          state.chartSortOrder = next;
          renderChartsTab();
        }
      });
    });
    el.querySelectorAll("[data-chart-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.chartCategoryFilter = btn.dataset.chartCat || "all";
        renderChartsTab();
      });
    });
    const openAt = (idx) => {
      const target = charts[idx];
      if (!target) return;
      openLightbox(target.url, target.title || target.filename, { gallery: charts, index: idx });
    };
    el.querySelectorAll(".fig-card-media img").forEach((img) => {
      img.addEventListener("click", () => openAt(Number(img.dataset.figIndex || 0)));
    });
    el.querySelectorAll(".fig-zoom-btn").forEach((btn) => {
      btn.addEventListener("click", () => openAt(Number(btn.dataset.figIndex || 0)));
    });
  }

  function projectFileUrl(file) {
    return file.url || `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/files?path=${encodeURIComponent(file.relPath || file.path)}`;
  }

  function isPreviewableFile(name) {
    return /\.(md|csv|tsv|json|py|txt|yaml|yml|log|png|jpe?g|webp|gif)$/i.test(String(name || ""));
  }

  function fileTypeBadgeHtml(name) {
    const ext = String(name || "").split(".").pop().toLowerCase();
    let cls = "ft-generic";
    let ico = "ic-ref";
    if (["py", "ipynb", "js", "ts", "sql", "sh"].includes(ext)) { cls = "ft-code"; ico = "ic-file-code"; }
    else if (["csv", "tsv", "xlsx", "xlsm", "xls", "parquet"].includes(ext)) { cls = "ft-table"; ico = "ic-file-table"; }
    else if (["md", "txt", "pdf", "docx", "log"].includes(ext)) { cls = "ft-doc"; ico = "ic-file-doc"; }
    else if (["json", "yaml", "yml"].includes(ext)) { cls = "ft-json"; ico = "ic-file-json"; }
    else if (["zip", "pkl", "joblib", "model"].includes(ext)) { cls = "ft-box"; ico = "ic-file-box"; }
    return `<span class="file-type-ico ${cls}" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24"><use href="#${ico}"/></svg></span>`;
  }

  const KNOWN_ARTIFACT_LABELS = {
    "project-memory.md": "项目记忆",
    "cleaning_log.txt": "清洗日志",
    "project.json": "项目状态",
    "model.json": "模型参数",
    "manifest.json": "版本清单",
    "freeze.json": "模型冻结记录",
    "experiment.json": "实验记录",
    "preprocess.json": "预处理规则",
    "scorecard_details.json": "评分卡明细",
    "xgboost_details.json": "XGBoost 明细",
    "oot-report.json": "OOT 报告数据",
    "development-verification.json": "开发验证结果",
    "development-predictions.csv": "开发逐笔预测",
    "predictions.csv": "评估逐笔预测",
    "receipt.json": "评估结果",
    "scorecard-comparison.md": "模型对照报告",
    "scorecard-comparison.json": "模型对照数据",
    "review-report.md": "模型评审报告",
    "inference_scorecard.py": "独立推理脚本",
  };

  function shortenArtifactPath(rawPath) {
    const clean = String(rawPath || "").replace(/\\/g, "/");
    return clean
      .split("/")
      .map((seg) => (/^[0-9a-f]{16,}$/i.test(seg) ? `${seg.slice(0, 6)}…` : seg))
      .join("/");
  }

  function knownArtifactLabel(file, sourceTag) {
    if (sourceTag === "dataset") return "输入宽表";
    if (sourceTag === "dictionary") return "数据字典";
    if (sourceTag === "raw") return "上传文件";
    const name = String(file?.name || "").toLowerCase();
    if (KNOWN_ARTIFACT_LABELS[name]) return KNOWN_ARTIFACT_LABELS[name];
    if (/^report[_-].*\.md$/i.test(name)) return "交付报告";
    if (/^feature_screening[_-].*\.md$/i.test(name)) return "特征筛选报告";
    if (/^scorecard_scale[_-].*\.csv$/i.test(name)) return "评分卡刻度表";
    if (/^strategy_cutoff[_-].*\.csv$/i.test(name)) return "策略截断测算表";
    if (name.endsWith(".py")) return "分析脚本";
    if (name.endsWith(".ipynb")) return "Notebook";
    if (name.endsWith(".zip")) return "交付包";
    return "";
  }

  function classifyProjectFile(file, sourceTag) {
    const p = String(file?.relPath || file?.path || "").replace(/\\/g, "/");
    const name = String(file?.name || "").toLowerCase();
    if (["dataset", "dictionary", "raw"].includes(sourceTag) || p.startsWith("inputs/")) return "inputs";
    if (
      /(?:^|\/)models\/[0-9a-f]{16,}(?:\/|$)/i.test(p) ||
      /(?:^|\/)evaluations\/[0-9a-f]{16,}(?:\/|$)/i.test(p) ||
      ["project.json", "manifest.json", "freeze.json", "preprocess.json", "experiment.json", "receipt.json", "development-verification.json"].includes(name)
    ) {
      return "internal";
    }
    if (/\.(md|py|ipynb|sql|pdf|docx|pptx|zip|txt|log|html)$/i.test(name)) return "outputs";
    return "tables";
  }

  function fileRowHtml(file, { sourceTag = "", compactPath = false } = {}) {
    const url = projectFileUrl(file);
    const previewable = isPreviewableFile(file.name);
    const rawPath = file.relPath || file.path || "";
    const displayPath = compactPath ? shortenArtifactPath(rawPath) : rawPath;
    const roleLabel = compactPath ? knownArtifactLabel(file, sourceTag) : "";
    const roleHtml = roleLabel ? `<span class="file-role-tag">${esc(roleLabel)}</span>` : "";
    const previewBtn = previewable
      ? `<button type="button" class="ghost-btn sm preview-file-btn" data-url="${esc(url)}" data-name="${esc(file.name)}" data-size="${Number(file.size || 0)}">预览</button>`
      : "";
    const metaAttrs = previewable
      ? ` data-preview-url="${esc(url)}" data-preview-name="${esc(file.name)}" data-preview-size="${Number(file.size || 0)}" title="点击预览 ${esc(file.name)}"`
      : "";
    return `<div class="file-item-row${previewable ? " is-previewable" : ""}">
      ${fileTypeBadgeHtml(file.name)}
      <div class="file-item-meta"${metaAttrs}><div class="file-item-name-row"><span class="file-item-name">${esc(file.name)}</span>${roleHtml}</div>
      <div class="file-item-sub" title="${esc(rawPath)}">${esc(displayPath)} · ${formatBytes(file.size)}</div></div>
      <div class="file-item-actions">${previewBtn}<a class="ghost-btn sm" href="${esc(url)}" download="${esc(file.name)}">下载</a></div></div>`;
  }

  function fileListHtml(files, emptyText) {
    if (!files.length) return `<div class="empty-state">${esc(emptyText)}</div>`;
    return `<div class="file-item-list">${files.map((file) => fileRowHtml(file)).join("")}</div>`;
  }

  function parseDelimitedLine(line, sep) {
    if (sep === "\t") return line.split("\t");
    const cells = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = !inQuotes;
      } else if (ch === sep && !inQuotes) {
        cells.push(cur); cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  }

  function closeFilePreview() {
    state.activePreview = null;
    const pane = $("drawerPreviewPane");
    if (pane) pane.hidden = true;
    const pBody = $("drawerPreviewBody");
    if (pBody) pBody.innerHTML = "";
    const modal = $("filePreviewModal");
    if (modal) modal.hidden = true;
    const body = $("filePreviewBody");
    if (body) body.innerHTML = "";
  }

  function previewLangForName(name) {
    const ext = String(name || "").split(".").pop().toLowerCase();
    if (["py", "sql", "json", "sh", "bash", "js", "ts"].includes(ext)) return ext;
    return "";
  }

  async function buildPreviewPayload(url, name, size, options = {}) {
    if (size > 2 * 1024 * 1024) {
      return { html: `<div class="empty-state">文件超过 2 MB，请点击右上角「下载」查看完整内容。</div>`, rawText: "", canCopy: false };
    }
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    if (/\.md$/i.test(name)) {
      return { html: `<div class="msg-assistant-body">${renderMarkdown(text, options)}</div>`, rawText: text, canCopy: true };
    }
    if (/\.(csv|tsv)$/i.test(name)) {
      const sep = /\.tsv$/i.test(name) ? "\t" : ",";
      const allLines = text.split(/\r?\n/).filter((l) => l.length > 0);
      const lines = allLines.slice(0, 101);
      if (!lines.length) {
        return { html: `<div class="empty-state">表格为空。</div>`, rawText: text, canCopy: false };
      }
      const headerCols = parseDelimitedLine(lines[0], sep);
      const headers = headerCols.map((c) => `<th>${esc(c)}</th>`).join("");
      const rows = lines.slice(1).map((line) => `<tr>${parseDelimitedLine(line, sep).map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
      const totalRows = Math.max(0, allLines.length - 1);
      const meta = `<div class="preview-table-meta">共 ${headerCols.length} 列 · 预览 ${lines.length - 1} / ${totalRows} 行</div>`;
      const notice = allLines.length > 101 ? `<p class="modal-sub" style="margin-top:8px">仅预览前 100 行数据，完整数据请下载查看。</p>` : "";
      return { html: `${meta}<div class="table-wrap"><table><thead><tr>${headers}</tr></thead><tbody>${rows}</tbody></table></div>${notice}`, rawText: text, canCopy: true };
    }
    if (/\.json$/i.test(name)) {
      let formatted = text;
      try { formatted = JSON.stringify(JSON.parse(text), null, 2); } catch {}
      return { html: `<pre class="step-code">${highlightCode(formatted, "json")}</pre>`, rawText: formatted, canCopy: true };
    }
    const lang = previewLangForName(name);
    return { html: `<pre class="step-code">${lang ? highlightCode(text, lang) : esc(text)}</pre>`, rawText: text, canCopy: true };
  }

  function expandActivePreview() {
    const p = state.activePreview;
    const modal = $("filePreviewModal");
    if (!p || !modal) return;
    $("filePreviewTitle").textContent = p.name || "文件预览";
    $("filePreviewMeta").textContent = p.size ? formatBytes(p.size) : "";
    const dl = $("filePreviewDownload");
    if (dl) { dl.href = p.url; dl.download = p.name || "file"; }
    $("filePreviewBody").innerHTML = p.html || "";
    modal.hidden = false;
  }

  async function openFilePreview(url, name, size, opts = {}) {
    const preview = { url, name, size };
    state.activePreview = preview;
    if (/\.(png|jpe?g|webp|gif)$/i.test(name || "")) {
      openLightbox(url, name);
      return;
    }
    const drawerPane = $("drawerPreviewPane");
    const useDrawer = Boolean(drawerPane && !opts.modal);
    if (useDrawer) {
      if ($("caseDataModal") && !$("caseDataModal").hidden) $("caseDataModal").hidden = true;
      setDrawerOpen(true, false);
      $("drawerPreviewTitle").textContent = name || "文件预览";
      $("drawerPreviewMeta").textContent = size ? formatBytes(size) : "";
      const dl = $("drawerPreviewDownload");
      if (dl) { dl.href = url; dl.download = name || "file"; }
      const copyBtn = $("copyDrawerPreviewBtn");
      if (copyBtn) copyBtn.hidden = true;
      drawerPane.hidden = false;
      const body = $("drawerPreviewBody");
      body.innerHTML = `<div class="empty-state">正在加载预览…</div>`;
      try {
        const payload = await buildPreviewPayload(url, name, size, opts);
        if (state.activePreview !== preview) return;
        Object.assign(preview, payload);
        if (!drawerPane.hidden) {
          body.innerHTML = payload.html;
          if (copyBtn) copyBtn.hidden = !payload.canCopy;
        }
      } catch (error) {
        if (state.activePreview !== preview) return;
        Object.assign(preview, { html: `<div class="error-banner">预览加载失败：${esc(error.message)}</div>`, rawText: "", canCopy: false });
        if (!drawerPane.hidden) body.innerHTML = state.activePreview.html;
      }
      return;
    }
    const modal = $("filePreviewModal");
    if (!modal) return;
    $("filePreviewTitle").textContent = name || "文件预览";
    $("filePreviewMeta").textContent = size ? formatBytes(size) : "";
    const dl = $("filePreviewDownload");
    if (dl) { dl.href = url; dl.download = name || "file"; }
    const body = $("filePreviewBody");
    modal.hidden = false;
    body.innerHTML = `<div class="empty-state">正在加载预览…</div>`;
    try {
      const payload = await buildPreviewPayload(url, name, size, opts);
      if (state.activePreview !== preview) return;
      Object.assign(preview, payload);
      body.innerHTML = payload.html;
    } catch (error) {
      if (state.activePreview !== preview) return;
      body.innerHTML = `<div class="error-banner">预览加载失败：${esc(error.message)}</div>`;
    }
  }

  function renderFileGroupsContent(entries) {
    const q = state.fileFilterQuery.trim().toLowerCase();
    const activeGroup = state.fileFilterGroup || "all";
    const filtered = entries.filter(({ file, group, role }) => {
      if (activeGroup !== "all" && group !== activeGroup) return false;
      if (!q) return true;
      const hay = `${file.name || ""} ${file.relPath || file.path || ""} ${role || ""}`.toLowerCase();
      return hay.includes(q);
    });
    if (!filtered.length) {
      return `<div class="empty-state">没有匹配筛选条件的文件。</div>`;
    }
    const defs = [
      { id: "outputs", title: "核心产出与代码", defaultOpen: true },
      { id: "inputs", title: "输入数据", defaultOpen: true },
      { id: "tables", title: "数据表与中间产物", defaultOpen: true },
      { id: "internal", title: "模型内部工件", defaultOpen: false, muted: true },
    ];
    return defs
      .map((def) => {
        const items = filtered.filter((item) => item.group === def.id);
        if (!items.length) return "";
        const isOpen = def.defaultOpen || Boolean(q) || activeGroup === def.id;
        return `<details class="file-group${def.muted ? " is-muted" : ""}" data-file-group="${def.id}"${isOpen ? " open" : ""}>
          <summary class="file-group-head">
            <span class="file-group-title">${def.title}</span>
            <span class="file-group-right">
              <span class="file-group-count">${items.length}</span>
              <svg class="file-group-chev" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg>
            </span>
          </summary>
          <div class="file-item-list">${items.map(({ file, sourceTag }) => fileRowHtml(file, { sourceTag, compactPath: true })).join("")}</div>
        </details>`;
      })
      .join("");
  }

  function renderExperimentsTab() {
    const data = state.detail?.dataFiles || {};
    const tagged = [];
    const seen = new Set();
    const pushEntry = (file, sourceTag) => {
      if (!file) return;
      const key = file.relPath || file.path;
      if (seen.has(key)) return;
      seen.add(key);
      tagged.push({
        file,
        sourceTag,
        group: classifyProjectFile(file, sourceTag),
        role: knownArtifactLabel(file, sourceTag),
      });
    };
    pushEntry(data.dataset, "dataset");
    pushEntry(data.dictionary, "dictionary");
    for (const rf of data.rawFiles || []) pushEntry(rf, "raw");
    for (const af of state.detail?.artifacts || []) pushEntry(af, "artifact");

    $("tabCountExps").textContent = String(tagged.length);
    const pane = $("tab-experiments");
    if (!tagged.length) {
      pane.innerHTML = `<div class="empty-state">上传的文件和项目代码会显示在这里。</div>`;
      return;
    }

    const groupTabs = [
      { id: "all", label: "全部" },
      { id: "outputs", label: "产出" },
      { id: "inputs", label: "输入" },
      { id: "tables", label: "数据表" },
      { id: "internal", label: "底层文件" },
    ].filter((g) => g.id === "all" || tagged.some((item) => item.group === g.id));

    const toolbar = tagged.length > 3
      ? `<div class="files-toolbar">
          <div class="files-search-wrap">
            <svg class="files-search-ico" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-search"/></svg>
            <input id="filesSearchInput" class="files-search-input" type="search" value="${esc(state.fileFilterQuery)}" placeholder="筛选文件名或路径…" aria-label="筛选项目文件" autocomplete="off" />
          </div>
          ${groupTabs.length > 2 ? `<div class="files-filter-pills" role="group" aria-label="按文件角色筛选">${groupTabs
            .map((g) => `<button type="button" class="files-filter-pill${state.fileFilterGroup === g.id ? " is-active" : ""}" data-file-filter="${g.id}">${g.label}</button>`)
            .join("")}</div>` : ""}
        </div>`
      : "";

    pane.innerHTML = `${toolbar}<div id="filesGroupsWrap" class="files-groups-wrap">${renderFileGroupsContent(tagged)}</div>`;

    const groupsWrap = pane.querySelector("#filesGroupsWrap");
    pane.querySelector("#filesSearchInput")?.addEventListener("input", (e) => {
      state.fileFilterQuery = e.target.value || "";
      if (groupsWrap) groupsWrap.innerHTML = renderFileGroupsContent(tagged);
    });
    pane.querySelectorAll("[data-file-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.fileFilterGroup = btn.dataset.fileFilter || "all";
        pane.querySelectorAll("[data-file-filter]").forEach((b) => b.classList.toggle("is-active", b === btn));
        if (groupsWrap) groupsWrap.innerHTML = renderFileGroupsContent(tagged);
      });
    });
  }

  function telemetryBarHtml(tel) {
    if (!tel?.available || !tel.summary) return "";
    const s = tel.summary;
    const avg = s.avgRunMs != null ? `${(s.avgRunMs / 1000).toFixed(1)}s` : "-";
    return `<div class="telemetry-bar">
      <div class="tel-cell"><span>运行 <strong>${s.totalRuns}</strong> 次</span></div>
      <div class="tel-cell"><span>工具调用 <strong>${s.totalToolCalls}</strong> 次</span></div>
      <div class="tel-cell"><span>报错 <strong>${s.errorToolCalls}</strong> 次</span></div>
      <div class="tel-cell"><span>平均耗时 <strong>${avg}</strong></span></div>
    </div>`;
  }

  function renderCodeTab() {
    const cells = state.detail?.cells || [];
    $("tabCountCells").textContent = String(cells.length);
    const el = $("tab-code");
    const bar = telemetryBarHtml(state.telemetry);
    if (cells.length === 0) {
      el.innerHTML = bar + `<div class="empty-state">运行过的分析代码会记录在这里，可一键导出为 Jupyter Notebook。</div>`;
      return;
    }
    el.innerHTML =
      bar +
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
          <span class="code-step-right">
            <span style="font-weight:500;color:${c.ok ? "var(--teal-ink)" : "var(--red)"}">${c.ok ? `${(c.duration_ms / 1000).toFixed(1)}s` : "报错"}</span>
            <button type="button" class="code-copy-btn" aria-label="复制代码"><svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-copy"/></svg><span>复制</span></button>
          </span>
        </div>
        <pre><code>${highlightCode(c.code || "", "python")}</code></pre>
      </div>`,
        )
        .join("");
    $("innerExportNbBtn")?.addEventListener("click", exportNotebook);
    el.querySelectorAll?.(".code-copy-btn")?.forEach((btn) => {
      btn.addEventListener("click", () => {
        const codeText = btn.closest(".code-step")?.querySelector("pre")?.textContent || "";
        copyTextToClipboard(codeText, btn);
      });
    });
  }

  function extractExperienceKpis(text) {
    const src = String(text || "");
    const nonOot = src.replace(/\bOOT[\s_-]*(?:AUC|KS)\b\s*[:：=]\s*[01]?\.\d{2,4}/gi, "");
    const metrics = [];
    const seen = new Set();
    const rules = [
      { label: "OOT AUC", text: src, rx: /\bOOT[\s_-]*AUC\b\s*[:：=]\s*([01]?\.\d{2,4})/i },
      { label: "OOT KS", text: src, rx: /\bOOT[\s_-]*KS\b\s*[:：=]\s*([01]?\.\d{2,4})/i },
      { label: "AUC", text: nonOot, rx: /\bAUC\b\s*[:：=]\s*([01]?\.\d{2,4})/i },
      { label: "KS", text: nonOot, rx: /\bKS\b\s*[:：=]\s*([01]?\.\d{2,4})/i },
      { label: "PSI", text: src, rx: /\bPSI\b\s*[:：=]\s*([01]?\.\d{2,4})/i },
      { label: "入模特征", text: src, rx: /(?:入模特征|特征数)\s*[:：=]\s*(\d+)/ },
    ];
    for (const r of rules) {
      if (metrics.length >= 4) break;
      const m = r.text.match(r.rx);
      if (m && !seen.has(r.label)) {
        seen.add(r.label);
        metrics.push({ label: r.label, value: m[1] });
      }
    }
    return metrics;
  }

  function renderDeliveryTab() {
    const files = state.detail?.artifacts || [];
    const cards = state.detail?.experienceCards || [];
    const pane = $("tab-delivery");
    const caseId = state.activeCaseId;
    const statusLabels = { pending: "待审核", publishing: "发布确认中", published: "已发布到 vKnow", unknown: "待核对状态" };
    const primaryFiles = files.filter((file) => classifyProjectFile(file, "artifact") !== "internal");
    const internalFiles = files.filter((file) => classifyProjectFile(file, "artifact") === "internal");
    const deliveryFilesHtml = !files.length
      ? `<div class="empty-state">生成的代码、报告和模型文件会显示在这里，可直接下载。</div>`
      : `${primaryFiles.length ? `<div class="delivery-section-label">主要产出文件</div><div class="file-item-list">${primaryFiles.map((file) => fileRowHtml(file, { sourceTag: "artifact", compactPath: true })).join("")}</div>` : ""}`
        + `${internalFiles.length ? `<details class="file-group is-muted" style="margin-top:${primaryFiles.length ? "10px" : "0"}">
            <summary class="file-group-head"><span class="file-group-title">模型校验与底层文件</span><span class="file-group-right"><span class="file-group-count">${internalFiles.length}</span><svg class="file-group-chev" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><use href="#ic-chevron"/></svg></span></summary>
            <div class="file-item-list">${internalFiles.map((file) => fileRowHtml(file, { sourceTag: "artifact", compactPath: true })).join("")}</div>
          </details>` : ""}`;

    pane.innerHTML = cards.map((card, index) => {
      const kpis = extractExperienceKpis(card.text);
      const kpiHtml = kpis.length
        ? `<div class="exp-kpi-strip">${kpis.map((k) => `<div class="exp-kpi"><span class="exp-kpi-lbl">${esc(k.label)}</span><strong class="exp-kpi-val">${esc(k.value)}</strong></div>`).join("")}</div>`
        : "";
      return `
      <details class="experience-card">
        <summary><span>${esc(card.name || "经验卡")}</span><span>${esc(statusLabels[card.status])}</span></summary>
        <div class="experience-card-body">
          ${kpiHtml}
          <pre>${esc(card.text)}</pre>
          ${card.datasetId ? `<small>vKnow 历史案例库 · ${esc(card.datasetId)}</small>` : ""}
          ${card.collectionId ? `<small>集合编号 ${esc(card.collectionId)}</small>` : ""}
          ${card.status === "unknown" ? `<small>请在 vKnow 核对集合 ${esc(card.name)}。</small>` : ""}
          ${(card.canPublish || card.status === "pending") && !isReadOnlyProject() ? `<div class="experience-card-actions">
            ${card.canPublish ? `<button class="ghost-btn sm" type="button" data-experience-index="${index}">确认并发布</button>` : ""}
            ${card.status === "pending" ? `<button class="ghost-btn sm" type="button" data-experience-edit="${index}">编辑正文</button>` : ""}
          </div>` : ""}
          ${card.status === "pending" && !card.canPublish ? "<small>尚未配置写入凭据或发布目标。</small>" : ""}
          <div role="status" class="experience-card-feedback"></div>
        </div>
      </details>`;
    }).join("") + deliveryFilesHtml;
    pane.querySelectorAll("[data-experience-index]").forEach(button => {
      button.addEventListener("click", async () => {
        if (button.disabled || caseId !== state.activeCaseId || isReadOnlyProject()) return;
        const card = cards[Number(button.dataset.experienceIndex)];
        const ok = await openConfirmDialog({
          title: "发布经验卡",
          message: "确认将这份经验卡发布到历史案例库（vKnow）？",
          confirmLabel: "确认并发布",
        });
        if (!ok) return;
        button.disabled = true;
        const feedback = button.closest(".experience-card-body").querySelector(".experience-card-feedback");
        feedback.textContent = "正在发布…";
        try {
          await api(`/api/v2/cases/${encodeURIComponent(caseId)}/experience-cards/${encodeURIComponent(card.id)}/publish`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ approved: true, contentSha256: card.contentSha256, datasetId: card.datasetId }),
          });
          showToast("经验卡已提交发布", "success");
          if (caseId === state.activeCaseId) await reloadActiveCase();
        } catch (error) {
          feedback.textContent = error.message;
          button.disabled = false;
        }
      });
    });
    pane.querySelectorAll("[data-experience-edit]").forEach(button => {
      button.addEventListener("click", () => {
        if (caseId !== state.activeCaseId || isReadOnlyProject()) return;
        const body = button.closest(".experience-card-body");
        const pre = body.querySelector("pre");
        const actions = body.querySelector(".experience-card-actions");
        const feedback = body.querySelector(".experience-card-feedback");
        const card = cards[Number(button.dataset.experienceEdit)];
        if (!pre || body.querySelector(".experience-editor")) return;
        const editor = document.createElement("div");
        editor.className = "experience-editor";
        editor.innerHTML = `<textarea rows="8"></textarea><div class="experience-card-actions"><button type="button" class="pri-btn sm save-exp-btn">保存修改</button><button type="button" class="ghost-btn sm cancel-exp-btn">取消</button></div>`;
        const textarea = editor.querySelector("textarea");
        textarea.value = card.text;
        pre.hidden = true;
        if (actions) actions.hidden = true;
        body.insertBefore(editor, pre);
        editor.querySelector(".cancel-exp-btn").addEventListener("click", () => {
          editor.remove();
          pre.hidden = false;
          if (actions) actions.hidden = false;
        });
        editor.querySelector(".save-exp-btn").addEventListener("click", async () => {
          const saveBtn = editor.querySelector(".save-exp-btn");
          saveBtn.disabled = true;
          feedback.textContent = "正在保存…";
          try {
            await api(`/api/v2/cases/${encodeURIComponent(caseId)}/experience-cards/${encodeURIComponent(card.id)}`, {
              method: "PUT", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ text: textarea.value }),
            });
            showToast("经验卡正文已保存", "success");
            if (caseId === state.activeCaseId) await reloadActiveCase();
          } catch (error) {
            feedback.textContent = error.message;
            saveBtn.disabled = false;
          }
        });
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
        submit: (caseId, payload) => {
          const body = { ...payload };
          const thinkingSel = $("thinkingSelect");
          if (thinkingSel && !thinkingSel.hidden) body.thinkingLevel = thinkingSel.value;
          return api(`/api/v2/cases/${encodeURIComponent(caseId)}/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
        },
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
    const ok = await openConfirmDialog({
      title: "创建对话分支",
      message: "从这一轮对话另起一个新分支继续尝试吗？原记录会完整保留。",
      confirmLabel: "创建分支",
    });
    if (!ok) return;
    try {
      await api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/fork`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entryId }),
      });
      showToast("已切换至新对话分支", "success");
      await reloadActiveCase();
    } catch (err) {
      showToast(`创建分支失败：${err.message}`, "error");
    }
  }

  function exportNotebook() {
    if (!state.activeCaseId) return;
    window.location.href = `/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/export/notebook`;
  }

  const LIGHTBOX_ZOOMS = [0.75, 1, 1.25, 1.5, 2];

  function applyLightboxZoom(zoom) {
    const clamped = Math.max(0.75, Math.min(2, Number(zoom) || 1));
    if (state.lightboxGallery) state.lightboxGallery.zoom = clamped;
    const img = $("lightboxImg");
    if (img) {
      if (clamped === 1) {
        img.style.width = "";
        img.style.maxWidth = "";
        img.style.maxHeight = "";
      } else {
        img.style.width = `${Math.round(clamped * 100)}%`;
        img.style.maxWidth = "none";
        img.style.maxHeight = "none";
      }
    }
    const lbl = $("lightboxZoomResetBtn");
    if (lbl) lbl.textContent = `${Math.round(clamped * 100)}%`;
  }

  function renderLightboxItem() {
    const g = state.lightboxGallery;
    if (!g || !g.items.length) return;
    const item = g.items[g.index] || g.items[0];
    const hasMany = g.items.length > 1;
    $("lightboxImg").src = item.url;
    $("lightboxTitle").textContent = item.title || "图表预览";

    const badge = $("lightboxFigBadge");
    if (badge) {
      badge.hidden = !item.figNo;
      if (item.figNo) badge.textContent = `Fig. ${item.figNo}`;
    }
    const counter = $("lightboxCounter");
    if (counter) {
      counter.hidden = !hasMany;
      if (hasMany) counter.textContent = `${g.index + 1} / ${g.items.length}`;
    }
    const prevBtn = $("lightboxPrevBtn");
    const nextBtn = $("lightboxNextBtn");
    if (prevBtn) { prevBtn.hidden = !hasMany; prevBtn.disabled = g.index <= 0; }
    if (nextBtn) { nextBtn.hidden = !hasMany; nextBtn.disabled = g.index >= g.items.length - 1; }

    const dl = $("lightboxDownload");
    if (dl) {
      const dlUrl = item.downloadUrl || item.url;
      dl.hidden = !dlUrl;
      if (dlUrl) {
        dl.href = dlUrl;
        dl.download = item.filename || "chart.png";
      }
    }
    const cap = $("lightboxCaption");
    if (cap) {
      cap.hidden = !item.caption;
      cap.textContent = item.caption || "";
    }
    applyLightboxZoom(g.zoom || 1);
  }

  function stepLightbox(delta) {
    const g = state.lightboxGallery;
    if (!g || g.items.length <= 1) return;
    const next = Math.max(0, Math.min(g.items.length - 1, g.index + delta));
    if (next !== g.index) {
      g.index = next;
      renderLightboxItem();
    }
  }

  function stepLightboxZoom(delta) {
    const cur = state.lightboxGallery?.zoom || 1;
    let idx = LIGHTBOX_ZOOMS.findIndex((z) => Math.abs(z - cur) < 0.01);
    if (idx === -1) idx = 1;
    const next = LIGHTBOX_ZOOMS[Math.max(0, Math.min(LIGHTBOX_ZOOMS.length - 1, idx + delta))];
    applyLightboxZoom(next);
  }

  function openLightbox(src, title, opts = {}) {
    const gallery = Array.isArray(opts.gallery) && opts.gallery.length
      ? opts.gallery.map((c, idx) => ({
          url: c.url,
          title: c.title || c.filename || `图表 ${idx + 1}`,
          caption: c.caption || "",
          filename: c.filename || `figure-${idx + 1}.png`,
          downloadUrl: c.url,
          figNo: idx + 1,
        }))
      : [{
          url: src,
          title: title || "图表预览",
          caption: opts.caption || "",
          filename: opts.filename || "",
          downloadUrl: opts.downloadUrl || "",
          figNo: opts.figNo || null,
        }];
    const startIndex = Math.max(0, Math.min(gallery.length - 1, Number(opts.index || 0)));
    state.lightboxGallery = { items: gallery, index: startIndex, zoom: 1 };
    renderLightboxItem();
    $("lightbox").hidden = false;
  }

  function closeLightbox() {
    state.lightboxGallery = null;
    $("lightbox").hidden = true;
    $("lightboxImg").removeAttribute("src");
    applyLightboxZoom(1);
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
    const scratchTables = df.scratchTables || [];
    const canSelectProjectTable = !readOnly && scratchTables.length > 0;
    $("scratchLockSection").hidden = !canSelectProjectTable;
    $("rawUploadSection").hidden = readOnly;
    $("askJoinRawBtn").hidden = readOnly || !df.rawFiles?.length;
    $("scratchTablesList").innerHTML = canSelectProjectTable ? `<div class="file-item-list">${scratchTables.map(file => `<div class="file-item-row">
      <div class="file-item-meta"><div class="file-item-name">${esc(file.relPath)}</div><div class="file-item-sub">${formatBytes(file.size)}</div></div>
      <button type="button" class="ghost-btn sm use-table-btn" data-path="${esc(file.relPath)}">作为输入表格</button></div>`).join("")}</div>` : "";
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

  function closeDataModal() {
    $("caseDataModal").hidden = true;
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
    $("setReportStyle").value = prefs.reportStyle === "detailed" ? "detailed" : "concise";
    if ($("setThinkingLevel")) $("setThinkingLevel").value = ["off", "low", "medium", "high"].includes(prefs.thinkingLevel) ? prefs.thinkingLevel : "off";
    $("setAutoOpenDrawer").checked = prefs.autoOpenDrawer !== false;
    const env = state.settingsEnv || {};
    const caps = Array.isArray(state.capabilitiesCatalog) && state.capabilitiesCatalog.length
      ? state.capabilitiesCatalog.map(c => `${c.name} (${c.id})`).join("、")
      : "暂无";
    const telText = state.telemetry?.available && state.telemetry.summary
      ? `${state.telemetry.summary.totalRuns} 次运行 / ${state.telemetry.summary.totalToolCalls} 次工具调用 / ${state.telemetry.summary.errorToolCalls} 次报错`
      : "暂无记录";
    $("settingsAboutBody").innerHTML = `
      <div class="about-row"><span>对话模型</span><strong>${esc(state.models.map(m => m.name || m.id).join("、") || "未配置")}</strong></div>
      <div class="about-row"><span>可用建模模块</span><strong>${esc(caps)}</strong></div>
      <div class="about-row"><span>项目运行统计</span><strong>${esc(telText)}</strong></div>
      <div class="about-row"><span>模型配置</span><code>${esc(env.modelsConfigPath || "~/.pi/agent/models.json")}</code></div>
      <div class="about-row"><span>项目目录</span><code>${esc(env.workbenchRoot || "-")}</code></div>
      <div class="about-row"><span>运行方式</span><strong>本地 Python 环境 · 独立项目目录</strong></div>`;
  }

  async function openSettingsModal() {
    $("settingsError").hidden = true;
    $("settingsSavedHint").hidden = true;
    try {
      const [cfg, caps, tel] = await Promise.all([
        api("/api/v2/settings"),
        api("/api/v2/capabilities").catch(() => null),
        state.activeCaseId ? api(`/api/v2/cases/${encodeURIComponent(state.activeCaseId)}/telemetry`).catch(() => null) : Promise.resolve(null),
      ]);
      state.settings = { preferences: cfg.preferences };
      state.settingsEnv = cfg.env || null;
      if (caps?.items) state.capabilitiesCatalog = caps.items;
      if (tel?.available) state.telemetry = tel;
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
    bindAssetNavigation();
    $("chatStream").addEventListener("scroll", syncScrollBottomBtn);
    $("scrollBottomBtn")?.addEventListener("click", () => {
      state.autoScrollPinned = true;
      scrollChatBottom(true);
    });
    $("chatStream").addEventListener("click", (event) => {
      const copyCodeBtn = event.target.closest?.(".code-copy-btn");
      if (copyCodeBtn) {
        const codeText = copyCodeBtn.closest(".code-block")?.querySelector("pre")?.textContent || "";
        copyTextToClipboard(codeText, copyCodeBtn);
        return;
      }
      const msgCopyBtn = event.target.closest?.(".msg-copy-btn");
      if (msgCopyBtn) {
        const grp = msgCopyBtn.closest(".msg-group");
        const raw = grp?._rawMarkdown || grp?.querySelector(".msg-assistant-body")?.textContent || "";
        copyTextToClipboard(raw, msgCopyBtn);
        return;
      }
      const link = event.target.closest?.(".vknow-citation");
      if (link) {
        const source = document.getElementById(link.getAttribute("href").slice(1));
        if (!source?.classList.contains("vknow-source")) return;
        event.preventDefault();
        const group = source.closest?.(".step-group");
        if (group) {
          group.classList?.remove("is-collapsed");
          group.querySelector?.(".step-group-toggle")?.setAttribute?.("aria-expanded", "true");
        }
        source.setAttribute("open", "");
        source.scrollIntoView?.({ block: "nearest" });
        source.classList?.add("is-flash");
        setTimeout(() => source.classList?.remove("is-flash"), 1400);
        return;
      }
      const groupToggle = event.target.closest?.(".step-group-toggle");
      if (groupToggle) {
        const group = groupToggle.closest(".step-group");
        if (group) {
          const collapsed = group.classList.toggle("is-collapsed");
          groupToggle.setAttribute("aria-expanded", String(!collapsed));
          group.dataset.userToggled = "1";
        }
        return;
      }
      const summary = event.target.closest?.(".step-summary");
      if (summary) {
        const card = summary.closest(".step-card");
        const body = card?.querySelector(":scope > .step-body:not(.vknow-source)");
        if (body) {
          body.hidden = !body.hidden;
          card.classList?.toggle("is-expanded", !body.hidden);
        }
      }
    });
    document.addEventListener("click", (event) => {
      const previewBtn = event.target.closest?.(".preview-file-btn");
      if (previewBtn) {
        openFilePreview(previewBtn.dataset.url, previewBtn.dataset.name, Number(previewBtn.dataset.size || 0));
        return;
      }
      const previewMeta = event.target.closest?.(".file-item-meta[data-preview-url]");
      if (previewMeta) {
        openFilePreview(previewMeta.dataset.previewUrl, previewMeta.dataset.previewName, Number(previewMeta.dataset.previewSize || 0));
        return;
      }
      const mdImg = event.target.closest?.(".md-figure-img");
      if (mdImg) {
        openLightbox(mdImg.src, mdImg.dataset.title || mdImg.alt || "图表预览", { downloadUrl: mdImg.src });
      }
    });
    $("closeDrawerPreviewBtn")?.addEventListener("click", closeFilePreview);
    $("expandFilePreviewBtn")?.addEventListener("click", expandActivePreview);
    $("copyDrawerPreviewBtn")?.addEventListener("click", () => {
      if (state.activePreview?.rawText) copyTextToClipboard(state.activePreview.rawText);
    });
    $("closeFilePreviewBtn")?.addEventListener("click", closeFilePreview);
    $("filePreviewModal")?.addEventListener("click", (e) => {
      if (e.target === $("filePreviewModal")) closeFilePreview();
    });

    ensureConfirmModalWired();

    $("themeToggleBtn")?.addEventListener("click", () => {
      const next = resolveTheme(state.themePref) === "dark" ? "light" : "dark";
      applyTheme(next, true);
    });
    document.querySelectorAll?.(".theme-opt")?.forEach((btn) => {
      btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice, true));
    });
    try {
      const mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
      mq?.addEventListener?.("change", () => {
        if (state.themePref === "system") applyTheme("system", false);
      });
    } catch {}

    $("caseSearchInput")?.addEventListener("input", (e) => {
      state.caseSearchQuery = e.target.value || "";
      renderCaseList();
    });

    const closePickers = () => {
      if ($("modelPickerMenu")) $("modelPickerMenu").hidden = true;
      $("modelPickerBtn")?.setAttribute?.("aria-expanded", "false");
      if ($("thinkingPickerMenu")) $("thinkingPickerMenu").hidden = true;
      $("thinkingPickerBtn")?.setAttribute?.("aria-expanded", "false");
    };
    $("modelPickerBtn")?.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const menu = $("modelPickerMenu");
      if (!menu) return;
      const open = menu.hidden;
      closePickers();
      menu.hidden = !open;
      $("modelPickerBtn").setAttribute("aria-expanded", String(open));
    });
    $("thinkingPickerBtn")?.addEventListener("click", (e) => {
      e.stopPropagation?.();
      const menu = $("thinkingPickerMenu");
      if (!menu) return;
      const open = menu.hidden;
      closePickers();
      menu.hidden = !open;
      $("thinkingPickerBtn").setAttribute("aria-expanded", String(open));
    });
    document.addEventListener("click", (event) => {
      if (!$("modelPickerWrap")?.contains?.(event.target) && !$("thinkingPickerWrap")?.contains?.(event.target)) {
        closePickers();
      }
    });

    const resizer = $("drawerResizer");
    if (resizer) {
      resizer.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        const body = $("workspaceBody");
        const drawer = $("artifactDrawer");
        if (!body || !drawer) return;
        const startX = e.clientX;
        const startW = drawer.getBoundingClientRect().width || 420;
        body.classList.add("is-resizing");
        const onMove = (ev) => {
          const maxW = Math.min(Math.round(window.innerWidth * 0.68), 860);
          const next = Math.max(320, Math.min(maxW, Math.round(startW + (startX - ev.clientX))));
          body.style.setProperty("--drawer-w", `${next}px`);
          safeStorageSet(DRAWER_WIDTH_KEY, `${next}px`);
        };
        const onUp = () => {
          body.classList.remove("is-resizing");
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onUp);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
      });
    }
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

    const sidebarMedia = globalThis.matchMedia?.("(max-width: 760px)");
    if (sidebarMedia?.matches) $("appShell").classList.add("sidebar-collapsed");
    sidebarMedia?.addEventListener?.("change", (event) => {
      if (event.matches) $("appShell").classList.add("sidebar-collapsed");
    });
    $("sidebarToggleBtn").addEventListener("click", () => {
      $("appShell").classList.toggle("sidebar-collapsed");
    });
    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        $("appShell").classList.toggle("sidebar-collapsed");
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        $("appShell").classList.remove("sidebar-collapsed");
        $("caseSearchInput")?.focus?.();
        $("caseSearchInput")?.select?.();
      }
    });

    $("drawerToggleBtn").addEventListener("click", () => setDrawerOpen(!state.drawerOpen, true));
    $("drawerCloseBtn").addEventListener("click", () => setDrawerOpen(false, true));
    $("backToChatBtn")?.addEventListener("click", () => showChatView());
    $("exportNbBtn").addEventListener("click", exportNotebook);
    $("sendBtn").addEventListener("click", () => sendMessage());

    $("chatInput").addEventListener("input", () => {
      attachmentDraft.setText($("chatInput").value);
      autoResizeTextarea();
    });
    $("modelSelect").addEventListener("change", () => {
      syncThinkingSelect();
      renderComposerDraft();
    });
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
    $("cancelAgentBtn").addEventListener("click", async () => {
      $("agentControlMenu").open = false;
      const ok = await openConfirmDialog({
        title: "取消当前任务",
        message: "取消当前任务？已生成的结果会保留。",
        confirmLabel: "取消任务",
        tone: "danger",
      });
      if (ok) controlAgent("cancel");
    });

    document.querySelectorAll(".dtab").forEach((btn) => {
      btn.addEventListener("click", () => {
        if ($("drawerPreviewPane")) $("drawerPreviewPane").hidden = true;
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
      const sidebarMenu = $("caseList").querySelector(".sidebar-row-menu[open]");
      if (sidebarMenu && !sidebarMenu.contains(event.target)) sidebarMenu.open = false;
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
    $("lightboxPrevBtn")?.addEventListener("click", () => stepLightbox(-1));
    $("lightboxNextBtn")?.addEventListener("click", () => stepLightbox(1));
    $("lightboxZoomOutBtn")?.addEventListener("click", () => stepLightboxZoom(-1));
    $("lightboxZoomInBtn")?.addEventListener("click", () => stepLightboxZoom(1));
    $("lightboxZoomResetBtn")?.addEventListener("click", () => applyLightboxZoom(1));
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
            thinkingLevel: $("setThinkingLevel")?.value || "off",
            autoOpenDrawer: $("setAutoOpenDrawer").checked,
          },
        };
        const prevDefaultThinking = state.settings?.preferences?.thinkingLevel || "off";
        const updated = await api("/api/v2/settings", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        state.settings = updated;
        const nextDefaultThinking = updated?.preferences?.thinkingLevel || "off";
        const currentThinking = $("thinkingSelect")?.value || "off";
        if (
          !state.streaming &&
          !isReadOnlyProject() &&
          ["off", "low", "medium", "high"].includes(nextDefaultThinking) &&
          (nextDefaultThinking !== prevDefaultThinking || (currentThinking === "off" && nextDefaultThinking !== "off"))
        ) {
          state.thinkingOverride = nextDefaultThinking;
        }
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
      if ($("lightbox") && !$("lightbox").hidden) {
        if (e.key === "ArrowLeft") { e.preventDefault(); stepLightbox(-1); return; }
        if (e.key === "ArrowRight") { e.preventDefault(); stepLightbox(1); return; }
        if (e.key === "+" || e.key === "=") { e.preventDefault(); stepLightboxZoom(1); return; }
        if (e.key === "-" || e.key === "_") { e.preventDefault(); stepLightboxZoom(-1); return; }
        if (e.key === "0") { e.preventDefault(); applyLightboxZoom(1); return; }
      }
      if (e.key === "Escape") {
        if (window.RiskMindAssets?.isDetailOpen()) {
          window.RiskMindAssets.closeDetailModal();
          return;
        }
        if ($("modelPickerMenu") && !$("modelPickerMenu").hidden) {
          $("modelPickerMenu").hidden = true;
          $("modelPickerBtn")?.setAttribute?.("aria-expanded", "false");
        }
        if ($("thinkingPickerMenu") && !$("thinkingPickerMenu").hidden) {
          $("thinkingPickerMenu").hidden = true;
          $("thinkingPickerBtn")?.setAttribute?.("aria-expanded", "false");
        }
        if (!$("composerAddMenu").hidden) {
          setAddMenuOpen(false);
          $("composerNewBtn").focus();
        }
        const sidebarMenu = $("caseList").querySelector(".sidebar-row-menu[open]");
        if (sidebarMenu) {
          sidebarMenu.open = false;
          sidebarMenu.querySelector("summary")?.focus();
        }
        if ($("confirmModal") && !$("confirmModal").hidden) settleConfirmDialog(false);
        if (!$("settingsModal").hidden) closeSettings();
        if (!$("newCaseModal").hidden) closeModal();
        if ($("caseDataModal") && !$("caseDataModal").hidden) closeDataModal();
        if (!$("lightbox").hidden) closeLightbox();
        if ($("filePreviewModal") && !$("filePreviewModal").hidden) closeFilePreview();
        else if ($("drawerPreviewPane") && !$("drawerPreviewPane").hidden) closeFilePreview();
      }
    });
  }

  init();
})();
