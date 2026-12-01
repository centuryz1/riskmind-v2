import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../server/config.ts";
import { createRiskMindServer } from "../server/index.ts";
import { assertLocalPiLinks, resolveLocalPiPackages, verifyModelSnapshot } from "./pi-runtime.ts";

export async function runLiveAgentProbe(model?: { provider: string; modelId: string }): Promise<{
  provider: string; modelId: string; answer: string; caseId: string; sessionId: string;
}> {
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  assertLocalPiLinks(repoRoot);
  verifyModelSnapshot(repoRoot);
  await resolveLocalPiPackages(repoRoot);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "riskmind-pi-live-"));
  // loadAppConfig creates uploads synchronously; point it at the probe before
  // loading so even initialization stays outside the user's workbench.
  const previousWorkbench = process.env.RISKMIND_V2_WORKBENCH;
  process.env.RISKMIND_V2_WORKBENCH = temporary;
  let config: ReturnType<typeof loadAppConfig>;
  try { config = loadAppConfig(); }
  finally {
    if (previousWorkbench === undefined) delete process.env.RISKMIND_V2_WORKBENCH;
    else process.env.RISKMIND_V2_WORKBENCH = previousWorkbench;
  }
  const app = createRiskMindServer({ ...config, host: "127.0.0.1", port: 0 });
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      app.server.once("error", reject);
      app.server.listen(0, "127.0.0.1", resolve);
    });
    const address = app.server.address();
    if (!address || typeof address === "string") throw new Error("Pi probe server has no TCP address");
    const caseId = "pi-source-live-probe";
    const created = await fetch(`http://127.0.0.1:${address.port}/api/v2/cases`, { method: "POST",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ caseId, goal: "验证本地源码 Agent 的真实模型连接" }),
      signal: AbortSignal.timeout(10_000),
    });
    if (created.status !== 201) throw new Error(`Pi probe project creation failed: HTTP ${created.status}`);
    await created.arrayBuffer();
    const managed = await app.sessionHost.ensureSession(caseId);
    const session = managed.runtime.session;
    const settled = new Promise<void>(resolve => {
      unsubscribe = session.subscribe(event => { if (event.type === "agent_settled") resolve(); });
    });
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Pi live model probe timed out after 90000 ms")), 90_000);
    });
    await Promise.race([(async () => {
      const sent = await app.sessionHost.sendChat(caseId, "请只回复两个大写英文字母 OK，不要调用工具或添加其他内容。", model);
      if (!sent.accepted) throw new Error("Pi live model probe was not accepted");
      await settled;
    })(), deadline]);
    const assistants = session.messages.filter(message => message.role === "assistant");
    const failure = assistants.find(message => message.stopReason === "error" || message.stopReason === "aborted");
    if (failure) {
      const detail = String(failure.errorMessage || failure.stopReason)
        .replace(/Bearer\s+\S+|\bsk-[\w-]+/gi, "[redacted]")
        .replace(/https?:\/\/\S+/gi, "[endpoint]").slice(0, 500);
      throw new Error(`Configured model reported an error during the Pi live probe: ${detail}`);
    }
    const last = assistants.at(-1);
    const answer = last?.content.filter(block => block.type === "text").map(block => block.text).join("").trim();
    if (answer !== "OK") throw new Error("Configured model did not return the expected OK response");
    if (!session.model) throw new Error("Pi live model probe has no selected model");
    return { provider: session.model.provider, modelId: session.model.id, answer, caseId, sessionId: session.sessionId };
  } finally {
    clearTimeout(timer); unsubscribe();
    await app.close();
    const actual = fs.realpathSync(temporary);
    if (path.dirname(actual) !== fs.realpathSync(os.tmpdir()) || !path.basename(actual).startsWith("riskmind-pi-live-")) {
      throw new Error("Refusing to clean an unowned Pi probe workspace");
    }
    fs.rmSync(actual, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
  }
}

if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const provider = process.env.RISKMIND_V2_PROBE_PROVIDER;
    const modelId = process.env.RISKMIND_V2_PROBE_MODEL;
    if (Boolean(provider) !== Boolean(modelId)) throw new Error("Set both RISKMIND_V2_PROBE_PROVIDER and RISKMIND_V2_PROBE_MODEL to select a probe model.");
    console.log(JSON.stringify(await runLiveAgentProbe(provider && modelId ? { provider, modelId } : undefined)));
  }
  catch (error) { console.error(error instanceof Error ? error.message : "Pi live model probe failed"); process.exitCode = 1; }
}
