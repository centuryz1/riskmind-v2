import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import * as zlib from "node:zlib";
import { CaseService } from "../../server/case-service.ts";
import { loadAppConfig } from "../../server/config.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "generic-projects-"));
const config = { ...loadAppConfig(), workbenchRoot: path.join(root, "projects"), uploadsRoot: path.join(root, "uploads"), capabilityDir: path.join(root, "capabilities") };
const cases = new CaseService(config);
after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
const sha = (p: string) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

test("new projects have generic metadata and need neither input nor old engine", async () => {
	await cases.createCase({ caseId: "empty", goal: "编写分析程序" });
	const meta = JSON.parse(fs.readFileSync(path.join(cases.caseRoot("empty"), "case.json"), "utf8"));
	assert.equal(meta.runtime_profile, "generic-agent/v1");
	assert.equal(meta.schema_version, "2.0");
	assert.deepEqual(meta.capability_ids, []);
	for (const field of ["phase", "active_plan_sha256", "selected_model_id"]) assert.equal(field in meta, false);
	assert.equal(cases.getCaseDetail("empty").snapshot.readOnly, false);
});
test("compressed input and dictionary retain provenance and actual checksums", async () => {
	const data = path.join(root, "source.csv.gz"), dict = path.join(root, "dictionary.csv");
	fs.writeFileSync(data, zlib.gzipSync(Buffer.from("x,y\n1,0\n2,1\n")));
	fs.writeFileSync(dict, "field,description\nx,input\n");
	await cases.createCase({ caseId: "files", datasetPath: data, dictionaryPath: dict });
	const detail = cases.getCaseDetail("files");
	assert.equal(detail.snapshot.runtimeProfile, "generic-agent/v1");
	assert.equal(detail.dataFiles.dataset!.path, "inputs/dataset.csv");
	assert.equal(detail.dataFiles.dataset!.sha256, sha(path.join(cases.caseRoot("files"), "inputs/dataset.csv")));
	assert.equal(detail.dataFiles.dataset!.sourceSha256, sha(data));
	assert.equal(detail.dataFiles.dataset!.sourceName, "source.csv.gz");
	assert.equal(detail.dataFiles.dictionary!.sha256, sha(dict));
});

test("failed multi-input preparation removes its successfully decompressed temporary file", async () => {
	const source = path.join(root, "prepare-failure.csv.gz");
	fs.writeFileSync(source, zlib.gzipSync(Buffer.from("x\n1\n")));
	const dictionary = path.join(root, "broken-dictionary.csv.gz");
	const compressed = zlib.gzipSync(crypto.randomBytes(512 * 1024));
	compressed[compressed.length - 8] ^= 0x80;
	fs.writeFileSync(dictionary, compressed);
	const before = fs.readdirSync(config.uploadsRoot).sort();
	await assert.rejects(cases.createCase({ caseId: "prepare-failure", datasetPath: source, dictionaryPath: dictionary }), /解压失败/);
	assert.deepEqual(fs.readdirSync(config.uploadsRoot).sort(), before);
	assert.equal(fs.existsSync(cases.caseRoot("prepare-failure")), false);
});
test("input replacement keeps versions and never deletes business decisions", async () => {
	const id = "versions"; await cases.createCase({ caseId: id });
	const project = cases.caseRoot(id);
	fs.mkdirSync(path.join(project, "decisions"), { recursive: true });
	const decision = path.join(project, "decisions/prior.json"); fs.writeFileSync(decision, '{"approved":true}');
	const source = path.join(root, "replace.csv"); fs.writeFileSync(source, "x\n1\n");
	await cases.attachDataset(id, { datasetPath: source });
	fs.writeFileSync(source, "x\n2\n"); await cases.attachDataset(id, { datasetPath: source });
	assert.equal(fs.readFileSync(decision, "utf8"), '{"approved":true}');
	const manifest = JSON.parse(fs.readFileSync(path.join(project, "manifests/input-files.json"), "utf8"));
	assert.equal(manifest.versions.filter((file: any) => file.role === "dataset").length, 2);
});
test("legacy detail is read only and original files remain byte-identical", async () => {
	const project = cases.caseRoot("legacy");
	for (const dir of ["decisions", "models", "scratch/sessions"]) fs.mkdirSync(path.join(project, dir), { recursive: true });
	for (const [file, value] of Object.entries({ "case.json": '{"case_id":"legacy","phase":"PLANNED"}', "decisions/oot-confirmation.json": '{"approved":true}', "models/model.json": '{"coef":[1]}', "scratch/sessions/old.jsonl": '{"type":"session","id":"old"}\n' })) fs.writeFileSync(path.join(project, file), value);
	const paths = ["case.json", "decisions/oot-confirmation.json", "models/model.json", "scratch/sessions/old.jsonl"];
	const before = paths.map(p => sha(path.join(project, p)));
	assert.equal(cases.getCaseDetail("legacy").snapshot.readOnly, true);
	assert.equal(cases.getCaseDetail("legacy").artifacts.some((a: any) => a.path === "models/model.json"), true);
	await assert.rejects(cases.attachDataset("legacy", { datasetPath: path.join(root, "replace.csv") }), /LEGACY_PROJECT_READ_ONLY/);
	assert.deepEqual(paths.map(p => sha(path.join(project, p))), before);
});
test("unknown capability is rejected before any project file is created", async () => {
	await assert.rejects(cases.createCase({ caseId: "invalid-capability", capabilityIds: ["missing"] }), /CAPABILITY/);
	assert.equal(fs.existsSync(cases.caseRoot("invalid-capability")), false);
});
