import { fork, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyDevChange, createDevSupervisor } from "./dev-runtime.ts";

const root = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));

async function build() {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, "scripts/build-pi.ts")], { cwd: root, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`Pi source build failed: ${signal ?? code}`)));
  });
}

async function start() {
  const child = fork(path.join(root, "server/dev-entry.ts"), [], { cwd: root, execArgv: ["--import", "tsx"],
    stdio: ["inherit", "inherit", "inherit", "ipc"], windowsHide: true });
  let stopPromise: Promise<void> | undefined;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = new Promise<void>((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error(`Owned development process ${child.pid} did not finish shutdown`)), 15_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0) resolve(); else reject(new Error(`Development shutdown failed: ${signal ?? code}`));
      });
      if (child.connected) child.send({ type: "riskmind.dev.stop" }, error => { if (error) { clearTimeout(timer); reject(error); } });
    });
    return stopPromise;
  };
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Development service did not become ready")), 30_000);
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", (code, signal) => { clearTimeout(timer); reject(new Error(`Development service exited before ready: ${signal ?? code}`)); });
      child.on("message", message => {
        if ((message as { type?: string })?.type === "riskmind.dev.ready") { clearTimeout(timer); resolve(); }
      });
    });
    child.once("exit", (code, signal) => {
      if (!stopPromise) console.error(`Development service exited unexpectedly: ${signal ?? code}`);
    });
    return { stop };
  } catch (error) { await stop(); throw error; }
}

const supervisor = createDevSupervisor({ build, start, onError: error => { console.error(error); console.error("Waiting for a source correction."); } });
const watcher = fs.watch(root, { recursive: true }, (eventType, filename) => {
  if (!filename) return;
  const kind = classifyDevChange(filename.toString(), { root, eventType });
  if (kind !== "ignore") supervisor.changed(kind);
});
let closing: Promise<void> | undefined;
const close = () => closing ??= (async () => {
  watcher.close();
  await supervisor.close();
})().catch(error => { console.error(error); process.exitCode = 1; });
watcher.on("error", error => { console.error(error); void close(); });
process.on("SIGINT", () => { void close(); });
process.on("SIGTERM", () => { void close(); });
process.on("disconnect", () => { void close(); });
await supervisor.start();
