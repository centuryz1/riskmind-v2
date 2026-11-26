import { fileURLToPath } from "node:url";
import { assertLocalPiLinks, resolveLocalPiPackages, verifyModelSnapshot } from "./pi-runtime.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
try {
  assertLocalPiLinks(root);
  verifyModelSnapshot(root);
  const entries = await resolveLocalPiPackages(root);
  for (const entry of entries) console.log(`${entry.from}: ${entry.name} → ${entry.entryPath}`);
  console.log(`Pi source checks passed (${entries.length} module resolutions; 43 model providers).`);
} catch (error) { console.error(error); process.exitCode = 1; }
