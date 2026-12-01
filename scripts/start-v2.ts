import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = fs.realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const port = Number(process.env.RISKMIND_V2_PORT || 8820);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("RISKMIND_V2_PORT must be between 1 and 65535.");
const url = `http://127.0.0.1:${port}/`;
const workbench = fs.realpathSync(process.env.RISKMIND_V2_WORKBENCH || path.join(root, "workbench"));
const samePath = (left: string, right: string) => process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
const health = async () => {
  try {
    const response = await fetch(`${url}api/v2/health`, { signal: AbortSignal.timeout(1_000) });
    if (!response.ok) return null;
    const value = await response.json() as { service?: string; workbenchRoot?: string };
    return value.service === "riskmind-v2" ? value : null;
  } catch { return null; }
};
const openBrowser = () => {
  if (process.env.RISKMIND_V2_OPEN_BROWSER === "0") return;
  const child = process.platform === "win32"
    ? spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { stdio: "ignore", windowsHide: true })
    : spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore" });
  child.on("error", () => console.log(`Open ${url} in your browser.`));
  child.unref();
};

const existing = await health();
if (existing) {
  if (!existing.workbenchRoot || !samePath(fs.realpathSync(existing.workbenchRoot), workbench)) {
    throw new Error(`Port ${port} serves another workbench. Close it or choose another RISKMIND_V2_PORT.`);
  }
  console.log(`RiskMind is already ready: ${url}`);
  openBrowser();
} else {
  console.log("Building the local Pi runtime...");
  const buildCode = await new Promise<number>(resolve => {
    const build = spawn(process.execPath, ["scripts/build-pi.ts"], { cwd: root, stdio: "inherit", windowsHide: true });
    build.on("error", error => { console.error(error.message); resolve(1); });
    build.on("exit", code => resolve(code ?? 1));
  });
  if (buildCode !== 0) process.exitCode = buildCode;
  else {
    const server = spawn(process.execPath, ["--use-env-proxy", "--import", "tsx", "server/index.ts"], { cwd: root, stdio: "inherit", windowsHide: true });
    let exited = false;
    const completion = new Promise<void>(resolve => {
      server.on("error", error => { exited = true; console.error(error.message); process.exitCode = 1; resolve(); });
      server.on("exit", code => { exited = true; process.exitCode = code ?? 1; resolve(); });
    });
    process.once("SIGINT", () => server.kill("SIGINT"));
    process.once("SIGTERM", () => server.kill("SIGTERM"));
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (!exited && Date.now() < deadline) {
      const status = await health();
      if (status?.workbenchRoot && samePath(fs.realpathSync(status.workbenchRoot), workbench)) { ready = true; break; }
      await delay(250);
    }
    if (ready) { console.log(`RiskMind is ready: ${url}`); openBrowser(); }
    else if (!exited) { console.error("RiskMind did not become ready within 60 seconds."); server.kill(); }
    await completion;
  }
}
