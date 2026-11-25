import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";

const sourcePath = fileURLToPath(new URL("../../server/web/chat-attachments.js", import.meta.url));
const browser: Record<string, any> = { URL, File, Blob, FormData, Event, console };
if (existsSync(sourcePath)) runInNewContext(readFileSync(sourcePath, "utf8"), browser);

function createDraft(options: Record<string, any> = {}) {
  assert.equal(typeof browser.RiskMindChatAttachments?.createDraft, "function", "chat attachment draft behavior is not implemented");
  return browser.RiskMindChatAttachments.createDraft(options);
}

const imageModel = { provider: "test", id: "vision", supportsImages: true, input: ["text", "image"] };
const textModel = { provider: "test", id: "text", supportsImages: false, input: ["text"] };

function image(name = "截图.png") {
  return new File(["image-bytes"], name, { type: "image/png", lastModified: 1 });
}

function data(name = "企业.csv") {
  return new File(["id,flag\n1,0\n"], name, { type: "text/csv", lastModified: 1 });
}

function network() {
  const uploads: { caseId: string; names: string[]; contents: string[] }[] = [];
  const messages: { caseId: string; payload: Record<string, any> }[] = [];
  let nextId = 0;
  return {
    uploads,
    messages,
    async upload(caseId: string, files: File[]) {
      uploads.push({ caseId, names: files.map((file) => file.name), contents: await Promise.all(files.map((file) => file.text())) });
      return { attachments: files.map((file) => {
        const id = `attachment-${++nextId}`;
        const kind = file.type.startsWith("image/") ? "image" : "data";
        return {
          id,
          name: file.name,
          kind,
          mimeType: file.type,
          size: file.size,
          relPath: kind === "image" ? `inputs/images/${id}.png` : `inputs/raw/${file.name}`,
          url: `/api/v2/cases/${caseId}/attachments/${id}`,
          createdAt: "2026-11-25T00:00:00.000Z",
        };
      }) };
    },
    async submit(caseId: string, payload: Record<string, any>) {
      messages.push({ caseId, payload });
      return { accepted: true, streaming: true };
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function savedMessage(caseId = "case-a") {
  return {
    caseId,
    text: "看这张图并分析数据",
    attachments: [
      { id: "saved-image", name: "截图.png", kind: "image", mimeType: "image/png", size: 10, relPath: "requests/chat-attachments/saved-image.png", url: `/api/v2/cases/${caseId}/attachments/saved-image`, createdAt: "2026-11-25T00:00:00.000Z" },
      { id: "saved-data", name: "企业.csv", kind: "data", mimeType: "text/csv", size: 12, relPath: "inputs/raw/企业.csv", url: `/api/v2/cases/${caseId}/attachments/saved-data`, createdAt: "2026-11-25T00:00:00.000Z" },
    ],
  };
}

function restoreMessage(draft: any, message: ReturnType<typeof savedMessage>) {
  assert.equal(typeof draft.restoreSavedMessage, "function", "saved-message retry behavior is not implemented");
  return draft.restoreSavedMessage(message);
}

describe("chat attachment drafts", () => {
  it("stages and sends PDF, DOCX and PPTX attachments with a text model", async () => {
    // Catches picker/drop formats being advertised but rejected by draft classification.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-documents");
    draft.stageFiles([
      new File(["pdf-bytes"], "报告.PDF", { type: "application/pdf" }),
      new File(["docx-bytes"], "口径.docx"),
      new File(["pptx-bytes"], "方案.pptx"),
    ]);
    assert.equal(draft.getState().error, "");
    assert.equal(draft.getState().items.length, 3);
    await draft.send({ model: textModel, ...service });
    assert.deepEqual(JSON.parse(JSON.stringify(service.uploads[0].names)), ["报告.PDF", "口径.docx", "方案.pptx"]);
    assert.deepEqual(JSON.parse(JSON.stringify(service.messages[0].payload.attachmentIds)), ["attachment-1", "attachment-2", "attachment-3"]);
    draft.dispose();
  });

  it("stages actual image bytes for preview and releases removed previews after the lightbox stops using them", async () => {
    // Catches revoking a blob while a visible image still uses it, or leaking it after removal.
    const visibleUrls = new Set<string>();
    const draft = createDraft({ isUrlInUse: (url: string) => visibleUrls.has(url) });
    draft.stageFiles([image(), data()]);
    const staged = draft.getState().items;
    assert.equal(staged.length, 2);
    assert.equal(staged[0].kind, "image");
    assert.equal(staged[1].kind, "data");
    assert.equal(await (await fetch(staged[0].previewUrl)).text(), "image-bytes");
    visibleUrls.add(staged[0].previewUrl);
    draft.remove(staged[0].key);
    assert.equal(draft.getState().items.length, 1);
    assert.equal(await (await fetch(staged[0].previewUrl)).text(), "image-bytes");
    visibleUrls.delete(staged[0].previewUrl);
    draft.releaseUnusedUrls();
    await assert.rejects(fetch(staged[0].previewUrl));
    draft.dispose();
  });

  it("sends an attachment without a caption using the saved case attachment ID", async () => {
    // Catches rejecting blank captions or sending client paths instead of saved IDs.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.stageFiles([data()]);
    const result = await draft.send({ model: textModel, ...service });
    assert.equal(result.status, "sent");
    assert.deepEqual(JSON.parse(JSON.stringify(service.uploads)), [{ caseId: "case-a", names: ["企业.csv"], contents: ["id,flag\n1,0\n"] }]);
    assert.deepEqual(JSON.parse(JSON.stringify(service.messages)), [{ caseId: "case-a", payload: { message: "", attachmentIds: ["attachment-1"], provider: "test", modelId: "text" } }]);
    assert.equal(draft.getState().items.length, 0);
    draft.dispose();
  });

  it("keeps text and files after upload failure so the same draft can be retried", async () => {
    // Catches clearing a draft before upload or chat acceptance.
    const draft = createDraft();
    draft.selectCase("case-a");
    draft.setText("看看这张图");
    draft.stageFiles([image()]);
    await assert.rejects(draft.send({ model: imageModel, upload: async () => { throw new Error("upload unavailable"); }, submit: async () => assert.fail("chat must not run without an upload") }), /upload unavailable/);
    assert.equal(draft.getState().text, "看看这张图");
    assert.equal(draft.getState().items[0].name, "截图.png");
    assert.equal(draft.getState().busy, false);
    draft.dispose();
  });

  it("reuses uploaded IDs when chat fails instead of uploading the same file again", async () => {
    // Catches discarding the successful upload cache on a failed chat request.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.setText("分析数据");
    draft.stageFiles([data()]);
    await assert.rejects(draft.send({ model: textModel, ...service, submit: async () => { throw new Error("chat unavailable"); } }), /chat unavailable/);
    assert.equal(draft.getState().text, "分析数据");
    assert.equal(draft.getState().items.length, 1);
    await draft.send({ model: textModel, ...service });
    assert.equal(service.uploads.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(service.messages[0].payload.attachmentIds)), ["attachment-1"]);
    draft.dispose();
  });

  it("keeps image drafts and avoids network work when the selected model cannot accept images", async () => {
    // Catches forwarding images to a text-only model or losing the rejected draft.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.setText("解释截图");
    draft.stageFiles([image()]);
    assert.match(draft.validate(textModel), /图片/);
    await assert.rejects(draft.send({ model: textModel, ...service }), /图片/);
    assert.equal(service.uploads.length, 0);
    assert.equal(service.messages.length, 0);
    assert.equal(draft.getState().text, "解释截图");
    await draft.send({ model: imageModel, ...service });
    assert.equal(service.messages[0].payload.modelId, "vision");
    draft.dispose();
  });

  it("clears an obsolete image-model warning when a vision model is selected without losing the draft", async () => {
    // Catches persisting a model-dependent warning in the failure state after that warning no longer applies.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.setText("解释截图");
    draft.stageFiles([image()]);
    await assert.rejects(draft.send({ model: textModel, ...service }), /图片/);
    assert.match(draft.validate(textModel), /图片/);
    assert.equal(draft.validate(imageModel), "");
    assert.equal(draft.getState().error, "");
    assert.equal(draft.getState().text, "解释截图");
    assert.equal(draft.getState().items[0].name, "截图.png");
    assert.equal(service.uploads.length, 0);
    assert.equal(service.messages.length, 0);
    draft.dispose();
  });

  it("preserves actual upload and chat failures across model changes and a blocked text-model attempt", async () => {
    // Catches dismissing a real request failure when clearing an unrelated model warning.
    for (const failureStage of ["upload", "chat"] as const) {
      const draft = createDraft();
      const service = network();
      draft.selectCase("case-a");
      draft.setText("解释截图");
      draft.stageFiles([image()]);
      const failingRequest = failureStage === "upload"
        ? { upload: async () => { throw new Error("upload unavailable"); } }
        : { submit: async () => { throw new Error("chat unavailable"); } };
      await assert.rejects(draft.send({ model: imageModel, ...service, ...failingRequest }), /unavailable/);
      const failureMessage = draft.getState().error;
      assert.match(failureMessage, /unavailable/);
      assert.match(draft.validate(textModel), /图片/);
      await assert.rejects(draft.send({ model: textModel, ...service }), /图片/);
      assert.equal(draft.validate(imageModel), "");
      assert.equal(draft.getState().error, failureMessage);
      assert.equal(draft.getState().text, "解释截图");
      assert.equal(draft.getState().items.length, 1);
      draft.dispose();
    }
  });

  it("preserves files staged while an empty-home send creates its project", async () => {
    // Catches treating automatic case creation as a deliberate draft reset.
    const draft = createDraft();
    const service = network();
    const creation = deferred<{ caseId: string }>();
    draft.stageFiles([data("first.csv")]);
    const send = draft.send({ model: textModel, ...service, createCase: () => creation.promise });
    draft.stageFiles([data("next.csv")]);
    draft.setText("下一条消息");
    creation.resolve({ caseId: "new-case" });
    await send;
    assert.equal(draft.getState().caseId, "new-case");
    assert.equal(draft.getState().text, "下一条消息");
    assert.equal(draft.getState().items.length, 1);
    assert.equal(draft.getState().items[0].name, "next.csv");
    assert.equal(service.messages[0].caseId, "new-case");
    draft.dispose();
  });

  it("isolates drafts between projects and restores the original draft when returning", () => {
    // Catches attaching one project's draft to a deliberately selected different project.
    const draft = createDraft();
    draft.selectCase("case-a");
    draft.setText("A 的问题");
    draft.stageFiles([image("A.png")]);
    draft.selectCase("case-b");
    assert.equal(draft.getState().text, "");
    assert.equal(draft.getState().items.length, 0);
    draft.setText("B 的问题");
    draft.selectCase("case-a");
    assert.equal(draft.getState().text, "A 的问题");
    assert.equal(draft.getState().items[0].name, "A.png");
    draft.dispose();
  });

  it("clears only the send snapshot and blocks duplicate submits while permitting new draft content", async () => {
    // Catches clearing text/files added during a request or submitting the same draft twice.
    const draft = createDraft();
    const service = network();
    const uploadWait = deferred<void>();
    draft.selectCase("case-a");
    draft.setText("第一条");
    draft.stageFiles([data("first.csv")]);
    const send = draft.send({ model: textModel, ...service, upload: async (caseId: string, files: File[]) => { await uploadWait.promise; return service.upload(caseId, files); } });
    assert.equal((await draft.send({ model: textModel, ...service })).status, "busy");
    draft.setText("下一条");
    draft.stageFiles([data("next.csv")]);
    uploadWait.resolve();
    await send;
    assert.equal(service.messages.length, 1);
    assert.equal(service.messages[0].payload.message, "第一条");
    assert.equal(draft.getState().text, "下一条");
    assert.equal(draft.getState().items[0].name, "next.csv");
    draft.dispose();
  });

  it("finishes an in-flight send in its original project without clearing the newly selected project's draft", async () => {
    // Catches reading the active case after await instead of the captured send case.
    const draft = createDraft();
    const service = network();
    const uploadWait = deferred<void>();
    draft.selectCase("case-a");
    draft.stageFiles([data("A.csv")]);
    const send = draft.send({ model: textModel, ...service, upload: async (caseId: string, files: File[]) => { await uploadWait.promise; return service.upload(caseId, files); } });
    draft.selectCase("case-b");
    draft.setText("B 的草稿");
    draft.stageFiles([data("B.csv")]);
    uploadWait.resolve();
    await send;
    assert.equal(service.messages[0].caseId, "case-a");
    assert.equal(draft.getState().caseId, "case-b");
    assert.equal(draft.getState().text, "B 的草稿");
    assert.equal(draft.getState().items[0].name, "B.csv");
    draft.dispose();
  });

  it("does not consume unrelated draft text or attachments for a programmatic project prompt", async () => {
    // Catches the data-management action unexpectedly sending the user's staged attachments.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.setText("尚未发送的截图说明");
    draft.stageFiles([image()]);
    await draft.send({ message: "检查项目原始表", model: textModel, ...service });
    assert.equal(service.uploads.length, 0);
    assert.equal(service.messages[0].payload.message, "检查项目原始表");
    assert.deepEqual(JSON.parse(JSON.stringify(service.messages[0].payload.attachmentIds)), []);
    assert.equal(draft.getState().text, "尚未发送的截图说明");
    assert.equal(draft.getState().items.length, 1);
    draft.dispose();
  });

  it("rejects empty, unsupported, oversized and over-count files before upload", () => {
    // Catches accepting invalid files until send or exceeding the advertised count/byte limits.
    const draft = createDraft({ limits: { maxFiles: 2, maxImageBytes: 20, maxDataBytes: 20, maxTotalBytes: 25 } });
    assert.equal(draft.stageFiles([new File([], "empty.csv"), new File(["x"], "run.exe"), new File(["x".repeat(21)], "large.png", { type: "image/png" })]).added.length, 0);
    assert.equal(draft.stageFiles([data("one.csv"), data("two.csv")]).added.length, 2);
    assert.equal(draft.stageFiles([data("three.csv")]).added.length, 0);
    assert.equal(draft.getState().items.length, 2);
    draft.dispose();
  });

  it("allows images after sample splitting while preventing new data attachments", () => {
    // Catches blocking all attachments after split, or allowing new raw files past isolation.
    const draft = createDraft();
    const result = draft.stageFiles([data(), image()], { splitLocked: true });
    assert.equal(result.added.length, 1);
    assert.equal(draft.getState().items[0].kind, "image");
    assert.match(result.errors.join(" "), /切分/);
    draft.dispose();
  });

  it("blocks a cached data attachment if the project was split between upload and retry", async () => {
    // Catches using an earlier successful raw-file upload to evade the later project isolation gate.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    draft.stageFiles([data()]);
    await assert.rejects(draft.send({ model: textModel, ...service, submit: async () => { throw new Error("chat unavailable"); } }), /chat unavailable/);
    assert.match(draft.validate(textModel, { splitLocked: true }), /切分/);
    await assert.rejects(draft.send({ model: textModel, splitLocked: true, ...service }), /切分/);
    assert.equal(service.uploads.length, 1);
    assert.equal(service.messages.length, 0);
    assert.equal(draft.getState().items.length, 1);
    draft.dispose();
  });
});

class NoticeElement extends EventTarget {
  readonly tagName: string;
  className = "";
  children: NoticeElement[] = [];
  value = "";
  hidden = false;
  disabled = false;
  style: Record<string, string> = {};
  scrollHeight = 48;
  scrollTop = 0;
  focused = false;
  private ownText = "";
  private attributes = new Map<string, string>();
  classList = {
    add: (...names: string[]) => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), ...names])].join(" "); },
    remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter((name) => !names.includes(name)).join(" "); },
    toggle: (name: string, force?: boolean) => {
      const active = force ?? !this.className.split(/\s+/).includes(name);
      if (active) this.classList.add(name); else this.classList.remove(name);
      return active;
    },
  };
  constructor(tagName: string) { super(); this.tagName = tagName.toUpperCase(); }
  get textContent(): string { return this.ownText + this.children.map((child) => child.textContent).join(""); }
  set textContent(value: string) { this.ownText = value; this.children = []; }
  append(...children: NoticeElement[]) { this.children.push(...children); }
  appendChild(child: NoticeElement) { this.append(child); return child; }
  replaceChildren(...children: NoticeElement[]) { this.ownText = ""; this.children = children; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); if (name === "class") this.className = value; }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  querySelectorAll(selector: string): NoticeElement[] {
    const matches = (child: NoticeElement) => selector.startsWith(".")
      ? selector.slice(1).split(".").every((name) => child.className.split(/\s+/).includes(name))
      : child.tagName === selector.toUpperCase();
    return this.children.flatMap((child) => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  set innerHTML(markup: string) {
    this.replaceChildren();
    const stack: NoticeElement[] = [this];
    for (const token of markup.matchAll(/<\/?([a-z][\w-]*)\b([^>]*)>|([^<]+)/gi)) {
      if (token[3]) { stack.at(-1)!.ownText += token[3]; continue; }
      if (token[0].startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
      const child = new NoticeElement(token[1]!);
      for (const attribute of token[2]!.matchAll(/([\w-]+)="([^"]*)"/g)) child.setAttribute(attribute[1]!, attribute[2]!);
      stack.at(-1)!.appendChild(child);
      if (!token[0].endsWith("/>") && !["IMG", "INPUT", "BR", "HR"].includes(child.tagName)) stack.push(child);
    }
  }
  focus() { this.focused = true; }
  click() { this.dispatchEvent(new Event("click")); }
}

const noticeDocument = { createElement: (tagName: string) => new NoticeElement(tagName) };

function modelFailureNotice(options: Record<string, any>) {
  assert.equal(typeof browser.RiskMindChatAttachments.createModelErrorNotice, "function", "visible model failure and retry behavior is not implemented");
  return browser.RiskMindChatAttachments.createModelErrorNotice({ document: noticeDocument, ...options }) as NoticeElement;
}

describe("saved chat message retry", () => {
  it("restores saved image and data IDs for preview and sends them without another upload", async () => {
    // Catches re-uploading already persisted attachments or losing their server preview URL on retry.
    const draft = createDraft();
    const service = network();
    draft.selectCase("case-a");
    restoreMessage(draft, savedMessage());
    assert.equal(draft.getState().text, "看这张图并分析数据");
    assert.equal(draft.getState().items[0].previewUrl, "/api/v2/cases/case-a/attachments/saved-image");
    assert.equal(draft.getState().items[0].savedCaseId, "case-a");
    await draft.send({ model: imageModel, ...service });
    assert.equal(service.uploads.length, 0);
    assert.deepEqual(JSON.parse(JSON.stringify(service.messages)), [{ caseId: "case-a", payload: { message: "看这张图并分析数据", attachmentIds: ["saved-image", "saved-data"], provider: "test", modelId: "vision" } }]);
    draft.dispose();
  });

  it("merges retry text and attachments into an existing draft without overwriting or duplicating them", () => {
    // Catches discarding newer draft content or adding the same retry attachments repeatedly.
    const draft = createDraft();
    draft.selectCase("case-a");
    draft.setText("新的问题");
    draft.stageFiles([data("new.csv")]);
    restoreMessage(draft, savedMessage());
    restoreMessage(draft, savedMessage());
    assert.equal(draft.getState().text, "看这张图并分析数据\n\n新的问题");
    assert.deepEqual(JSON.parse(JSON.stringify(draft.getState().items.map((item: any) => item.name))), ["new.csv", "截图.png", "企业.csv"]);
    draft.dispose();
  });

  it("keeps the existing draft intact when retry attachments would exceed its limit", () => {
    // Catches partially restoring a message and silently dropping attachments when the draft is full.
    const draft = createDraft({ limits: { maxFiles: 2 } });
    draft.selectCase("case-a");
    draft.setText("新的问题");
    draft.stageFiles([data("new.csv")]);
    const restored = restoreMessage(draft, savedMessage());
    assert.equal(restored.added.length, 0);
    assert.match(restored.errors.join(" "), /附件/);
    assert.equal(draft.getState().text, "新的问题");
    assert.equal(draft.getState().items.length, 1);
    assert.equal(draft.getState().items[0].name, "new.csv");
    draft.dispose();
  });

  it("rejects retry references from another project without changing the active draft", () => {
    // Catches restoring a previous project's attachment IDs into the deliberately selected project.
    const draft = createDraft();
    draft.selectCase("case-b");
    draft.setText("B 的问题");
    assert.throws(() => restoreMessage(draft, savedMessage("case-a")), /原项目/);
    assert.equal(draft.getState().text, "B 的问题");
    assert.equal(draft.getState().items.length, 0);
    draft.dispose();
  });

  it("preserves restored attachments added while another send is awaiting acceptance", async () => {
    // Catches an earlier send completion clearing attachments restored for a later retry.
    const draft = createDraft();
    const service = network();
    const acceptance = deferred<{ accepted: boolean; streaming: boolean }>();
    draft.selectCase("case-a");
    draft.setText("正在发送的问题");
    draft.stageFiles([data("new.csv")]);
    const send = draft.send({ model: textModel, ...service, submit: async () => acceptance.promise });
    restoreMessage(draft, savedMessage());
    acceptance.resolve({ accepted: true, streaming: true });
    await send;
    assert.equal(draft.getState().text, "看这张图并分析数据\n\n正在发送的问题");
    assert.deepEqual(JSON.parse(JSON.stringify(draft.getState().items.map((item: any) => item.saved.id))), ["saved-image", "saved-data"]);
    draft.dispose();
  });

  it("displays the provider failure and restores its preceding user message when Retry is clicked", () => {
    // Catches hiding an empty assistant response's error or wiring Retry to the wrong message.
    const draft = createDraft();
    draft.selectCase("case-a");
    const notice = modelFailureNotice({ errorMessage: "403 Request not allowed", retryMessage: savedMessage(), onRetry: (message: ReturnType<typeof savedMessage>) => restoreMessage(draft, message) });
    assert.match(notice.textContent, /403 Request not allowed/);
    const retry = notice.children.find((child) => child.tagName === "BUTTON");
    assert.ok(retry);
    assert.equal(retry.textContent, "重试");
    retry.click();
    assert.equal(draft.getState().text, "看这张图并分析数据");
    assert.equal(draft.getState().items[0].saved.id, "saved-image");
    draft.dispose();
  });

  it("displays a failure without offering a retry when no preceding user message is available", () => {
    // Catches fabricating a retry prompt for an error that has no corresponding user message.
    const notice = modelFailureNotice({ errorMessage: "Model response failed" });
    assert.match(notice.textContent, /Model response failed/);
    assert.equal(notice.children.some((child) => child.tagName === "BUTTON"), false);
  });
});

class SseSource extends EventTarget {
  constructor(readonly url: string) { super(); }
  close() {}
  emit(type: string, payload: Record<string, any>) {
    const event = new Event(type);
    Object.defineProperty(event, "data", { value: JSON.stringify(payload) });
    this.dispatchEvent(event);
  }
}

function appSseBoundary() {
  const elements = new Map<string, NoticeElement>();
  const document = {
    createElement: (tagName: string) => new NoticeElement(tagName),
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, new NoticeElement(id === "chatInput" ? "textarea" : "div"));
      return elements.get(id)!;
    },
    querySelectorAll: () => [],
  };
  const appPath = fileURLToPath(new URL("../../server/web/app.js", import.meta.url));
  // Replace only page bootstrapping; execute the real renderer, SSE registration and Retry click handler.
  const appSource = readFileSync(appPath, "utf8").replace(/  init\(\);\s*\}\)\(\);\s*$/, "  globalThis.sseTestApp = { state, attachmentDraft, userMessageNode, renderChatTranscript, connectSse };\n})();");
  const sandbox: Record<string, any> = { URL, File, Blob, FormData, Event, console, document, EventSource: SseSource };
  sandbox.window = sandbox;
  runInNewContext(readFileSync(sourcePath, "utf8"), sandbox, { filename: sourcePath });
  const interactionsPath = fileURLToPath(new URL("../../server/web/agent-interactions.js", import.meta.url));
  runInNewContext(readFileSync(interactionsPath, "utf8"), sandbox, { filename: interactionsPath });
  runInNewContext(appSource, sandbox, { filename: appPath });
  const app = sandbox.sseTestApp;
  assert.ok(app, "app.js bootstrap must expose the actual SSE entry point for this test");
  app.state.activeCaseId = "case-a";
  app.state.streaming = true;
  app.state.models = [imageModel];
  document.getElementById("modelSelect").value = "test/vision";
  app.attachmentDraft.selectCase("case-a");
  const executedMessage = { ...savedMessage(), text: "分析图片 A", attachments: [savedMessage().attachments[0]!] };
  app.state.conversation = { messages: [{ role: "user", text: executedMessage.text, attachments: executedMessage.attachments }] };
  app.renderChatTranscript();
  app.connectSse("case-a");
  const inner = document.getElementById("chatStream").querySelector(".conversation-inner")!;
  // beforeSubmit renders B optimistically while the SDK has queued it behind the still-running A.
  inner.appendChild(app.userMessageNode("补充消息 B", []));
  return { draft: app.attachmentDraft, input: document.getElementById("chatInput"), inner, executedMessage, source: app.state.sse as SseSource };
}

describe("live app SSE message retry", () => {
  it("restores the executed image request from the server payload even when a newer optimistic message is queued", () => {
    // Catches selecting B from the DOM when the failing model response belongs to A.
    const ui = appSseBoundary();
    try {
      ui.source.emit("error", { message: "fixture: A response failed", retryMessage: ui.executedMessage });
      const row = ui.inner.querySelector(".model-error-row");
      assert.ok(row);
      assert.match(row.textContent, /fixture: A response failed/);
      const retry = row.querySelector("button");
      assert.ok(retry);
      retry.click();
      assert.equal(ui.draft.getState().text, "分析图片 A");
      assert.equal(ui.input.value, "分析图片 A");
      assert.equal(ui.input.focused, true);
      assert.deepEqual(JSON.parse(JSON.stringify(ui.draft.getState().items.map((item: any) => item.saved.id))), ["saved-image"]);
      assert.equal(ui.draft.getState().items[0].previewUrl, ui.executedMessage.attachments[0]!.url);
    } finally { ui.draft.dispose(); }
  });

  it("shows generic, foreign-project and malformed errors without guessing a retry source from queued messages", () => {
    // Catches fabricating a retry action when the server has not identified a valid executed message.
    const valid = savedMessage();
    const invalidSources = [
      undefined, null, savedMessage("case-b"),
      { ...valid, text: 42 },
      { ...valid, attachments: {} },
      { ...valid, attachments: [{ ...valid.attachments[0], id: "" }] },
      { ...valid, attachments: [{ ...valid.attachments[0], url: null }] },
      { ...valid, attachments: [{ ...valid.attachments[0], size: "10" }] },
      { ...valid, text: "", attachments: [] },
    ];
    for (const retryMessage of invalidSources) {
      const ui = appSseBoundary();
      try {
        ui.source.emit("error", { message: "fixture: model unavailable", retryMessage });
        const row = ui.inner.querySelector(".model-error-row");
        assert.ok(row);
        assert.match(row.textContent, /fixture: model unavailable/);
        assert.equal(row.querySelector("button"), null, "invalid source must not offer to restore the optimistic B message");
        assert.equal(ui.draft.getState().text, "");
        assert.equal(ui.draft.getState().items.length, 0);
      } finally { ui.draft.dispose(); }
    }
  });

  it("allows explicit text-only and attachment-only executed messages to be restored", () => {
    // Catches stricter SSE validation accidentally removing valid retries with no attachments or no caption.
    const message = savedMessage();
    const sources = [
      { ...message, text: "分析文字 A", attachments: [] },
      { ...message, text: "", attachments: [message.attachments[0]!] },
    ];
    for (const retryMessage of sources) {
      const ui = appSseBoundary();
      try {
        ui.source.emit("error", { message: "fixture: response failed", retryMessage });
        const retry = ui.inner.querySelector(".model-error-row")?.querySelector("button");
        assert.ok(retry);
        retry.click();
        assert.equal(ui.draft.getState().text, retryMessage.text);
        assert.deepEqual(JSON.parse(JSON.stringify(ui.draft.getState().items.map((item: any) => item.saved.id))), retryMessage.attachments.map((attachment) => attachment.id));
      } finally { ui.draft.dispose(); }
    }
  });

  it("deduplicates equivalent deserialized error payloads by their message content", () => {
    // Catches comparing independently parsed retry objects by reference instead of their stable content.
    const ui = appSseBoundary();
    try {
      ui.source.emit("error", { message: "fixture: A response failed", retryMessage: ui.executedMessage });
      const reorderedAttachment = Object.fromEntries(Object.entries(ui.executedMessage.attachments[0]!).reverse());
      ui.source.emit("error", { retryMessage: { attachments: [reorderedAttachment], text: ui.executedMessage.text, caseId: "case-a" }, message: "fixture: A response failed" });
      assert.equal(ui.inner.querySelectorAll(".model-error-row").length, 1);
    } finally { ui.draft.dispose(); }
  });

  it("keeps separate failures for different executed messages even when their provider error text matches", () => {
    // Catches collapsing distinct failing requests because both are incorrectly linked to the same optimistic B.
    const ui = appSseBoundary();
    try {
      ui.source.emit("error", { message: "fixture: response failed", retryMessage: ui.executedMessage });
      ui.source.emit("error", { message: "fixture: response failed", retryMessage: { ...ui.executedMessage, text: "分析图片 C" } });
      const rows = ui.inner.querySelectorAll(".model-error-row");
      assert.equal(rows.length, 2);
      rows[1]!.querySelector("button")!.click();
      assert.equal(ui.draft.getState().text, "分析图片 C");
    } finally { ui.draft.dispose(); }
  });

  it("keeps separate failures when matching captions refer to different saved images", () => {
    // Catches deduplicating by caption alone and losing the saved image of the second failing request.
    const ui = appSseBoundary();
    try {
      ui.source.emit("error", { message: "fixture: response failed", retryMessage: ui.executedMessage });
      const attachment = { ...ui.executedMessage.attachments[0]!, id: "image-c", url: "/api/v2/cases/case-a/attachments/image-c" };
      ui.source.emit("error", { message: "fixture: response failed", retryMessage: { ...ui.executedMessage, attachments: [attachment] } });
      const rows = ui.inner.querySelectorAll(".model-error-row");
      assert.equal(rows.length, 2);
      rows[1]!.querySelector("button")!.click();
      assert.equal(ui.draft.getState().items[0].saved.id, "image-c");
    } finally { ui.draft.dispose(); }
  });
});

class ComposerInput extends EventTarget {
  value = "";
  files: File[] = [];
  selectionStart = 0;
  selectionEnd = 0;
  setRangeText(text: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + text + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + text.length;
  }
}

function fileEvent(type: string, fields: Record<string, any>) {
  const event = new Event(type, { cancelable: true });
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value });
  return event;
}

function composerBoundary(draft: any) {
  assert.equal(typeof browser.RiskMindChatAttachments.bindFileInputs, "function", "file-picker, clipboard and drop behavior is not implemented");
  const input = new ComposerInput();
  const fileInput = new ComposerInput();
  const dropZone = new EventTarget();
  const document = new EventTarget();
  const dragStates: boolean[] = [];
  input.addEventListener("input", () => draft.setText(input.value));
  const dispose = browser.RiskMindChatAttachments.bindFileInputs({
    input,
    fileInput,
    dropZone,
    document,
    onFiles: (files: File[]) => draft.stageFiles(files),
    onDragActive: (active: boolean) => dragStates.push(active),
  });
  return { input, fileInput, dropZone, document, dragStates, dispose };
}

describe("chat attachment file sources", () => {
  it("stages picker files and resets the picker so the same filename can be chosen again", () => {
    // Catches a chooser change that never reaches the draft or stays stuck on its previous selection.
    const draft = createDraft();
    const ui = composerBoundary(draft);
    ui.fileInput.files = [data()];
    ui.fileInput.value = "C:\\fakepath\\企业.csv";
    ui.fileInput.dispatchEvent(new Event("change"));
    assert.equal(draft.getState().items[0].name, "企业.csv");
    assert.equal(ui.fileInput.value, "");
    ui.dispose();
    draft.dispose();
  });

  it("stages a file dropped over chat and clears its drag affordance", () => {
    // Catches lost drop files and overlays left open after a successful drop.
    const draft = createDraft();
    const ui = composerBoundary(draft);
    const transfer = { types: ["Files"], files: [image()], dropEffect: "none" };
    ui.dropZone.dispatchEvent(fileEvent("dragenter", { dataTransfer: transfer }));
    const drop = fileEvent("drop", { dataTransfer: transfer });
    ui.dropZone.dispatchEvent(drop);
    assert.equal(drop.defaultPrevented, true);
    assert.equal(draft.getState().items[0].name, "截图.png");
    assert.deepEqual(ui.dragStates, [true, false]);
    ui.dispose();
    draft.dispose();
  });

  it("prevents dropped files outside chat from navigating away without attaching them to the draft", () => {
    // Catches the browser opening a dropped file and discarding the workspace.
    const draft = createDraft();
    const ui = composerBoundary(draft);
    const drop = fileEvent("drop", { dataTransfer: { types: ["Files"], files: [data()] } });
    ui.document.dispatchEvent(drop);
    assert.equal(drop.defaultPrevented, true);
    assert.equal(draft.getState().items.length, 0);
    ui.dispose();
    draft.dispose();
  });

  it("pastes screenshots and accompanying clipboard text at the selection without duplicating text", () => {
    // Catches swallowing accompanying text or allowing the browser's default paste to insert it twice.
    const draft = createDraft();
    const ui = composerBoundary(draft);
    ui.input.value = "请看：末尾";
    ui.input.selectionStart = 3;
    ui.input.selectionEnd = 3;
    const paste = fileEvent("paste", { clipboardData: {
      items: [{ kind: "file", type: "image/png", getAsFile: () => image() }],
      files: [],
      getData: (type: string) => type === "text/plain" ? "截图文字" : "",
    } });
    ui.input.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    assert.equal(draft.getState().items[0].kind, "image");
    assert.equal(draft.getState().text, "请看：截图文字末尾");
    const plainPaste = fileEvent("paste", { clipboardData: { items: [], files: [], getData: () => "普通文本" } });
    ui.input.dispatchEvent(plainPaste);
    assert.equal(plainPaste.defaultPrevented, false);
    ui.dispose();
    draft.dispose();
  });
});
