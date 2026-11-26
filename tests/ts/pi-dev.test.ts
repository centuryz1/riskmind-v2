import assert from "node:assert/strict";
import { fork, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { classifyDevChange, createDevSupervisor } from "../../scripts/dev-runtime.ts";
import { createInteractionFixture, type InteractionFixture } from "./helpers/interaction-fixture.ts";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}
async function until(predicate: () => boolean | Promise<boolean>, description: string, timeout = 4_000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${description}`);
    await delay(10);
  }
}

test("changes rebuild serially before restarting", { timeout: 12_000 }, async t => {
  const events: string[] = [];
  let builds = 0, maxConcurrentBuilds = 0;
  let nextBuild: ReturnType<typeof gate> | undefined;
  const supervisor = createDevSupervisor({ debounceMs: 5,
    build: async () => {
      events.push("build"); maxConcurrentBuilds = Math.max(maxConcurrentBuilds, ++builds);
      const pending = nextBuild; nextBuild = undefined;
      if (pending) await pending.promise;
      builds--;
    },
    start: async () => { events.push("start"); return { stop: async () => { events.push("stop"); } }; },
    onError: error => { throw error; },
  });
  t.after(() => supervisor.close());
  await supervisor.start();
  events.length = 0;
  supervisor.changed("pi"); supervisor.changed("pi"); supervisor.changed("app");
  await until(() => events.at(-1) === "start", "first rebuilt service");
  assert.deepEqual(events, ["stop", "build", "start"]);
  events.length = 0;
  const pending = gate(); nextBuild = pending;
  supervisor.changed("pi");
  await until(() => builds === 1, "blocked build");
  supervisor.changed("pi"); supervisor.changed("pi");
  pending.open();
  await until(() => events.at(-1) === "start", "latest source service");
  assert.deepEqual(events, ["stop", "build", "build", "start"]);
  assert.equal(maxConcurrentBuilds, 1);
});

test("failed builds wait for a correction without restarting", { timeout: 12_000 }, async t => {
  const events: string[] = [], errors: unknown[] = [];
  let fail = false;
  const supervisor = createDevSupervisor({ debounceMs: 5,
    build: async () => { events.push("build"); if (fail) throw new Error("compiler rejected source"); },
    start: async () => { events.push("start"); return { stop: async () => { events.push("stop"); } }; },
    onError: error => errors.push(error),
  });
  t.after(() => supervisor.close());
  await supervisor.start(); events.length = 0;
  fail = true; supervisor.changed("pi");
  await until(() => errors.length === 1, "compiler failure");
  assert.deepEqual(events, ["stop", "build"]);
  supervisor.changed("app");
  await until(() => errors.length === 2, "app change attempting required rebuild");
  assert.deepEqual(events, ["stop", "build", "build"]);
  fail = false; supervisor.changed("pi");
  await until(() => events.at(-1) === "start", "corrected source");
  assert.deepEqual(events, ["stop", "build", "build", "build", "start"]);
});

test("closing prevents later starts", { timeout: 12_000 }, async () => {
  const events: string[] = [];
  let block: ReturnType<typeof gate> | undefined;
  const supervisor = createDevSupervisor({ debounceMs: 5,
    build: async () => { events.push("build"); if (block) await block.promise; },
    start: async () => { events.push("start"); return { stop: async () => { events.push("stop"); } }; },
    onError: error => { throw error; },
  });
  await supervisor.start(); events.length = 0;
  block = gate(); supervisor.changed("pi");
  await until(() => events.at(-1) === "build", "in-flight build");
  const closed = supervisor.close();
  supervisor.changed("pi"); supervisor.changed("app");
  block.open(); await closed;
  assert.deepEqual(events, ["stop", "build"]);
  await supervisor.start();
  assert.deepEqual(events, ["stop", "build"]);
});

test("dev change classification excludes generated paths", () => {
  const cases: [string, "pi" | "app" | "ignore"][] = [
    ["pi/packages/agent/src/agent.ts", "pi"], ["pi\\packages\\ai\\src\\providers\\data\\deepseek.json", "pi"],
    ["pi/packages/coding-agent/src/modes/interactive/theme/dark.json", "pi"], ["pi/packages/ai/scripts/model-data.ts", "pi"],
    ["pi/packages/ai/package.json", "pi"], ["pi/tsconfig.base.json", "pi"], ["pi/scripts/package-files.mjs", "pi"],
    ["scripts/build-pi.ts", "pi"], ["package-lock.json", "pi"], ["tsconfig.json", "pi"],
    ["server/web/app.js", "app"], ["extensions/pi-plugins/index.ts", "app"], ["python_worker/project_kernel.py", "app"],
    ["pi/packages/ai/dist/index.js", "ignore"], ["pi/packages/ai/node_modules/a/index.js", "ignore"],
    ["node_modules/@earendil-works/pi-ai/src/index.ts", "ignore"], [".superpowers/sdd/run.log", "ignore"],
    [".interaction-test-owned/workbench/log.json", "ignore"], ["workbench/project/scratch/run.json", "ignore"],
    ["pi/packages/ai/.artifacts/catalog.json", "ignore"], ["pi/packages/ai/test/models.test.ts", "ignore"], ["README.md", "ignore"],
  ];
  for (const [filename, expected] of cases) assert.equal(classifyDevChange(filename), expected, filename);
});

test("dev ignores directory metadata while observing source edits deletions and moves", async t => {
  const fixture = await createInteractionFixture();
  t.after(() => fixture.close());
  const root = path.join(fixture.root, "watched source");
  const directory = "pi/packages/agent/src";
  fs.mkdirSync(path.join(root, directory), { recursive: true });
  const source = `${directory}/index.ts`;
  fs.writeFileSync(path.join(root, source), "export const value = 1;\n");
  const classify = (filename: string, eventType: fs.WatchEventType) => classifyDevChange(filename, { root, eventType });
  assert.equal(classify(directory, "change"), "ignore");
  fs.writeFileSync(path.join(root, source), "export const value = 2;\n");
  assert.equal(classify(source, "change"), "pi");
  fs.unlinkSync(path.join(root, source));
  assert.equal(classify(source, "rename"), "pi");
  assert.equal(classify(source, "change"), "pi");
  fs.renameSync(path.join(root, directory), path.join(root, `${directory}-moved`));
  assert.equal(classify(directory, "rename"), "pi");
  assert.equal(classify(`${directory}-moved`, "rename"), "pi");
  fs.writeFileSync(path.join(root, "package.json"), '{"private":true}\n');
  assert.equal(classify("package.json", "change"), "pi");
  fs.mkdirSync(path.join(root, "server/web"), { recursive: true });
  fs.writeFileSync(path.join(root, "server/web/app.js"), "export {};\n");
  assert.equal(classify("server/web", "change"), "ignore");
  assert.equal(classify("server/web/app.js", "change"), "app");
  assert.equal(classify("pi/packages/agent/dist/index.js", "rename"), "ignore");
});

function exitOf(child: ChildProcess, timeout = 12_000): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.off("exit", finished); reject(new Error(`Owned dev process ${child.pid} failed to close`)); }, timeout);
    const finished = (code: number | null) => { clearTimeout(timer); resolve(code); };
    child.once("exit", finished);
  });
}

async function launchDev(t: TestContext, fixture: InteractionFixture, entry = path.join(repoRoot, "server/dev-entry.ts")) {
  let stderr = "";
  const child = fork(entry, [], { cwd: repoRoot, execArgv: ["--import", "tsx"],
    stdio: ["ignore", "pipe", "pipe", "ipc"], windowsHide: true,
    env: { ...process.env, RISKMIND_V2_WORKBENCH: path.join(fixture.root, "dev workbench"), RISKMIND_V2_PORT: "0", RISKMIND_V2_HOST: "127.0.0.1",
      PI_CODING_AGENT_DIR: fixture.config.agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
  });
  child.stdout?.resume(); child.stderr?.on("data", chunk => { stderr += chunk.toString(); });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stopped = exitOf(child);
      if (child.connected) child.send({ type: "riskmind.dev.stop" });
      await stopped;
    }
  });
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Dev process never became ready: ${stderr}`)), 12_000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Dev exited before ready (${code}): ${stderr}`)); });
    child.on("message", message => {
      const data = message as { type?: string; url?: string };
      if (data.type === "riskmind.dev.ready" && data.url) { clearTimeout(timer); resolve(data.url); }
    });
  });
  return { child, url, stderr: () => stderr };
}

async function portIsFree(url: string) {
  const port = Number(new URL(url).port);
  return new Promise<boolean>(resolve => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

test("dev IPC shutdown releases the server and Python worker", { timeout: 40_000 }, async t => {
  const fixture = await createInteractionFixture();
  const dev = await launchDev(t, fixture);
  const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { windowsHide: true, stdio: "ignore" });
  t.after(async () => {
    sentinel.kill(); await exitOf(sentinel);
    await fixture.close();
  });
  const caseId = "dev-python-probe";
  fixture.scripts.set(caseId, { step: 0, script: (_body, step) => step === 0
    ? { tools: [{ name: "python_exec", args: { code: "import os\nprint('DEV_WORKER_PID=' + str(os.getpid()))", label: "进程生命周期验证" } }] }
    : { text: "Python completed." } });
  const created = await fetch(`${dev.url}api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId, goal: "独立开发生命周期测试" }) });
  assert.equal(created.status, 201, await created.text());
  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await fetch(`${dev.url}api/v2/cases/${caseId}/events`, { signal: controller.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  const settled = (async () => {
    let received = "";
    while (!received.includes("event: agent_settled")) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false, "SSE closed before the real Python run settled");
      received += Buffer.from(chunk.value!).toString();
    }
  })();
  const sent = await fetch(`${dev.url}api/v2/cases/${caseId}/chat`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "运行 Python 并确认完成。" }) });
  assert.equal(sent.status, 200, await sent.text());
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([settled, new Promise<never>((_resolve, reject) => {
      settleTimer = setTimeout(() => reject(new Error("Python run did not settle")), 15_000);
    })]);
  } finally { clearTimeout(settleTimer); }
  const view = await (await fetch(`${dev.url}api/v2/cases/${caseId}`)).json();
  const tool = view.conversation.messages.find((message: any) => message.role === "toolResult" && message.toolResult?.toolName === "python_exec");
  assert.ok(tool && !tool.toolResult.isError, JSON.stringify(view.conversation.messages));
  const match = tool.text.match(/DEV_WORKER_PID=(\d+)/);
  assert.ok(match, tool.text);
  const pid = Number(match[1]);
  process.kill(pid, 0);
  try {
    const exited = exitOf(dev.child, 4_000);
    dev.child.send({ type: "riskmind.dev.stop" });
    dev.child.send({ type: "riskmind.dev.stop" });
    assert.equal(await exited, 0, dev.stderr());
    while (!(await reader.read()).done) { /* Drain buffered events until server EOF. */ }
  } finally { controller.abort(); }
  await until(() => portIsFree(dev.url), "released HTTP port");
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "released Python worker");
  assert.ok(sentinel.pid); process.kill(sentinel.pid, 0);
  assert.ok(fs.existsSync(path.join(fixture.root, "dev workbench", caseId, "scratch/sessions")));
});

test("parent disconnect closes the dev server", { timeout: 25_000 }, async t => {
  const fixture = await createInteractionFixture();
  const dev = await launchDev(t, fixture);
  t.after(() => fixture.close());
  const caseId = "dev-disconnect-sse";
  const created = await fetch(`${dev.url}api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId, goal: "事件流关闭验证" }) });
  assert.equal(created.status, 201, await created.text());
  const controller = new AbortController();
  const stream = await fetch(`${dev.url}api/v2/cases/${caseId}/events`, { signal: controller.signal });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  assert.equal((await reader.read()).done, false);
  try {
    const exited = exitOf(dev.child, 4_000);
    dev.child.disconnect();
    assert.equal(await exited, 0, dev.stderr());
    while (!(await reader.read()).done) { /* Server closes the active SSE connection. */ }
  } finally { controller.abort(); }
  await until(() => portIsFree(dev.url), "port released after parent disconnect");
});

test("shutdown drains a session being initialized", { timeout: 20_000 }, async t => {
  const fixture = await createInteractionFixture();
  t.after(() => fixture.close());
  const caseId = await fixture.createCase();
  const pending = fixture.app.sessionHost.ensureSession(caseId);
  const disposed = fixture.app.sessionHost.disposeAll();
  await pending;
  await disposed;
  await assert.rejects(fixture.app.sessionHost.sendChat(caseId, "关闭后不能启动新的 Agent。"), /clos|dispos|stop/i);
});

function messageOf(child: ChildProcess, type: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { child.off("message", received); reject(new Error(`Missing dev probe event: ${type}`)); }, 12_000);
    const received = (message: unknown) => {
      if ((message as { type?: string }).type === type) { clearTimeout(timer); child.off("message", received); resolve(); }
    };
    child.on("message", received);
  });
}

test("SSE disconnect during initialization leaves no shutdown heartbeat", { timeout: 30_000 }, async t => {
  const fixture = await createInteractionFixture();
  t.after(() => fixture.close());
  const entry = path.join(fixture.root, "dev-initialization-probe.mjs");
  // Delay only the result of real initialization, then run the actual dev entry.
  // Observing the real response close makes the early-disconnect order deterministic.
  fs.writeFileSync(entry, `import {SessionHost} from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "server/session-host.ts")).href)};
const originalEnsure = SessionHost.prototype.ensureSession;
let release;
const gate = new Promise(resolve => { release = resolve; });
SessionHost.prototype.ensureSession = async function(caseId) {
  const pending = originalEnsure.call(this, caseId);
  process.send({type:"probe.ensure.entered"});
  const managed = await pending;
  await gate;
  return managed;
};
const originalSubscribe = SessionHost.prototype.subscribeSse;
SessionHost.prototype.subscribeSse = async function(caseId, res) {
  res.once("close", () => process.send({type:"probe.response.closed"}));
  await originalSubscribe.call(this, caseId, res);
  process.send({type:"probe.subscribe.finished"});
};
process.on("message", message => { if (message.type === "probe.release") release(); });
await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "server/dev-entry.ts")).href)});
`);
  const dev = await launchDev(t, fixture, entry);
  const controller = new AbortController();
  try {
    const caseId = "dev-early-sse-disconnect";
    const created = await fetch(`${dev.url}api/v2/cases`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId, goal: "初始化断连生命周期验证" }) });
    assert.equal(created.status, 201, await created.text());
    const entered = messageOf(dev.child, "probe.ensure.entered");
    const closed = messageOf(dev.child, "probe.response.closed");
    const request = fetch(`${dev.url}api/v2/cases/${caseId}/events`, { signal: controller.signal });
    const aborted = assert.rejects(request, /abort/i);
    await entered;
    controller.abort();
    await aborted;
    await closed;
    const subscribed = messageOf(dev.child, "probe.subscribe.finished");
    dev.child.send({ type: "probe.release" });
    await subscribed;
    const exited = exitOf(dev.child, 4_000);
    dev.child.send({ type: "riskmind.dev.stop" });
    assert.equal(await exited, 0, dev.stderr());
    await until(() => portIsFree(dev.url), "released early-disconnect port");
  } finally {
    controller.abort();
    if (dev.child.exitCode === null && dev.child.signalCode === null) {
      const exited = exitOf(dev.child);
      dev.child.kill();
      await exited;
    }
  }
});
