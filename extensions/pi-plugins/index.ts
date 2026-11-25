import * as path from "node:path";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { create_telemetry_extension } from "@spences10/pi-telemetry";
import { registerDocumentPlugin } from "./documents.ts";
import { registerWebPlugin } from "./web.ts";
import { pluginApi } from "./shared.ts";

export function createPiPluginsExtension(caseRoot: string, resourceRoots: string[] = []): ExtensionFactory {
	return async (pi) => {
		await registerWebPlugin(pi, caseRoot);
		await registerDocumentPlugin(pi, caseRoot, resourceRoots);
		await create_telemetry_extension({
			enabled: process.env.RISKMIND_V2_TELEMETRY !== "0",
			cwd: caseRoot,
			db_path: path.join(caseRoot, "runtime", "telemetry.db"),
		})(pluginApi(pi, tool => pi.registerTool({ ...tool, exposure: "direct", defaultActive: true })));
	};
}
