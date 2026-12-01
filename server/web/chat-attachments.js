(() => {
  const DEFAULT_LIMITS = {
    maxFiles: 10,
    maxImageBytes: 10 * 1024 * 1024,
    maxDataBytes: 100 * 1024 * 1024,
    maxTotalBytes: 200 * 1024 * 1024,
    accept: ".png,.jpg,.jpeg,.webp,.gif,.csv,.tsv,.txt,.xlsx,.xlsm,.xls,.parquet,.json,.csv.gz,.tsv.gz,.pdf,.docx,.pptx",
  };
  const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

  function fileKind(name) {
    if (/\.(png|jpe?g|webp|gif)$/i.test(name)) return "image";
    if (/\.(csv|tsv|txt|xlsx|xlsm|xls|parquet|json|csv\.gz|tsv\.gz|pdf|docx|pptx)$/i.test(name)) return "data";
    return null;
  }

  function createDraft(options = {}) {
    let limits = { ...DEFAULT_LIMITS, ...options.limits };
    const drafts = new Map();
    const retiredUrls = new Set();
    let nextKey = 0;
    let pending = null;
    let current = blankDraft(null);
    drafts.set(null, current);

    function blankDraft(caseId) {
      return { caseId, text: "", textRevision: 0, items: [], error: "" };
    }

    function getState() {
      return {
        caseId: current.caseId,
        text: current.text,
        error: current.error,
        busy: Boolean(pending),
        phase: pending?.phase || "",
        limits: { ...limits },
        items: current.items.map((item) => ({
          ...item,
          pending: pending?.draft === current && pending.keys.has(item.key),
        })),
      };
    }

    function releaseUnusedUrls() {
      for (const url of retiredUrls) {
        if (options.isUrlInUse?.(url)) continue;
        URL.revokeObjectURL(url);
        retiredUrls.delete(url);
      }
    }

    function notify() {
      options.onChange?.(getState());
      // The renderer removes cards first; an open lightbox can keep its URL alive.
      releaseUnusedUrls();
    }

    function retire(item) {
      if (item.previewUrl?.startsWith("blob:")) retiredUrls.add(item.previewUrl);
    }

    function selectCase(caseId) {
      const id = caseId || null;
      if (current.caseId === id) return;
      if (!drafts.has(id)) drafts.set(id, blankDraft(id));
      current = drafts.get(id);
      notify();
    }

    function forgetCase(caseId) {
      const draft = drafts.get(caseId);
      if (!draft) return;
      drafts.delete(caseId);
      draft.items.forEach(retire);
      if (draft === current) selectCase(null);
      else releaseUnusedUrls();
    }

    function setText(text) {
      const value = String(text ?? "");
      if (value === current.text) return;
      current.text = value;
      current.textRevision += 1;
      current.error = "";
      notify();
    }

    function stageFiles(files, { splitLocked = false } = {}) {
      const added = [];
      const errors = [];
      let totalBytes = current.items.reduce((sum, item) => sum + item.size, 0);
      for (const file of Array.from(files || [])) {
        const name = String(file.name || "未命名文件");
        const kind = fileKind(name);
        if (!kind) { errors.push(`不支持此文件格式：${name}`); continue; }
        if (!file.size) { errors.push(`文件为空：${name}`); continue; }
        if (kind === "data" && splitLocked) { errors.push("此项目已切分样本，无法新增数据文件；仍可上传图片。"); continue; }
        const maxBytes = kind === "image" ? limits.maxImageBytes : limits.maxDataBytes;
        if (file.size > maxBytes) { errors.push(`${name} 超过${kind === "image" ? "图片" : "数据文件"}大小上限（${Math.round(maxBytes / 1024 / 1024)} MB）`); continue; }
        if (current.items.length >= limits.maxFiles) { errors.push(`每条消息最多添加 ${limits.maxFiles} 个附件`); continue; }
        if (totalBytes + file.size > limits.maxTotalBytes) { errors.push(`附件总大小不能超过 ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MB`); continue; }
        if (current.items.some((item) => item.file === file)) continue;
        const ext = name.split(".").pop().toLowerCase();
        const item = {
          key: `draft-file-${++nextKey}`,
          file,
          name,
          kind,
          mimeType: file.type || IMAGE_TYPES[ext] || "application/octet-stream",
          size: file.size,
          previewUrl: kind === "image" ? URL.createObjectURL(file) : null,
          saved: null,
          savedCaseId: null,
        };
        current.items.push(item);
        added.push(item);
        totalBytes += file.size;
      }
      current.error = [...new Set(errors)].join("；");
      notify();
      return { added, errors };
    }

    function remove(key) {
      const item = current.items.find((entry) => entry.key === key);
      if (!item) return;
      current.items = current.items.filter((entry) => entry !== item);
      current.error = "";
      retire(item);
      notify();
    }

    function restoreSavedMessage(message) {
      if (!current.caseId || message?.caseId !== current.caseId) throw new Error("请在原项目中重试这条消息。");
      const existingIds = new Set(current.items.filter((item) => item.savedCaseId === current.caseId).map((item) => item.saved?.id));
      const attachments = [];
      const errors = [];
      for (const attachment of message.attachments || []) {
        if (!attachment?.id || !attachment.url || !["image", "data"].includes(attachment.kind)) {
          errors.push("这条消息的附件记录不完整，无法恢复重试。");
          break;
        }
        if (existingIds.has(attachment.id)) continue;
        existingIds.add(attachment.id);
        attachments.push(attachment);
      }
      const bytes = current.items.reduce((sum, item) => sum + item.size, 0) + attachments.reduce((sum, attachment) => sum + attachment.size, 0);
      if (current.items.length + attachments.length > limits.maxFiles) errors.push(`草稿最多包含 ${limits.maxFiles} 个附件，请先移除部分附件再重试。`);
      if (bytes > limits.maxTotalBytes) errors.push("合并后附件总大小超出上限，请先移除部分附件再重试。");
      if (attachments.some((attachment) => attachment.size > (attachment.kind === "image" ? limits.maxImageBytes : limits.maxDataBytes))) errors.push("历史附件超出当前大小上限，无法恢复重试。");
      if (errors.length) {
        current.error = errors.join("；");
        notify();
        return { added: [], errors };
      }

      const text = String(message.text || "").trim();
      const existingText = current.text;
      const alreadyPresent = existingText === text || existingText.startsWith(`${text}\n\n`) || existingText.endsWith(`\n\n${text}`) || existingText.includes(`\n\n${text}\n\n`);
      if (text && !alreadyPresent) {
        current.text = existingText.trim() ? `${text}\n\n${existingText}` : text;
        current.textRevision += 1;
      }
      const added = attachments.map((attachment) => ({
        key: `draft-file-${++nextKey}`,
        file: null,
        name: attachment.name,
        kind: attachment.kind,
        mimeType: attachment.mimeType,
        size: attachment.size,
        previewUrl: attachment.kind === "image" ? attachment.url : null,
        saved: { ...attachment },
        savedCaseId: current.caseId,
      }));
      current.items.push(...added);
      current.error = "";
      notify();
      return { added, errors: [] };
    }

    function validateItems(items, model, splitLocked) {
      const supportsImages = model?.supportsImages === true || (model?.supportsImages == null && model?.input?.includes("image"));
      if (items.some((item) => item.kind === "image") && !supportsImages) {
        return "当前模型不支持图片，请切换到支持图片的模型后发送。";
      }
      if (splitLocked && items.some((item) => item.kind === "data")) {
        return "此项目已切分样本，无法发送数据附件；请移除数据附件后发送。";
      }
      return "";
    }

    function validate(model, { splitLocked = false } = {}) {
      return validateItems(current.items, model, splitLocked);
    }

    async function send(request) {
      if (pending) return { status: "busy" };
      const source = current;
      const isProgrammatic = request.message !== undefined;
      const text = String(isProgrammatic ? request.message : source.text).trim();
      const items = isProgrammatic ? [] : source.items.slice();
      if (!text && items.length === 0) return { status: "empty" };
      const issue = validateItems(items, request.model, request.splitLocked);
      if (issue) {
        // Render validation from the current model; preserve actual request failures.
        notify();
        throw new Error(issue);
      }

      const snapshot = { draft: source, textRevision: source.textRevision, keys: new Set(items.map((item) => item.key)), phase: "uploading" };
      pending = snapshot;
      source.error = "";
      notify();
      try {
        let caseId = source.caseId;
        if (!caseId) {
          const created = await request.createCase(text.slice(0, 80) || items[0]?.name || "附件对话");
          caseId = created?.caseId;
          if (!caseId) throw new Error("创建项目未返回项目编号，请重试。");
          // Move the whole home draft, including anything staged during creation.
          drafts.delete(source.caseId);
          source.caseId = caseId;
          drafts.set(caseId, source);
          notify();
          await request.onCaseCreated?.(caseId, { active: current === source });
        }

        const unsaved = items.filter((item) => !item.saved || item.savedCaseId !== caseId);
        if (unsaved.length) {
          const uploaded = await request.upload(caseId, unsaved.map((item) => item.file));
          const attachments = uploaded?.attachments;
          if (!Array.isArray(attachments) || attachments.length !== unsaved.length || attachments.some((attachment) => !attachment?.id)) {
            throw new Error("附件上传结果不完整，请重试。");
          }
          unsaved.forEach((item, index) => {
            item.saved = attachments[index];
            item.savedCaseId = caseId;
          });
        }

        snapshot.phase = "sending";
        notify();
        const attachments = items.map((item) => item.saved);
        const payload = { message: text, attachmentIds: attachments.map((item) => item.id) };
        if (request.model?.provider) payload.provider = request.model.provider;
        if (request.model?.id) payload.modelId = request.model.id;
        if (request.streamingBehavior) payload.streamingBehavior = request.streamingBehavior;
        await request.beforeSubmit?.({ caseId, message: text, attachments });
        const response = await request.submit(caseId, payload);
        if (response?.accepted === false) throw new Error("消息未被接受，请重试。");

        if (!isProgrammatic) {
          if (source.textRevision === snapshot.textRevision) {
            source.text = "";
            source.textRevision += 1;
          }
          source.items = source.items.filter((item) => !snapshot.keys.has(item.key));
          items.forEach(retire);
        }
        source.error = "";
        return { status: "sent", caseId, message: text, attachments, response };
      } catch (error) {
        source.error = `发送失败：${error.message || "请稍后重试"}`;
        throw error;
      } finally {
        pending = null;
        notify();
      }
    }

    function dispose() {
      for (const draft of drafts.values()) draft.items.forEach(retire);
      drafts.clear();
      current = blankDraft(null);
      pending = null;
      notify();
    }

    return {
      getState,
      selectCase,
      forgetCase,
      setText,
      stageFiles,
      remove,
      restoreSavedMessage,
      validate,
      send,
      releaseUnusedUrls,
      dispose,
      setLimits(nextLimits) { limits = { ...DEFAULT_LIMITS, ...nextLimits }; notify(); },
    };
  }

  function bindFileInputs({ input, fileInput, dropZone, document, onFiles, onDragActive }) {
    const listeners = [];
    let dragDepth = 0;
    let dragActive = false;
    const listen = (target, type, handler, capture = false) => {
      target.addEventListener(type, handler, capture);
      listeners.push(() => target.removeEventListener(type, handler, capture));
    };
    const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files") || Boolean(event.dataTransfer?.files?.length);
    const setDragActive = (active) => {
      if (active === dragActive) return;
      dragActive = active;
      onDragActive?.(active);
    };
    const resetDrag = () => { dragDepth = 0; setDragActive(false); };

    listen(fileInput, "change", () => {
      onFiles(Array.from(fileInput.files || []));
      fileInput.value = "";
    });
    listen(dropZone, "dragenter", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      dragDepth += 1;
      setDragActive(true);
    });
    listen(dropZone, "dragover", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setDragActive(true);
    });
    listen(dropZone, "dragleave", (event) => {
      if (!hasFiles(event)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) setDragActive(false);
    });
    listen(dropZone, "drop", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      resetDrag();
      onFiles(Array.from(event.dataTransfer.files || []));
    });
    // Cancel file navigation everywhere, including outside the chat drop target.
    listen(document, "dragover", (event) => {
      if (hasFiles(event)) event.preventDefault();
    }, true);
    listen(document, "drop", (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      resetDrag();
    }, true);
    listen(document, "dragend", resetDrag);
    listen(input, "paste", (event) => {
      const clipboard = event.clipboardData;
      if (!clipboard) return;
      let images = Array.from(clipboard.items || [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .map((item) => item.getAsFile())
        .filter(Boolean);
      if (!images.length) images = Array.from(clipboard.files || []).filter((file) => file.type.startsWith("image/"));
      if (!images.length) return;
      event.preventDefault();
      images = images.map((file) => {
        if (fileKind(file.name) === "image") return file;
        const extension = Object.keys(IMAGE_TYPES).find((key) => IMAGE_TYPES[key] === file.type) || "png";
        return new File([file], `截图-${Date.now()}.${extension}`, { type: file.type });
      });
      const text = clipboard.getData("text/plain");
      if (text) {
        input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      onFiles(images);
    });

    return () => { listeners.forEach((remove) => remove()); resetDrag(); };
  }

  function createModelErrorNotice({ document, errorMessage, retryMessage, onRetry }) {
    const row = document.createElement("div");
    row.className = "model-error-row";
    row.setAttribute("role", "alert");
    const description = document.createElement("span");
    description.className = "model-error-text";
    description.textContent = `回复失败：${errorMessage || "模型未能完成回复"}`;
    row.append(description);
    if (retryMessage && onRetry) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "mini-action model-retry-btn";
      button.textContent = "重试";
      button.setAttribute("aria-label", "恢复这条消息到输入框重试");
      button.addEventListener("click", () => onRetry(retryMessage));
      row.append(button);
    }
    return row;
  }

  globalThis.RiskMindChatAttachments = { createDraft, bindFileInputs, createModelErrorNotice };
})();
