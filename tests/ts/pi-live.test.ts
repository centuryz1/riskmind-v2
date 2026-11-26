import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createInteractionFixture, type InteractionFixture } from "./helpers/interaction-fixture.ts";
import { npmCliPath } from "../../scripts/build-pi.ts";

const run = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
async function probe(fixture: InteractionFixture) {
  return run(process.execPath, [npmCliPath(), "run", "--silent", "verify:pi:live"], { cwd: repoRoot, windowsHide: true, timeout: 20_000,
    env: { ...process.env, PI_CODING_AGENT_DIR: fixture.config.agentDir, RISKMIND_V2_WORKBENCH: fixture.config.workbenchRoot,
      PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
  }).then(result => ({ ...result, code: 0 }), (error: any) => ({ stdout: error.stdout || "", stderr: error.stderr || "", code: error.code }));
}

test("explicit model probe uses an isolated session and returns the verified response", { timeout: 30_000 }, async t => {
  const fixture = await createInteractionFixture();
  t.after(() => fixture.close());
  fixture.scripts.set("pi-source-live-probe", { step: 0, script: () => ({ text: "OK" }) });
  const result = await probe(fixture);
  assert.equal(result.code, 0, result.stderr);
  const report = JSON.parse(result.stdout.trim());
  assert.equal(report.provider, "interaction-fixture");
  assert.equal(report.modelId, "interaction-fixture");
  assert.equal(report.answer, "OK");
  assert.equal(report.caseId, "pi-source-live-probe");
  assert.ok(report.sessionId);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0]!.caseId, report.caseId);
  assert.equal(fs.existsSync(path.join(fixture.config.workbenchRoot, report.caseId)), false);
});

test("explicit model probe rejects incorrect responses and model errors", { timeout: 40_000 }, async t => {
  const fixture = await createInteractionFixture();
  t.after(() => fixture.close());
  fixture.scripts.set("pi-source-live-probe", { step: 0, script: () => ({ text: "Not OK" }) });
  const wrong = await probe(fixture);
  assert.equal(wrong.code, 1, wrong.stderr);
  assert.match(wrong.stderr, /expected OK response/);
  fixture.scripts.set("pi-source-live-probe", { step: 0, script: () => ({ error: { status: 400, message: "fixture provider failure" } }) });
  const failed = await probe(fixture);
  assert.equal(failed.code, 1, failed.stderr);
  assert.match(failed.stderr, /model reported an error/);
  assert.equal(fixture.requests.length, 2);
  assert.equal(fs.existsSync(path.join(fixture.config.workbenchRoot, "pi-source-live-probe")), false);
});
