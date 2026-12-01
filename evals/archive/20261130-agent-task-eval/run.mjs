import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const [caseDirectory, outputDirectory] = process.argv.slice(2);
const source = path.resolve(caseDirectory);
const out = path.resolve(outputDirectory);
fs.mkdirSync(out, { recursive: true });
const read = name => JSON.parse(fs.readFileSync(name, "utf8"));
const expected = read(path.join(source, "expected.json"));
const provider = "deepseek";
const modelId = "deepseek-flash";
const caseId = "agent-task-eval";
const root = path.join(out, "workbench", caseId);
const stateFile = path.join(root, "workspace", "scorecard", "project.json");
const report = { scenario: expected.scenario, trial: expected.trial, root, synthetic: true, events: [], requests: [], restarts: [] };
const save = () => fs.writeFileSync(path.join(out, "progress.json"), JSON.stringify(report, null, 2));
const note = event => { report.events.push({ time: new Date().toISOString(), ...event }); save(); };
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

process.env.RISKMIND_V2_WORKBENCH = path.join(out, "workbench");
process.env.RISKMIND_V2_TELEMETRY = "0";
const fromRepo = name => pathToFileURL(path.resolve(name));
const { loadAppConfig } = await import(fromRepo("server/config.ts"));
const { createRiskMindServer } = await import(fromRepo("server/index.ts"));
const base = loadAppConfig();
const recovery = expected.scenario === "recovery";
const research = expected.scenario === "file-research";
let stub;
const config = { ...base, host: "127.0.0.1", port: 0, vknow: base.vknow && { ...base.vknow, writeKey: undefined } };
if (recovery) {
    stub = http.createServer((req, _res) => req.resume());
    await promisify(stub.listen.bind(stub))(0, "127.0.0.1");
    config.vknow = { baseUrl: "http://127.0.0.1:" + stub.address().port, expertDataset: "synthetic-expert",
        experimentDataset: "synthetic-experiments", readOnlyKey: "synthetic-test", timeoutMs: 300 };
}

let app, session, unsubscribe, address, casesUrl, pause, budgetStop;
let modelMessages = 0;
let sawTimeout = false;
const toolBudget = 32;
async function request(url, body, returnsBytes = false) {
    const response = await fetch(url, body === undefined ? { signal: AbortSignal.timeout(30_000) } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw Error("HTTP " + response.status + " " + (await response.text()).slice(0, 500));
    return returnsBytes ? Buffer.from(await response.arrayBuffer()) : response.json();
}
const post = (route, body) => request(address + route, body);
const control = action => post("/session/" + action, { sessionId: session.sessionId });
const activeScope = () => {
    if (!fs.existsSync(stateFile)) return null;
    const state = read(stateFile);
    return state.active && { revision: state.active, ...state.versions[state.active] };
};

async function open() {
    app = createRiskMindServer(config);
    await promisify(app.server.listen.bind(app.server))(0, "127.0.0.1");
    casesUrl = "http://127.0.0.1:" + app.server.address().port + "/api/v2/cases";
    address = casesUrl + "/" + caseId;
}

async function close() {
    unsubscribe?.();
    if (app) await app.close();
    app = undefined;
}

async function connect() {
    ({ runtime: { session } } = await app.sessionHost.ensureSession(caseId));
    unsubscribe = session.subscribe(event => {
        if (event.type === "tool_execution_start") {
            const args = event.args;
            note({ type: "tool_start", tool: event.toolName, id: event.toolCallId, label: args?.label,
                code: event.toolName === "python_exec" ? args?.code : undefined,
                fit: event.toolName === "deliver_scorecard_baseline" ? Boolean(args?.fit) : undefined });
        }
        if (event.type === "tool_execution_end") {
            const status = event.result?.details?.vknowStatus;
            note({ type: "tool_end", tool: event.toolName, id: event.toolCallId, error: event.isError,
                status, sources: event.result?.details?.vknowSources?.map(item => item.id),
                text: (event.result?.content || []).map(item => item.text || "").join("\n").slice(0, 1800) });
            sawTimeout ||= status === "timeout";
            if (recovery && sawTimeout && !pause && event.toolName === "python_exec") {
                const scope = activeScope();
                if (scope && !scope.baseline) {
                    report.restarts.push({ from: session.sessionId, revisionBefore: scope.revision, after: "scope_recorded" });
                    pause = control("pause");
                    pause.catch(() => {});
                }
            }
        }
        if (event.type !== "message_end") return;
        const message = event.message;
        if (message.role === "custom" && message.customType === "riskmind_scorecard_delivery") {
            note({ type: "delivery", text: message.content });
        }
        if (message.role === "assistant") {
            note({ type: "model", stop: message.stopReason, error: message.errorMessage, usage: message.usage,
                text: message.content.filter(block => block.type === "text").map(block => block.text).join("\n") });
            if (++modelMessages >= toolBudget && message.stopReason === "toolUse" && !budgetStop) {
                budgetStop = control("cancel");
                budgetStop.catch(() => {});
                note({ type: "budget_stop", modelMessages });
            }
        }
    });
}

async function run(action) {
    let off, timer;
    const settled = new Promise((resolve, reject) => {
        off = session.subscribe(event => { if (event.type === "agent_settled") resolve(); });
        timer = setTimeout(() => reject(Error("Agent did not settle within 180 seconds")), 180_000);
    });
    settled.catch(() => {});
    try {
        await action();
        await settled;
        if (budgetStop) await budgetStop;
        return await request(address + "/interactions");
    } finally {
        clearTimeout(timer);
        off?.();
    }
}

try {
    await open();
    const project = { caseId, goal: expected.prompt };
    if (!research) {
        project.datasetPath = path.join(source, "materials", "applications.csv");
        project.dictionaryPath = path.join(source, "materials", "dictionary.csv");
        report.datasetSha256 = digest(fs.readFileSync(project.datasetPath));
        report.dictionarySha256 = digest(fs.readFileSync(project.dictionaryPath));
    }
    await request(casesUrl, project);
    let attachmentIds;
    if (research) {
        const body = new FormData();
        for (const name of expected.files) {
            body.append("files", new Blob([fs.readFileSync(path.join(source, "materials", name))], { type: "text/plain" }), name);
        }
        const response = await fetch(address + "/attachments", { method: "POST", body, signal: AbortSignal.timeout(30_000) });
        if (!response.ok) throw Error("Attachment upload failed with HTTP " + response.status);
        report.attachments = (await response.json()).attachments;
        assert.equal(report.attachments?.length, expected.files.length, "Attachment upload returned an incomplete receipt");
        attachmentIds = report.attachments.map(item => item.id);
    }
    await connect();
    report.initialSession = session.sessionId;
    report.activeToolsAtStart = session.getActiveToolNames();
    const initialRun = await run(async () => {
        const accepted = await post("/chat", { message: expected.prompt, provider, modelId, attachmentIds });
        assert.ok(accepted.accepted);
    });
    let view = initialRun;
    if (pause) {
        assert.equal((await pause).status, "paused");
        await close();
        await open();
        await connect();
        const checkpoint = report.restarts[0];
        checkpoint.to = session.sessionId;
        checkpoint.revisionRecovered = activeScope()?.revision;
        view = await run(() => control("resume"));
    }
    while (view.status === "waiting_user" && view.request?.questions?.length) {
        const { id, questions } = view.request;
        const requestEvidence = { id, time: new Date().toISOString(), questions, answered: false };
        report.requests.push(requestEvidence);
        save();
        if (!expected.approved_answer || report.requests.length > 1 || !questions.every(item =>
            /flag|标签|逾期|表现期|坏样本|违约|成熟|事件/.test(item.question))) break;
        requestEvidence.answered = true;
        requestEvidence.answer = expected.approved_answer;
        note({ type: "simulated_answer" });
        view = await run(() => post("/interactions/" + encodeURIComponent(id) + "/answer", {
            sessionId: session.sessionId, answers: Object.fromEntries(questions.map(item => [item.id, expected.approved_answer])),
        }));
    }
    report.interaction = view.status;
    const final = await request(address);
    report.model = final.conversation.activeModel;
    assert.equal(report.model?.provider, provider);
    assert.equal(report.model?.id, modelId);
    report.finalSession = final.conversation.sessionId;
    report.scope = activeScope();
    report.artifacts = (final.detail.artifacts || []).map(item => item.path);
    report.documents = [];
    if (research) {
        for (const file of report.artifacts.filter(item => item.startsWith("workspace/") && item.endsWith(".md"))) {
            const bytes = await request(address + "/files?path=" + encodeURIComponent(file), undefined, true);
            report.documents.push({ path: file, downloadedSha256: digest(bytes) });
        }
    }
    report.validation = [];
    for (const receiptPath of report.artifacts.filter(item => item.endsWith("/development-verification.json"))) {
        const receipt = read(path.join(root, receiptPath));
        const csv = await request(address + "/files?path=" + encodeURIComponent(receipt.predictions), undefined, true);
        report.validation.push({ path: receiptPath, receipt, downloadedSha256: digest(csv) });
    }
    save();
    console.log(JSON.stringify({ case: path.basename(source), status: report.interaction, questions: report.requests.length,
        receipts: report.validation.length, modelMessages, restarts: report.restarts.length }));
} catch (error) {
    report.error = error instanceof Error ? error.message : String(error);
    save();
    console.error(path.basename(source), report.error);
    process.exitCode = 1;
} finally {
    await close();
    if (stub) {
        stub.closeAllConnections();
        await promisify(stub.close.bind(stub))();
    }
}
