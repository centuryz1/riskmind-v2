import * as fs from "node:fs";
import * as path from "node:path";
import { realPath, isWithin } from "../extensions/agent-workspace/guardrails.ts";

export interface CapabilityDefinition { id: string; name: string; description: string; root: string; skillPaths: string[] }
function invalid(message: string): never { throw new Error(`CAPABILITY_INVALID: ${message}`); }
export function discoverCapabilities(directory: string): CapabilityDefinition[] {
	if (!fs.existsSync(directory)) return [];
	const base = realPath(directory), result: CapabilityDefinition[] = [], ids = new Set<string>(), skills = new Set<string>(), names = new Set<string>();
	for (const entry of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (entry.isSymbolicLink()) invalid(`能力目录不允许符号链接: ${entry.name}`);
		if (!entry.isDirectory()) continue;
		const root = realPath(path.join(base, entry.name));
		if (!isWithin(root, base)) invalid(`能力目录越界: ${entry.name}`);
		const manifestPath = path.join(root, "capability.json");
		if (!fs.existsSync(manifestPath)) continue;
		if (!isWithin(realPath(manifestPath), root)) invalid(`能力清单越界: ${entry.name}`);
		let manifest: any;
		try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "")); }
		catch { invalid(`清单不是有效 JSON: ${entry.name}`); }
		if (!manifest || typeof manifest.id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(manifest.id) || ids.has(manifest.id)) invalid(`未知或重复能力 ID: ${manifest?.id}`);
		if (typeof manifest.name !== "string" || !manifest.name.trim() || typeof manifest.description !== "string") invalid(`能力名称与说明缺失: ${manifest.id}`);
		if (!Array.isArray(manifest.skills) || !manifest.skills.length) invalid(`Skill 列表为空: ${manifest.id}`);
		const skillPaths: string[] = [];
		for (const relative of manifest.skills) {
			if (typeof relative !== "string" || path.isAbsolute(relative)) invalid(`Skill 路径必须相对能力目录: ${manifest.id}`);
			const lexical = path.resolve(root, relative), full = realPath(lexical);
			if (!isWithin(lexical, root) || !isWithin(full, root) || !fs.existsSync(full) || !fs.statSync(full).isFile() || path.basename(full) !== "SKILL.md") invalid(`Skill 路径无效或越界: ${relative}`);
			if (skills.has(full)) invalid(`重复 Skill: ${relative}`);
			const content = fs.readFileSync(full, "utf8");
			const skillName = /^name:\s*["']?([^\r\n"']+)/m.exec(content)?.[1]?.trim();
			if (!skillName || names.has(skillName)) invalid(`Skill 名称缺失或重复: ${relative}`);
			names.add(skillName); skills.add(full); skillPaths.push(full);
		}
		ids.add(manifest.id);
		result.push({ id: manifest.id, name: manifest.name, description: manifest.description, root, skillPaths });
	}
	return result;
}
export function resolveCapabilities(catalog: CapabilityDefinition[], ids: string[]) {
	if (!Array.isArray(ids) || ids.some(id => typeof id !== "string") || new Set(ids).size !== ids.length) invalid("能力选择含重复或无效 ID");
	const items = ids.map(id => catalog.find(item => item.id === id) ?? invalid(`能力不存在: ${id}`));
	return { items, skillPaths: items.flatMap(item => item.skillPaths), resourceRoots: items.map(item => item.root) };
}
