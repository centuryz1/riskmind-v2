import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

// Enforce offline / zero-telemetry startup policy for enterprise & intranet safety
process.env.PI_OFFLINE = process.env.PI_OFFLINE || "1";
process.env.PI_SKIP_VERSION_CHECK = process.env.PI_SKIP_VERSION_CHECK || "1";
process.env.PI_TELEMETRY = process.env.PI_TELEMETRY || "0";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, "../..");
export const ABWANG_ROOT = path.resolve(REPO_ROOT, "..");

function firstExisting(candidates: string[], fallback: string): string {
	for (const p of candidates) {
		if (p && fs.existsSync(p)) return path.resolve(p);
	}
	return fallback;
}

export interface SampleDatasetPreset {
	id: string;
	name: string;
	description: string;
	datasetPath: string;
	dictionaryPath?: string;
	scoringSamplePath?: string;
	defaultGoal: string;
	segment?: string;
	purpose?: string;
	rowsHint?: number;
	colsHint?: number;
	source?: string;
	tags?: string[];
}

export interface AppConfig {
	host: string;
	port: number;
	repoRoot: string;
	v1Root?: string;
	workbenchRoot: string;
	uploadsRoot: string;
	agentDir: string;
	pythonExe: string;
	riskmindSrcDir: string;
	modelingConfigPath?: string;
	workerScriptPath: string;
	assetsBridgeScriptPath: string;
	notebookScriptPath: string;
	skillsDir: string;
	webDir: string;
	presets: SampleDatasetPreset[];
}

export function discoverPresets(): SampleDatasetPreset[] {
	const raw: SampleDatasetPreset[] = [
		{
			id: "synthetic-demo",
			name: "示例宽表（4000 行 · 快速体验）",
			description: "包含完整指标字典与新表评分样例的标准测试样本，适合快速体验数据体检、画图与评分卡全流程",
			datasetPath: path.join(ABWANG_ROOT, "riskmind_expert", "tests", "fixtures", "synthetic_wide.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "riskmind_expert", "tests", "fixtures", "synthetic_dictionary.csv"),
			scoringSamplePath: path.join(ABWANG_ROOT, "riskmind_expert", "tests", "fixtures", "synthetic_scoring.csv"),
			defaultGoal: "先检查数据质量与按月违约趋势，再对比树模型效果上限，并构建一版标准信用评分卡",
			segment: "通用演练",
			purpose: "A卡 · 快速验证",
			rowsHint: 4000,
			colsHint: 16,
			source: "riskmind_expert",
			tags: ["快速体验", "含字典", "含评分样例"],
		},
		{
			id: "sme-a-tax",
			name: "A · 小微税票贷标准宽表（6000 行）",
			description: "复用 v1 标准演练样本：税务与发票维度完整，含数据字典与 120 条无标签新表评分样本",
			datasetPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "A_小微税票贷_宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "A_小微税票贷_数据字典.csv"),
			scoringSamplePath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "A_小微税票贷_新表评分样本.csv"),
			defaultGoal: "围绕小微税票贷宽表开展质量体检、关键税票衍生特征探索，并交付标准评分卡",
			segment: "小微企业",
			purpose: "A卡 · 税票贷准入",
			rowsHint: 6000,
			colsHint: 32,
			source: "model_agent_v1",
			tags: ["小微税票贷", "含字典", "含评分样例"],
		},
		{
			id: "sme-b-individual",
			name: "B · 个体户经营贷标准宽表（6000 行）",
			description: "复用 v1 标准演练样本：个体工商户经营与征信宽表，含标准数据字典与新表评分样本",
			datasetPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "B_个体户经营贷_宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "B_个体户经营贷_数据字典.csv"),
			scoringSamplePath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "B_个体户经营贷_新表评分样本.csv"),
			defaultGoal: "排查个体户经营贷样本时点口径与贷后泄漏风险，探索核心风险特征并构建评分卡",
			segment: "个体工商户",
			purpose: "A卡 · 经营贷准入",
			rowsHint: 6000,
			colsHint: 26,
			source: "model_agent_v1",
			tags: ["个体经营贷", "含字典", "含评分样例"],
		},
		{
			id: "sme-c-supply",
			name: "C · 供应链应收账款宽表（6000 行）",
			description: "复用 v1 标准演练样本：核心企业链属交易与回款特征，含数据字典与新表评分样本",
			datasetPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "C_供应链应收账款_宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "C_供应链应收账款_数据字典.csv"),
			scoringSamplePath: path.join(ABWANG_ROOT, "model_agent_v1", "data", "sme_datasets", "C_供应链应收账款_新表评分样本.csv"),
			defaultGoal: "分析供应链应收账款样本的交易集中度与回款风险特征，构建稳健评分卡",
			segment: "供应链金融",
			purpose: "A卡 · 应收账款融资",
			rowsHint: 6000,
			colsHint: 26,
			source: "model_agent_v1",
			tags: ["供应链", "含字典", "含评分样例"],
		},
		{
			id: "sme-credit",
			name: "小微企业信贷样本（5000 行 · 50 列）",
			description: "含完整业务字段字典的小微风控宽表，适合做特征诊断、分布画图与评分卡建模",
			datasetPath: path.join(ABWANG_ROOT, "专项资料", "sme_dataset", "sme_credit_dataset.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "专项资料", "sme_dataset", "field_dictionary.csv"),
			defaultGoal: "探索小微企业样本的缺失规律与核心风险特征，画主要指标分布图，并构建正式信用评分卡",
			segment: "小微企业",
			purpose: "A卡 · 综合授信",
			rowsHint: 5000,
			colsHint: 50,
			source: "专项资料",
			tags: ["小微综合", "含字典"],
		},
		{
			id: "sme-ds1-preloan",
			name: "DS1 · 贷前准入评分卡宽表（2730 行）",
			description: "76 个字段的贷前准入宽表与配套 Excel 字典，覆盖工商、税务、征信多维准入指标",
			datasetPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "01_贷前准入评分卡", "DS1_贷前准入_数据宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "01_贷前准入评分卡", "DS1_贷前准入_数据字典.xlsx"),
			defaultGoal: "对贷前准入 76 维宽表做缺失与相关性诊断，筛选高价值稳定变量并构建准入评分卡",
			segment: "小微企业",
			purpose: "A卡 · 贷前准入",
			rowsHint: 2730,
			colsHint: 76,
			source: "测试数据",
			tags: ["贷前准入", "多维指标", "含字典"],
		},
		{
			id: "sme-ds2-tax",
			name: "DS2 · 税票贷专项准入宽表（2620 行）",
			description: "71 个字段的税票贷专项准入宽表，含税务申报与发票行为特征及数据字典",
			datasetPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "02_税票贷专项准入", "DS2_税票贷_数据宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "02_税票贷专项准入", "DS2_税票贷_数据字典.xlsx"),
			defaultGoal: "分析税票贷专项样本的涉税开票趋势与坏账分布，完成特征筛选与评分卡建模",
			segment: "小微企业",
			purpose: "A卡 · 税票贷专项",
			rowsHint: 2620,
			colsHint: 71,
			source: "测试数据",
			tags: ["税票贷", "含字典"],
		},
		{
			id: "sme-ds3-mortgage",
			name: "DS3 · 抵押类评分卡宽表（2606 行）",
			description: "61 个字段的抵押类业务宽表及数据字典，适合抵押物成数与经营还款能力联合建模",
			datasetPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "03_抵押类评分卡", "DS3_抵押_数据宽表.csv"),
			dictionaryPath: path.join(ABWANG_ROOT, "测试数据", "小微风控建模数据集", "03_抵押类评分卡", "DS3_抵押_数据字典.xlsx"),
			defaultGoal: "结合抵押类业务特征与经营指标开展数据诊断、分箱探索与评分卡构建",
			segment: "抵押经营",
			purpose: "A卡 · 抵押类评分",
			rowsHint: 2606,
			colsHint: 61,
			source: "测试数据",
			tags: ["抵押类", "含字典"],
		},
		{
			id: "skd-real",
			name: "数科贷业务宽表（5304 行）",
			description: "真实业务复杂宽表，含税务/财务期间多列与业务字典，适合排查口径问题与探索衍生特征",
			datasetPath: path.join(ABWANG_ROOT, "测试数据", "数科贷", "01_原始数据.xlsx"),
			dictionaryPath: path.join(ABWANG_ROOT, "测试数据", "数科贷", "数科贷数据字典.xlsx"),
			defaultGoal: "先排查数科贷宽表的口径问题与财务期间字段异常，画坏账率趋势图，再探索高价值衍生特征并建评分卡",
			segment: "科企 / 数科贷",
			purpose: "A卡 · 真实复杂宽表",
			rowsHint: 5304,
			source: "测试数据",
			tags: ["真实业务", "多期财报", "含字典"],
		},
		{
			id: "skd-80k",
			name: "数科贷大样本（8 万行）",
			description: "8 万行增强样本（.csv.gz 自动解压）与配套字典，适合验证大样本按月稳定性分析与评分卡开发",
			datasetPath: path.join(ABWANG_ROOT, "测试数据", "skd大样本", "数科贷_G3真实增强样本_80000行.csv.gz"),
			dictionaryPath: path.join(ABWANG_ROOT, "测试数据", "skd大样本", "数科贷_G3扩样样本_数据字典_v1.xlsx"),
			defaultGoal: "对 8 万行数科贷样本做按月稳定性与缺失分析，并开发稳健的信用评分卡",
			segment: "科企 / 数科贷",
			purpose: "A卡 · 大样本验证",
			rowsHint: 80000,
			source: "测试数据",
			tags: ["8万行大样本", "CSV.GZ", "含字典"],
		},
	];

	return raw
		.filter((item) => fs.existsSync(item.datasetPath))
		.map((item) => ({
			...item,
			dictionaryPath: item.dictionaryPath && fs.existsSync(item.dictionaryPath) ? item.dictionaryPath : undefined,
			scoringSamplePath:
				item.scoringSamplePath && fs.existsSync(item.scoringSamplePath) ? item.scoringSamplePath : undefined,
		}));
}

export function loadAppConfig(): AppConfig {
	const workbenchRoot = path.resolve(process.env.RISKMIND_V2_WORKBENCH || path.join(REPO_ROOT, "workbench"));
	const uploadsRoot = path.join(workbenchRoot, "_uploads");
	fs.mkdirSync(workbenchRoot, { recursive: true });
	fs.mkdirSync(uploadsRoot, { recursive: true });

	const pythonExe = firstExisting(
		[
			process.env.RISKMIND_V2_PYTHON || "",
			path.join(ABWANG_ROOT, "model_agent_v1", ".venv", "Scripts", "python.exe"),
			path.join(ABWANG_ROOT, "model_agent_v1", ".venv", "bin", "python"),
			path.join(ABWANG_ROOT, "riskmind_expert", ".venv", "Scripts", "python.exe"),
		],
		"python",
	);

	const riskmindSrcDir = firstExisting(
		[
			process.env.RISKMIND_MODELING_SRC || "",
			path.join(ABWANG_ROOT, "riskmind_expert", "src"),
		],
		path.join(ABWANG_ROOT, "riskmind_expert", "src"),
	);

	const modelingCfg = path.join(ABWANG_ROOT, "riskmind_expert", "config", "modeling.yaml");
	const v1Candidate = process.env.RISKMIND_V1_ROOT || path.join(ABWANG_ROOT, "model_agent_v1");

	return {
		host: process.env.RISKMIND_V2_HOST || "127.0.0.1",
		port: Number(process.env.RISKMIND_V2_PORT || "8820"),
		repoRoot: REPO_ROOT,
		v1Root: fs.existsSync(v1Candidate) ? path.resolve(v1Candidate) : undefined,
		workbenchRoot,
		uploadsRoot,
		agentDir: process.env.PI_CODING_AGENT_DIR || getAgentDir(),
		pythonExe,
		riskmindSrcDir,
		modelingConfigPath: fs.existsSync(modelingCfg) ? modelingCfg : undefined,
		workerScriptPath: path.join(REPO_ROOT, "python_worker", "kernel_server.py"),
		assetsBridgeScriptPath: path.join(REPO_ROOT, "python_worker", "assets_bridge.py"),
		notebookScriptPath: path.join(REPO_ROOT, "python_worker", "notebook_export.py"),
		skillsDir: path.join(REPO_ROOT, "skills"),
		webDir: path.join(REPO_ROOT, "server", "web"),
		presets: discoverPresets(),
	};
}
