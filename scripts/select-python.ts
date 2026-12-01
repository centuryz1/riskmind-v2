import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const explicit = process.env.RISKMIND_V2_PYTHON?.trim();
const local = path.resolve(".venv/Scripts/python.exe");
const candidates: Array<[string, string[]]> = explicit ? [[explicit, []]] : [
  ...(fs.existsSync(local) ? [[local, []] as [string, string[]]] : []),
  ["py", ["-3.12"]], ["py", ["-3.11"]], ["python", []], ["python3", []],
];
const probe = "import json,sys;print(json.dumps([sys.executable,*sys.version_info[:2]]));sys.exit(0 if (3,11)<=sys.version_info[:2]<(3,13) else 1)";
let selected: string | undefined;
for (const [command, args] of candidates) {
  const result = spawnSync(command, [...args, "-c", probe], { encoding: "utf8", timeout: 8_000, windowsHide: true });
  if (result.status !== 0) continue;
  try {
    const [executable, major, minor] = JSON.parse(result.stdout.trim());
    if (typeof executable === "string" && major === 3 && [11, 12].includes(minor) && fs.existsSync(executable)) {
      selected = executable;
      break;
    }
  } catch { /* Windows Store aliases and unrelated executables are not interpreters. */ }
}
if (selected) console.log(selected);
else {
  console.error(explicit
    ? "RISKMIND_V2_PYTHON must point to an installed Python 3.11 or 3.12 interpreter."
    : "Python 3.11 or 3.12 was not found. Install Python 3.12 or set RISKMIND_V2_PYTHON.");
  process.exitCode = 1;
}
