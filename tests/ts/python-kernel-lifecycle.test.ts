import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { KernelManager } from "../../extensions/agent-workspace/python-kernel-client.ts";
import { loadAppConfig } from "../../server/config.ts";

const config = loadAppConfig();

function ownedChildren(root: string): ChildProcess[] {
  return (process as any)._getActiveHandles().filter((handle: any) =>
    handle instanceof ChildProcess && handle.spawnargs.includes("--case-root") &&
    handle.spawnargs[handle.spawnargs.indexOf("--case-root") + 1] === root
  );
}

async function within<T>(operation: Promise<T>, milliseconds: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer!); }
}

function delayedKernel(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-kernel-lifecycle-"));
  const worker = path.join(root, "delayed-worker.py");
  // Delay only bootstrap; after release, execute the real project worker.
  fs.writeFileSync(worker, [
    "import os, pathlib, runpy, sys, time",
    "root = pathlib.Path(sys.argv[sys.argv.index('--case-root') + 1])",
    "(root / 'bootstrap.pid').write_text(str(os.getpid()))",
    "while not (root / 'allow-ready').exists(): time.sleep(0.01)",
    `sys.path.insert(0, ${JSON.stringify(path.dirname(config.workerScriptPath))})`,
    `runpy.run_path(${JSON.stringify(config.workerScriptPath)}, run_name='__main__')`,
  ].join("\n"));
  const manager = new KernelManager(config.pythonExe, worker);
  t.after(async () => {
    const children = ownedChildren(root);
    const closed = children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() :
      new Promise<void>(resolve => child.once("close", () => resolve())));
    await manager.disposeAll();
    for (const child of children) if (!child.killed) child.kill("SIGKILL");
    await within(Promise.all(closed), 5_000, "Owned test kernel did not close");
    const actual = fs.realpathSync(root);
    assert.equal(path.dirname(actual), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(actual).startsWith("riskmind-kernel-lifecycle-"));
    fs.rmSync(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  });
  return {
    root, manager, kernel: manager.get(root),
    async started() {
      const deadline = Date.now() + 5_000;
      while (!fs.existsSync(path.join(root, "bootstrap.pid"))) {
        if (Date.now() >= deadline) throw new Error("Controlled Python bootstrap did not start");
        await delay(10);
      }
    },
    release() { fs.writeFileSync(path.join(root, "allow-ready"), "ready"); },
  };
}

for (const stop of ["abort", "timeout"] as const) {
  test(`Python ${stop} stops a cold bootstrap and permits immediate continuation`, { timeout: 20_000 }, async t => {
    const fixture = delayedKernel(t);
    const controller = new AbortController();
    const running = fixture.kernel.exec("40 + 2", "cold start", stop === "timeout" ? 200 : 10_000, controller.signal);
    // Observe rejection immediately, including when the deadline precedes the PID marker.
    void running.catch(() => {});
    if (stop === "abort") { await fixture.started(); controller.abort(); }
    await assert.rejects(within(running, 2_000, "Kernel request remained pending during cold start"), stop === "abort" ? /aborted/ : /timed out/);
    assert.equal(fixture.kernel.isRunning(), false);
    fixture.release();
    const result = await fixture.kernel.exec("40 + 2", "continuation", 10_000);
    assert.equal(result.ok, true, result.error || "");
    assert.equal(result.result, "42");
  });
}

test("disposing Python kernels waits for process and stdio closure", { timeout: 20_000 }, async t => {
  const fixture = delayedKernel(t);
  fixture.release();
  assert.equal((await fixture.kernel.exec("40 + 2", "ready", 10_000)).result, "42");
  const [child] = ownedChildren(fixture.root);
  assert.ok(child);
  let closed = false;
  child.once("close", () => { closed = true; });
  await fixture.manager.disposeAll();
  assert.equal(closed, true, "disposeAll returned before the Python process closed");
  assert.equal(fixture.kernel.isRunning(), false);
});

test("disposing before readiness rejects queued work without starting another kernel", { timeout: 20_000 }, async t => {
  const fixture = delayedKernel(t);
  const active = fixture.kernel.exec("40 + 2", "startup", 10_000);
  const queued = fixture.kernel.exec("40 + 2", "queued", 10_000);
  const stopped = assert.rejects(active, /stopped|disposed|exited/);
  const rejectedQueue = assert.rejects(within(queued, 2_000, "Queued work survived disposal"), /disposed/);
  void rejectedQueue.catch(() => {});
  await fixture.started();
  await fixture.manager.disposeAll();
  await Promise.all([stopped, rejectedQueue]);
  fixture.release();
  await assert.rejects(fixture.kernel.exec("40 + 2", "disposed handle", 10_000), /disposed/);
  assert.equal(fixture.kernel.isRunning(), false);
});
