import { configureHttpDispatcher } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";

let initialized = false;

function addConfiguredProxyExclusions(agentDir: string): void {
  try {
    const readJson = (name: string) => JSON.parse(fs.readFileSync(path.join(agentDir, name), "utf8").replace(/^\uFEFF/, ""));
    const settings = readJson("settings.json");
    const env = readJson("auth.json")[settings.defaultProvider]?.env;
    const configured = [env?.NO_PROXY, env?.no_proxy].filter((value): value is string => typeof value === "string" && Boolean(value.trim()));
    if (!configured.length) return;
    const entries = [process.env.NO_PROXY, process.env.no_proxy, ...configured]
      .filter((value): value is string => typeof value === "string")
      .flatMap(value => value.split(/[,\s]+/))
      .filter(Boolean);
    const exclusions = [...new Set(entries)].join(",");
    process.env.NO_PROXY = exclusions;
    process.env.no_proxy = exclusions;
  } catch {
    // Missing or invalid credentials are reported by the model runtime.
  }
}

export function initializePiHttpTransport(agentDir?: string): void {
  if (agentDir) addConfiguredProxyExclusions(agentDir);
  if (initialized) return;
  configureHttpDispatcher();
  initialized = true;
}
