import { spawn } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [input, output, ...filter] = process.argv.slice(2);
const queue = readdirSync(input, { withFileTypes: true }).filter(entry => entry.isDirectory()
    && (!filter.length || filter.some(prefix => entry.name.startsWith(prefix)))).map(entry => entry.name);
if (!queue.length) throw Error("No cases selected");
const script = fileURLToPath(new URL("./run.mjs", import.meta.url));
let failures = 0;
await Promise.all(Array.from({ length: 3 }, async () => {
    while (queue.length) {
        const name = queue.shift();
        const destination = path.resolve(output, name);
        mkdirSync(destination, { recursive: false });
        const log = createWriteStream(path.join(destination, "run.log"));
        const child = spawn(process.execPath, ["--import", "tsx", script, path.resolve(input, name), destination],
            { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        for (const stream of [child.stdout, child.stderr]) {
            stream.on("data", chunk => log.write(chunk));
        }
        const code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
        await new Promise(resolve => log.end(resolve));
        if (code !== 0) failures++;
        console.log(name, code === 0 ? "recorded" : "runner failed", code);
    }
}));
process.exitCode = failures ? 1 : 0;
