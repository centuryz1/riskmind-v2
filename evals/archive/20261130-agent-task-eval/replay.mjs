import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const archive = fs.realpathSync(fileURLToPath(new URL("./", import.meta.url)));
const repository = fs.realpathSync(fileURLToPath(new URL("../../../", import.meta.url)));
const caseRoot = path.join(archive, "cases");
const manifest = JSON.parse(fs.readFileSync(path.join(archive, "manifest.json"), "utf8"));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const caseNames = fs.readdirSync(caseRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();

function within(root, file) {
    const relative = path.relative(root, file);
    return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}
function safeFile(root, relative) {
    const file = path.resolve(root, relative);
    assert.ok(within(root, file), "Archive path escapes its directory");
    assert.ok(within(root, fs.realpathSync(file)), "Archive symlink escapes its directory");
    return file;
}
function resolveNewPath(raw) {
    let current = path.resolve(raw);
    const tail = [];
    while (!fs.existsSync(current)) {
        tail.unshift(path.basename(current));
        const parent = path.dirname(current);
        assert.notEqual(parent, current, "Unable to resolve output directory");
        current = parent;
    }
    return path.join(fs.realpathSync(current), ...tail);
}
function pythonCommand(python, arguments_, expectedStatus = 0) {
    const result = spawnSync(python, ["-B", "-X", "utf8", ...arguments_], {
        cwd: repository, windowsHide: true, encoding: "utf8", timeout: 30_000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (result.error || result.status !== expectedStatus) {
        throw new Error(`Python check failed (${result.error?.code ?? result.status}); check the configured Python dependencies`);
    }
    return result.stdout;
}
function syntaxCheck(script) {
    const result = spawnSync(process.execPath, ["--check", script], { cwd: repository, windowsHide: true, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.status, 0, `JavaScript syntax check failed: ${path.basename(script)}`);
}
function configuredPython() {
    const explicit = process.env.RISKMIND_V2_PYTHON;
    if (explicit) {
        const file = path.resolve(repository, explicit);
        assert.ok(fs.existsSync(file) && fs.statSync(file).isFile(), "RISKMIND_V2_PYTHON must name an existing executable");
        return file;
    }
    return [path.join(repository, ".venv/Scripts/python.exe"), path.join(repository, ".venv/bin/python")]
        .find(file => fs.existsSync(file)) ?? "python";
}

async function checkArchive() {
    assert.equal(manifest.schema_version, 1);
    for (const file of manifest.copied_files) {
        const bytes = fs.readFileSync(safeFile(archive, file.archive_path));
        assert.equal(bytes.length, file.bytes, `Archived size changed: ${file.archive_path}`);
        assert.equal(sha(bytes), file.sha256, `Archived bytes changed: ${file.archive_path}`);
    }
    assert.equal(caseNames.length, 13);
    for (const name of caseNames) {
        const expected = read(path.join(caseRoot, name, "expected.json"));
        assert.equal(typeof expected.prompt, "string");
        if (expected.scenario === "file-research") {
            for (const file of expected.files) safeFile(path.join(caseRoot, name, "materials"), file);
        } else {
            for (const file of ["materials/applications.csv", "materials/dictionary.csv", "holdout/later_applications.csv"]) {
                safeFile(path.join(caseRoot, name), file);
            }
        }
    }
    for (const name of ["results.json", "baseline-results.json"]) {
        const result = read(path.join(archive, name));
        assert.equal(result.total, result.cases.length);
        assert.equal(result.passed, result.cases.filter(item => item.passed).length);
        assert.ok(result.cases.every(item => item.passed === Object.values(item.checks).every(Boolean)));
    }
    const final = read(path.join(archive, "results.json"));
    assert.deepEqual(final.cases.map(item => item.case).sort(), caseNames);
    assert.equal(final.passed, 13);
    syntaxCheck(path.join(archive, "run.mjs"));
    syntaxCheck(path.join(archive, "suite.mjs"));

    // These imports exercise the original runner's repository-relative module paths.
    const { loadAppConfig } = await import(pathToFileURL(path.join(repository, "server/config.ts")));
    const { createRiskMindServer } = await import(pathToFileURL(path.join(repository, "server/index.ts")));
    assert.equal(typeof createRiskMindServer, "function");
    assert.equal(typeof loadAppConfig, "function");
    // Match the host's Python search without calling loadAppConfig(), which creates uploads directories.
    const python = configuredPython();
    const versions = JSON.parse(pythonCommand(python, ["-c", [
        "import ast, json, sys",
        "from pathlib import Path",
        "import numpy, pandas, sklearn",
        "sys.path.insert(0, str(Path.cwd() / 'capabilities/tabular-risk-modeling/scripts'))",
        "import shared",
        "assert callable(shared.verify_bundle) and callable(shared.predict)",
        `for name in ${JSON.stringify([path.join(archive, "make_cases.py"), path.join(archive, "grade.py")])}:`,
        "    ast.parse(Path(name).read_text(encoding='utf8'))",
        "print(json.dumps(dict(python=sys.version.split()[0], numpy=numpy.__version__, pandas=pandas.__version__, sklearn=sklearn.__version__)))",
    ].join("\n")]));

    const temporaryParent = fs.realpathSync(os.tmpdir());
    const temporary = fs.realpathSync(fs.mkdtempSync(path.join(temporaryParent, "riskmind-eval-archive-check-")));
    assert.equal(path.dirname(temporary), temporaryParent);
    assert.ok(path.basename(temporary).startsWith("riskmind-eval-archive-check-"));
    let identicalBytes = 0;
    let regenerated = 0;
    try {
        const generatedCases = path.join(temporary, "cases");
        pythonCommand(python, [path.join(archive, "make_cases.py"), generatedCases, "--trials", "3"]);
        pythonCommand(python, [path.join(archive, "make_cases.py"), generatedCases, "--research"]);
        for (const file of manifest.copied_files.filter(item => item.archive_path.startsWith("cases/"))) {
            const original = fs.readFileSync(path.join(archive, file.archive_path));
            const fresh = fs.readFileSync(path.join(temporary, file.archive_path));
            assert.equal(fresh.toString("utf8").replaceAll("\r\n", "\n"), original.toString("utf8").replaceAll("\r\n", "\n"),
                `Generated case changed: ${file.archive_path}`);
            identicalBytes += Number(sha(fresh) === file.sha256);
            regenerated++;
        }
        const emptyRuns = path.join(temporary, "empty-runs");
        const smokeResult = path.join(temporary, "smoke-results.json");
        fs.mkdirSync(emptyRuns);
        // A missing-run result is expected: this checks grader paths without invoking a model.
        pythonCommand(python, [path.join(archive, "grade.py"), generatedCases, emptyRuns, "--output", smokeResult], 1);
        const smoke = read(smokeResult);
        assert.equal(smoke.total, 13);
        assert.equal(smoke.passed, 0);
        assert.ok(smoke.cases.every(item => item.checks.run_recorded === false));
    } finally {
        assert.equal(path.dirname(temporary), temporaryParent);
        assert.ok(path.basename(temporary).startsWith("riskmind-eval-archive-check-"));
        fs.rmSync(temporary, { recursive: true, force: true });
    }
    console.log(`Verified ${manifest.copied_files.length} original files and regenerated ${regenerated} case files (${identicalBytes} byte-identical).`);
    console.log("Runner module paths and Python dependencies resolved; grader found all 13 cases with missing runs correctly marked failed.");
    console.log("No model calls were made. Archived 13/13 remains the historical result of November 30, 2026.");
    return { python, versions };
}

function runChild(command, arguments_) {
    return new Promise((resolve, reject) => {
        const child = spawn(command, arguments_, {
            cwd: repository, windowsHide: true, stdio: "inherit",
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        });
        child.once("error", reject);
        child.once("close", code => resolve(code ?? 1));
    });
}

async function replay(prefixes, runtime) {
    const selected = caseNames.filter(name => !prefixes.length || prefixes.some(prefix => name.startsWith(prefix)));
    assert.ok(selected.length && prefixes.every(prefix => caseNames.some(name => name.startsWith(prefix))), "No matching case prefix");
    const reports = resolveNewPath(path.join(repository, "evals/reports"));
    assert.ok(within(repository, reports), "Reports directory escapes the repository");
    fs.mkdirSync(reports, { recursive: true });
    const stamp = new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    const output = path.join(reports, `20261130-agent-task-eval-replay-${stamp}-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(output);
    const stagedCases = path.join(output, "cases");
    const runs = path.join(output, "runs");
    fs.mkdirSync(stagedCases);
    fs.mkdirSync(runs);
    for (const name of selected) fs.cpSync(path.join(caseRoot, name), path.join(stagedCases, name), { recursive: true, errorOnExist: true, force: false });
    const revision = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repository, windowsHide: true, encoding: "utf8" });
    const status = spawnSync("git", ["status", "--porcelain=v1"], { cwd: repository, windowsHide: true, encoding: "utf8" });
    const context = {
        schema_version: 1, started_at: new Date().toISOString(), historical_result_reused: false,
        archive_manifest_sha256: sha(fs.readFileSync(path.join(archive, "manifest.json"))),
        node: process.version, python_packages: runtime.versions, model: "deepseek-flash", synthetic: true,
        source_revision: revision.status === 0 ? revision.stdout.trim() : null,
        working_tree_dirty: status.status === 0 ? Boolean(status.stdout.trim()) : null,
        working_tree_status: status.status === 0 ? status.stdout.trimEnd().split(/\r?\n/).filter(Boolean) : null,
        selected_cases: selected,
    };
    const contextPath = path.join(output, "replay-context.json");
    const saveContext = () => fs.writeFileSync(contextPath, JSON.stringify(context, null, 2) + "\n", "utf8");
    saveContext();
    console.log(`New live evaluation output: ${output}`);
    const runnerExit = await runChild(process.execPath, [path.join(archive, "suite.mjs"), stagedCases, runs]);
    const graderExit = await runChild(runtime.python, ["-B", "-X", "utf8", path.join(archive, "grade.py"), stagedCases, runs, "--output", path.join(output, "results.json")]);
    Object.assign(context, { ended_at: new Date().toISOString(), runner_exit: runnerExit, grader_exit: graderExit });
    saveContext();
    process.exitCode = runnerExit || graderExit ? 1 : 0;
}

const [mode = "--check", ...prefixes] = process.argv.slice(2);
if (mode === "--help") {
    console.log("From the repository root: node --import tsx evals/archive/20261130-agent-task-eval/replay.mjs --check");
    console.log("Live rerun: append --run [open-task|missing-label|data-defects|recovery|file-research|case-name ...]");
} else {
    assert.ok(mode === "--check" || mode === "--run", "Use --check or --run");
    assert.ok(mode === "--run" || prefixes.length === 0, "Case prefixes apply only to --run");
    const runtime = await checkArchive();
    if (mode === "--run") await replay(prefixes, runtime);
}
