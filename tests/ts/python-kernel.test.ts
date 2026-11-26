import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { KernelManager } from "../../extensions/agent-workspace/python-kernel-client.ts";
import { loadAppConfig } from "../../server/config.ts";

const config = loadAppConfig();

for (const stop of ["abort", "timeout"] as const) {
  test("Python immediately executes in a fresh kernel after " + stop, { timeout: 25_000 }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-kernel-restart-"));
    const manager = new KernelManager(config.pythonExe, config.workerScriptPath);
    t.after(async () => {
      // A failing RED run can lose its replacement process reference.
      // Clean up only actual worker handles launched with this fixture's root.
      const children = (process as any)._getActiveHandles().filter((handle: any) =>
        handle instanceof ChildProcess && handle.spawnargs.includes("--case-root") &&
        handle.spawnargs[handle.spawnargs.indexOf("--case-root") + 1] === root
      ) as ChildProcess[];
      const closed = children.map(child => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Owned kernel did not close")), 5000);
        child.once("close", () => { clearTimeout(timer); resolve(); });
      }));
      await manager.disposeAll();
      for (const child of children) if (!child.killed) child.kill("SIGKILL");
      await Promise.all(closed);
      assert.equal(path.dirname(root), os.tmpdir());
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    });
    const kernel = manager.get(root);
    assert.equal((await kernel.exec("x = 99", "setup", 10_000)).ok, true);
    const controller = new AbortController();
    const running = kernel.exec("import time\ntime.sleep(10)", "interrupted", stop === "timeout" ? 30 : 10_000, controller.signal);
    const abortTimer = stop === "abort" ? setTimeout(() => controller.abort(), 30) : null;
    try { await assert.rejects(running, stop === "abort" ? /aborted/ : /timed out/); }
    finally { if (abortTimer) clearTimeout(abortTimer); }
    const result = await kernel.exec("40 + 2", "immediate continuation", 10_000);
    assert.equal(result.ok, true, result.error || "");
    assert.equal(result.result, "42");
    assert.equal((await kernel.exec("'x' in globals()", "fresh namespace", 10_000)).result, "False");
  });
}
