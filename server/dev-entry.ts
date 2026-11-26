import { loadAppConfig } from "./config.ts";
import { createRiskMindServer } from "./index.ts";

const config = loadAppConfig();
const app = createRiskMindServer(config);
let stopping: Promise<void> | undefined;

function shutdown(code = 0): Promise<void> {
  stopping ??= (async () => {
    await app.close();
    // Let Windows drain the closing Python pipes and libuv handles before
    // exiting. Immediate process.exit() races native handle teardown.
    process.exitCode = code;
    if (process.connected) process.disconnect();
  })().catch(error => { console.error("RiskMind development shutdown failed:", error); process.exit(1); });
  return stopping;
}

process.on("message", message => {
  if ((message as { type?: string })?.type === "riskmind.dev.stop") void shutdown();
});
process.on("disconnect", () => { void shutdown(); });
process.on("SIGINT", () => { void shutdown(); });
process.on("SIGTERM", () => { void shutdown(); });

if (typeof process.send === "function" && !process.connected) {
  await shutdown();
} else {
  try {
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error) => reject(error);
      app.server.once("error", failed);
      app.server.listen(config.port, config.host, () => { app.server.off("error", failed); resolve(); });
    });
    if (!stopping) {
      const address = app.server.address();
      if (!address || typeof address === "string") throw new Error("Development server has no TCP address");
      const host = config.host.includes(":") ? `[${config.host}]` : config.host;
      const url = `http://${host}:${address.port}/`;
      console.log(`RiskMind development server listening at ${url}`);
      process.send?.({ type: "riskmind.dev.ready", url }, error => { if (error) void shutdown(1); });
    }
  } catch (error) { console.error("RiskMind development startup failed:", error); await shutdown(1); }
}
