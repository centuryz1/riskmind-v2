// Cross-platform file operations for package build scripts, using only Node built-ins.
import { chmodSync, cpSync, globSync, lstatSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const [command, ...paths] = process.argv.slice(2);
const usage = "Usage: package-files.mjs clean <paths...> | copy <sources...> <directory> | executable <files...>";

if (paths.length === 0) throw new Error(usage);

function inside(root, target) {
	const path = relative(root, target);
	return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function checkedCleanPath(path) {
	const root = realpathSync(process.cwd());
	const target = resolve(path);
	if (!inside(resolve(process.cwd()), target)) throw new Error(`Unsafe clean target outside package or package root: ${target}`);
	// Missing output is allowed, but its closest existing ancestor must resolve
	// inside this package. lstat also detects dangling directory links.
	let ancestor = target;
	while (true) {
		try { lstatSync(ancestor); break; }
		catch (error) {
			if (error.code !== "ENOENT") throw error;
			ancestor = dirname(ancestor);
		}
	}
	const actual = realpathSync(ancestor);
	if (actual !== root && !inside(root, actual)) throw new Error(`Unsafe clean target outside package ownership: ${target}`);
	if (ancestor === target && actual === root) throw new Error(`Unsafe clean target is package root: ${target}`);
	return target;
}

switch (command) {
	case "clean":
		for (const path of paths.map(checkedCleanPath)) rmSync(path, { recursive: true, force: true });
		break;
	case "copy": {
		const destination = paths.pop();
		if (!destination || paths.length === 0) throw new Error(usage);
		mkdirSync(destination, { recursive: true });
		for (const pattern of paths) {
			const sources = globSync(pattern);
			if (sources.length === 0) throw new Error(`No files match ${pattern}`);
			for (const source of sources) cpSync(source, join(destination, basename(source)), { recursive: true });
		}
		break;
	}
	case "executable":
		for (const path of paths) chmodSync(path, statSync(path).mode | 0o111);
		break;
	default:
		throw new Error(usage);
}
