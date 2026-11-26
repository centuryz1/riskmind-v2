import * as fs from "node:fs";
import * as path from "node:path";

export function classifyDevChange(relativePath: string, change?: { root: string; eventType: fs.WatchEventType }): "pi" | "app" | "ignore" {
  const filename = relativePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = filename.split("/");
  if (segments.some(segment => ["node_modules", "dist", "build", ".git", ".superpowers", ".artifacts", ".cache", ".vite", ".venv", "__pycache__", ".pytest_cache", "coverage", "workbench"].includes(segment) || segment.startsWith(".interaction-test-"))) return "ignore";
  if (change?.eventType === "change") {
    try {
      // Windows reports parent metadata when child build outputs are removed.
      // Recursive watching delivers source edits and directory moves separately.
      if (fs.statSync(path.resolve(change.root, filename)).isDirectory()) return "ignore";
    } catch { /* Deleted or unreadable inputs still require a rebuild. */ }
  }
  if (["package.json", "package-lock.json", "tsconfig.json", "scripts/build-pi.ts", "scripts/pi-runtime.ts", "scripts/check-pi.ts"].includes(filename)) return "pi";
  if (filename.startsWith("pi/")) {
    if (segments.some(segment => ["test", "tests", "docs", "examples"].includes(segment)) || /\.(md|log)$/.test(filename)) return "ignore";
    return "pi";
  }
  if (["server/", "extensions/", "python_worker/", "capabilities/", "scripts/"].some(prefix => filename.startsWith(prefix))) return "app";
  return "ignore";
}

export function createDevSupervisor(options: {
  build: () => Promise<void>;
  start: () => Promise<{ stop: () => Promise<void> }>;
  onError: (error: unknown) => void;
  debounceMs?: number;
}): { start: () => Promise<void>; changed: (kind: "pi" | "app") => void; close: () => Promise<void> } {
  let begun = false, closed = false, buildNeeded = true;
  let revision = 0, handled = 0, piRevision = 0;
  let service: { stop: () => Promise<void> } | undefined;
  let running: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;

  async function drain() {
    while (!closed && handled < revision) {
      let attempt = revision;
      try {
        if (service) { await service.stop(); service = undefined; }
        if (closed) break;
        if (buildNeeded) {
          const buildingRevision = piRevision;
          await options.build();
          buildNeeded = piRevision !== buildingRevision;
          // A source edit during compilation invalidates that build. Compile
          // the latest source before allowing any service to use its output.
          if (buildNeeded) { handled = attempt; continue; }
        }
        if (closed) break;
        attempt = revision; // app edits during the build are included in this start
        service = await options.start();
        handled = attempt;
      } catch (error) {
        handled = attempt;
        // buildNeeded remains true on a rejected build, including when the
        // next correction is an app edit rather than a Pi edit.
        options.onError(error);
      }
    }
  }

  function flush(): Promise<void> {
    if (running) return running;
    if (timer) { clearTimeout(timer); timer = undefined; }
    running = Promise.resolve().then(drain).finally(() => {
      running = undefined;
      if (!closed && handled < revision) schedule();
    });
    return running;
  }

  function schedule() {
    if (!begun || closed || running) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timer = undefined; void flush().catch(options.onError); }, options.debounceMs ?? 150);
  }

  return {
    async start() {
      if (closed) return;
      if (!begun) { begun = true; revision++; }
      await flush();
    },
    changed(kind) {
      if (closed) return;
      revision++;
      if (kind === "pi") { piRevision++; buildNeeded = true; }
      schedule();
    },
    close() {
      if (closing) return closing;
      closed = true;
      if (timer) { clearTimeout(timer); timer = undefined; }
      closing = (async () => {
        await running;
        if (service) { await service.stop(); service = undefined; }
      })();
      return closing;
    },
  };
}
