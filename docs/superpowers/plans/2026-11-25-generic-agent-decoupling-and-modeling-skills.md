# 通用 Agent 清理与建模 Skill 示例 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** 解除默认 Agent 与旧建模流程的耦合，再用可选的评分卡和 XGBoost Skill 实际证明领域能力可独立接入。

**Architecture:** 保留 Pi 会话和通用交互，提取独立的工作区工具、Python 执行、项目存储和成果视图。能力清单只声明 Skill 和资源，项目按 ID 显式启用；算法、预处理与建模校验放在能力目录中。

**Tech Stack:** Pi 1.6.0、Node.js ≥ 24.15.0、TypeScript、Python、pandas、NumPy、matplotlib；示例额外使用 scikit-learn 和 XGBoost。

**Spec:** `C:/Users/century/Desktop/abwang/riskmind_v2/docs/superpowers/specs/2026-11-25-generic-agent-decoupling-design.md`，含本轮评分卡与 XGBoost 补充范围。

**Execution:** 用户已审阅并选择在当前 `codex/agent-interactions` 目录直接实现，保留已有未提交源码的独立备份和校验和，结束后由一个新的 gpt-6.1-sol max 审阅上下文做整体复核。不创建工作树，不推送或合并。

## Global Constraints

- 继续使用 Pi 1.6.0；保留的遥测插件要求 Node.js ≥ 24.15.0。
- 不删除相邻 `model_agent_v1`、`riskmind_expert`、现有业务数据、模型产物或会话历史。
- 核心代码不导入旧建模扩展、CLI runner 或 v1 资产桥接。
- 本次执行能力范围仍为持久 Python 与项目文件操作；现有外部子进程限制继续生效。
- 默认领域 Skill 集合为空，普通项目不自动启用评分卡或 XGBoost。
- 宿主控制的运行状态、会话文件、附件索引、项目元数据和运行账本不属于 Agent 的可写路径。
- Python 选择顺序为 `RISKMIND_V2_PYTHON`、本仓库 `.venv`、系统 PATH。
- 保留 `ask_user`、等待真实回答、暂停、恢复、取消、重启恢复和分支隔离。
- 旧流程的执行入口在默认运行配置下返回 HTTP 410；历史成果只读。
- 通用新项目不因固定文件名或旧 split manifest 自动进入评分卡流程。
- 旧项目与不兼容会话可查看，不自动续接旧模型任务，不原地修改旧决策或模型产物。
- 验证结果区分合成数据、脚本化模型传输、真实 LLM 和业务验收。

## Review Focus

- 工作目录通过 Windows junction 指向 D 盘；文件权限检查须解析真实路径，链接不能逃逸项目或已启用资源目录。归属 Task 1。
- 旧项目中存在留出集或待审批任务；读取页面不能创建可执行通用会话或修改任何旧业务状态。归属 Task 2、Task 4。
- 能力清单含未知 ID、重复 Skill 或目录穿越；创建项目前明确拒绝，不偷偷退回默认资源。归属 Task 3。
- 项目正在等待、暂停或恢复时接收附件或切换分支；会话、答案和文件归属仍一致。归属 Task 4、Task 5。
- 建模输入含标签特征、重叠主体、晚于验证期的训练样本或未知分类；脚本拒绝泄漏输入，预测使用训练期预处理。归属 Task 7。

## 文件职责

- `extensions/agent-workspace/`：通用文件边界、输出处理、Python 客户端和工具注册。
- `python_worker/project_kernel.py`、`project_notebook_export.py`：通用执行、资源脚本加载与 Notebook。
- `server/project-storage.ts`：通用元数据、文件来源、清单、旧项目只读识别。
- `server/capabilities.ts`：发现与校验能力清单，解析已启用 Skill 和只读资源目录。
- `server/case-service.ts`：保留现有项目服务接口，使用通用存储，不调用旧 CLI。
- `server/session-host.ts`：通用资源与工具装配，保留模型、会话和交互生命周期。
- `server/config.ts`、`settings-service.ts`、`assets-service.ts`、`index.ts`：通用配置、偏好、项目资产和 API。
- `server/web/`：保留对话和附件交互，改用通用项目、文件、成果与能力展示。
- `capabilities/tabular-risk-modeling/`：两个 Skill、共用校验、训练/预测/评估代码、合成数据演示与可选依赖。
- 原建模扩展、旧 Python worker、旧资产桥接与领域 Skill：保留为隔离源码，默认不加载；被通用代码替换的旧配置实现另存到隔离目录。

### Task 1: 通用工作区边界与 Python 执行

**Files:** Create `extensions/agent-workspace/{guardrails,index,python-kernel-client}.ts`、`python_worker/{project_kernel,project_notebook_export}.py`；Test `tests/ts/workspace.test.ts`、`tests/py/test_project_kernel.py`。

**Interfaces:**
- `WorkspaceOptions { caseRoot: string; resourceRoots: string[] }`。
- `assertWorkspaceReadAllowed(options, path): GuardCheckResult`；`assertWorkspaceWriteAllowed(options, path): GuardCheckResult`；写入仅限 `workspace/`、`scratch/` 的非宿主记录路径。
- `KernelManager(pythonExe, workerScriptPath)`，保留 `get(caseRoot, resourceRoots?)`、`invalidateCaseCache(caseRoot)`、`disposeAll()`。
- `createAgentWorkspaceExtension({workbenchRoot,caseId,pythonExe,workerScriptPath,notebookScriptPath,kernelManager,resourceRoots,onCaseUpdate}): ExtensionFactory`。
- 内核提供 `load_table(path)`、`load_dictionary()`、`list_raw_files()`、`load_raw_df(name)`、`save_chart(...)`、`load_resource_script(path)`；执行结果保留 stdout、stderr、error、charts、cell_index，取消旧 split 状态含义。

- [x] 写权限回归测试：`workspace/src/model.py` 可写；`inputs/`、`runtime/agent-interactions.json`、`scratch/sessions/`、Notebook 与附件账本不可写；链接和跨项目路径被拒绝。
- [x] 写执行测试：任意表格路径和 `evaluation.parquet` 在通用项目可读；代码、输出、图表可保存；Python 不能修改宿主状态、调用本机控制 API 或启动外部子进程；未启用能力的资源不可加载。
- [x] 运行新测试观察预期失败：`node --import tsx --test tests/ts/workspace.test.ts`、`python -m pytest tests/py/test_project_kernel.py -q`。
- [x] 实现上述边界、通用工具和 worker，复用图表、输出截断与脱敏逻辑；不导入旧建模扩展。
- [x] 重跑两组测试并核对真实输出，提交本任务文件；在记录中标明原始源码与本次增量的边界。

### Task 2: 通用项目存储与历史只读

**Files:** Create `server/project-storage.ts`；Modify `server/case-service.ts`；Test `tests/ts/projects.test.ts`。

**Interfaces:**
- `GENERIC_RUNTIME_PROFILE = "generic-agent/v1"`。
- `ProjectMetadata { schema_version: "2.0"; case_id: string; runtime_profile: string; goal: string; created_at: string; capability_ids: string[] }`。
- `readProjectMetadata(root)`、`isLegacyProject(root)`、`assertMutableProject(root)`；无通用标识的旧项目返回只读状态。
- 保留 `CaseService.caseRoot`、`listCases`、`createCase`、`attachDataset`、`attachDictionary`、`uploadRawFiles`、`deleteRawFile`、`getCaseDetail`、`exportNotebook`；`createCase` 输入增加 `capabilityIds?: string[]`。
- `getCaseDetail` 返回通用 `snapshot`、`dataFiles`、`charts`、`cells`、`artifacts`、`capabilities`；历史报告与成果从旧目录只读收集。文件下载通过真实路径检查。

- [x] 写项目测试：有/无输入都无需旧引擎即可创建；元数据无建模 phase/确认/选模字段；上传压缩表格、字典和附件保持来源与 SHA；文件变更不删除旧业务决策。
- [x] 写旧项目测试：创建旧 case.json、会话、决策与模型文件，访问详情前后 SHA 一致；修改 API 返回明确只读错误。
- [x] 运行 `node --import tsx --test tests/ts/projects.test.ts` 观察失败。
- [x] 实现通用存储、输入转换和成果清单，移出 `runRiskMindCli` 与建模 snapshot 导入；通用输入替换只维护当前文件版本和缓存。
- [x] 重跑项目测试，提交本任务文件并记录增量。

### Task 3: 独立配置、能力发现与通用设置

**Files:** Create `server/capabilities.ts`；Modify `server/config.ts`、`server/settings-service.ts`、`requirements.txt`；将旧建模配置函数另存到 `extensions/riskmind-modeling/settings.ts` 并修正旧扩展的局部导入；Test `tests/ts/config-capabilities.test.ts`。

**Interfaces:**
- `CapabilityDefinition { id: string; name: string; description: string; root: string; skillPaths: string[] }`；清单文件为 `capability.json`，Skill 路径相对能力根目录。
- `discoverCapabilities(directory): CapabilityDefinition[]`、`resolveCapabilities(catalog, ids): {items,skillPaths,resourceRoots}`。
- `AppConfig` 使用通用 Python、项目、worker、Notebook、能力目录和额外 Skill 路径配置；取消 v1/expert 的隐式字段与发现。
- 通用设置读取、更新 `preferences`；保留旧设置文件中的未应用领域字段，启动和普通保存不生成 `_effective_modeling.yaml`。

- [x] 写配置测试：旧目录和环境变量不影响默认核心；默认无领域 Skill；显式 Python 路径优先；不存在的显式环境给出明确错误。
- [x] 写清单测试：未知 ID、重复 ID/Skill、越界和符号链接被拒绝；清单可组合启用，普通项目返回空资源列表；旧设置字段原样保留。
- [x] 运行 `node --import tsx --test tests/ts/config-capabilities.test.ts` 观察失败。
- [x] 实现通用配置和能力发现，核心依赖只包含实际使用的 Python 库，模型依赖放入能力目录。
- [x] 重跑本任务测试及 `npm run typecheck`，提交本任务文件并记录增量。

### Task 4: Pi 会话装配与旧任务隔离

**Files:** Modify `server/session-host.ts`、`extensions/agent-interactions/index.ts`；Test `tests/ts/generic-agent.test.ts`、`tests/ts/agent-interactions.test.ts`。

**Interfaces:**
- 会话装配只调用 Task 1 的工作区扩展、现有交互扩展和 Task 3 的已启用资源解析。
- 会话记录运行配置标识与资源归属；`getConversationView` 对旧项目返回历史只读视图，不启动 Python 或可执行 Pi 会话。
- 新通用会话继续沿用现有 `sendChat`、`answerUser`、`controlSession`、`fork`、`switchSession` API；不兼容的旧会话不能自动续跑。

- [x] 写真实 Pi + HTTP 测试：普通会话工具和模型请求不含 `riskmind_cli`、`request_confirmation`、`set_project_modeling_params` 或旧流程提示；可执行 Python 和文件任务。
- [x] 写资源测试：启用测试能力只增加 Skill 描述和只读目录，工具列表一致；模型实际能读取 Skill 和调用配套脚本。
- [x] 写历史测试：访问旧会话不重放工具，旧待审批任务不可续接；新通用会话可重启恢复同一问题与答案。
- [x] 运行 `node --import tsx --test tests/ts/generic-agent.test.ts` 观察失败。
- [x] 实现通用装配与历史隔离；保留模型端点校验、附件预检、SSE、并发与续接行为。
- [x] 运行本任务测试及完整交互测试，提交本任务文件并记录增量。

### Task 5: 附件、项目资产与 HTTP 路由

**Files:** Modify `server/chat-attachments.ts`、`server/assets-service.ts`、`server/index.ts`；Test `tests/ts/guardrails.test.ts`、`tests/ts/chat-attachments.test.ts`、`tests/ts/generic-agent.test.ts`。

**Interfaces:**
- 保留现有附件上传、原文件下载和模型传输格式；文件授权使用通用工作区检查，不调用建模 split guard。
- `GET /api/v2/capabilities` 返回可选能力目录；新项目请求接受 `capabilityIds`，在文件写入前校验。
- `GET .../artifacts` 和 `GET .../files?path=...` 返回当前项目成果及授权文件下载。
- `confirm`、`score` 等旧执行路由返回 HTTP 410；资产服务只读取当前工作台项目和能力清单，不创建 v1 bridge。

- [x] 修改旧默认流程断言并添加测试：无旧目录仍可启动、创建带文件项目；无建模 YAML；旧执行入口停用；成果下载拒绝越界和链接逃逸。
- [x] 更新 split 附件用例为通用行为，保留附件归属、去重、原文件变更、视觉模型及错误恢复断言；另覆盖旧项目只读拒绝。
- [x] 运行针对性测试观察新增行为失败。
- [x] 实现路由与资产服务；移出旧引擎启动日志、全局建模设置和领域查询的默认依赖。
- [x] 运行相关测试及 `npm run typecheck`，提交本任务文件并记录增量。

### Task 6: 通用 Web 工作台与能力选择

**Files:** Modify `server/web/index.html`、`app.js`、`styles.css`；按需要新增独立的通用成果渲染模块；Test `tests/ts/generic-agent-web.test.ts`，保留现有附件和交互 Web 测试。

**Interfaces:**
- 创建项目对话框显示通用项目目标、可选文件和能力多选；默认均不选。
- 项目视图读取 Task 2 的通用详情和 Task 5 的能力/成果 API；旧项目展示历史只读状态。
- 主视图保留对话、图表、运行记录、文件成果与下载；设置仅展示通用偏好和环境。

- [x] 写 Web 行为测试：默认无评分卡流程入口，能选择能力并提交 ID，成果与代码文件可展示下载，历史只读时禁用执行；问题与附件草稿恢复仍有效。
- [x] 运行新 Web 测试观察失败。
- [x] 修改界面、欢迎内容、状态和设置；原领域资产渲染源码可留存，但默认页面不加载或触发旧领域 API。
- [x] 重跑通用 Web、交互 Web 和附件 Web 测试，提交本任务文件并记录增量。

### Task 7: 评分卡和 XGBoost Skill 与真实脚本

**Files:** Create `capabilities/tabular-risk-modeling/capability.json`、`requirements.txt`、`skills/{scorecard-modeling,xgboost-modeling}/SKILL.md`、`scripts/{shared,train_scorecard,train_xgboost,demo}.py`、`references/modeling-contract.md`；Test `tests/py/test_modeling_skills.py`、`tests/ts/modeling-skills.test.ts`。

**Interfaces:**
- 清单 ID 为 `tabular-risk-modeling`，声明两个 Skill 相对路径；普通项目默认不启用。
- `train_scorecard.train` 和 `train_xgboost.train` 的共同签名为 `train(train_path: str | Path, validation_path: str | Path, target: str, features: list[str], output_dir: str | Path, *, id_column: str | None = None, time_column: str | None = None, params: dict | None = None) -> dict`；返回模型清单、输入校验和与开发验证指标。
- `shared.predict(model_dir: str | Path, frame: pd.DataFrame) -> np.ndarray` 使用已保存预处理和模型；`shared.evaluate(model_dir: str | Path, test_path: str | Path, target: str) -> dict` 按模型清单中的主体、时间与特征约束核验冻结模型和样本隔离，保存独立测试结果。
- 评分卡仅在训练集拟合数值分箱、分类 WOE、LR 和刻度，保存可预测 JSON；未知分类使用训练期定义的中性回退。XGBoost 仅在训练集拟合缺失处理、分类编码和模型，保存模型及预处理。
- `demo.run(output_dir: str | Path) -> dict` 生成固定种子的合成数据，明确分为训练、开发验证和最终测试；两类模型使用同一划分，并真实保存、加载和预测。

- [x] 写校验与预测测试：拒绝标签/id/time 入模、无效标签、重叠主体和不满足时序的数据；验证集极端值不改变训练期分箱；未知类别可预测；高违约概率对应较低评分。
- [x] 写产物测试：模型保存/加载预测一致，冻结校验和不匹配时拒绝评估，同一模型和测试输入重复评估复用结果；示例真实训练两种模型，输出 AUC/KS 和输入、模型 SHA，不预设业务成绩。
- [x] 写 Pi 资源集成测试：能力关闭时不出现两个 Skill，开启后能读取 Skill、加载脚本并产生实际模型文件；核心工具列表不变。
- [x] 运行 `python -m pytest tests/py/test_modeling_skills.py -q` 和 `node --import tsx --test tests/ts/modeling-skills.test.ts` 观察失败。
- [x] 实现 Skill、脚本和文档；方法指导保持开放，配套代码可按任务适配，必需校验留在脚本内；不规定所有建模只能采用这两个示例。
- [x] 重跑本任务测试并实际执行 `demo.run`，核对保存/加载结果，提交本任务文件并记录增量。

### Task 8: 完整验证、浏览器验收与交付

**Files:** Modify `README.md`、`package.json`、本计划；证据保存在本任务独立目录，不修改其他任务的文档或记录。

- [x] 更新启动、独立 Python、可选能力、新项目启用、两个模型示例、历史只读与当前限制说明。
- [x] 运行 `npm run typecheck`、`npm run test:ts`、`python -m pytest tests/py -q`；查看完整摘要，对新增回归负责，旧领域测试保持隔离而非整批跳过。
- [x] 启动独立验证服务，实际操作空白项目、代码执行、附件、问题/续接、图表、Notebook、能力选择和两类模型成果下载；不打断其他正在运行的服务。
- [x] 对照原始源码备份和 SHA，检查旧数据与其他未提交工作没有被覆盖；检查默认核心的源码依赖和实际模型请求均不含旧流程。
- [x] 交给一个新审阅上下文复核本次增量、设计和验收证据；修复确认的验收缺陷并重跑相关验证，记录未采用的可选改进。
- [x] 核实任务全部通过后记录最终状态和本地提交；不推送、合并或删除共享工作目录。交付清楚说明扩展启用方式、真实产物和验证范围。

2026-11-26：Tasks 1–8 完成。最终相同命令门禁通过 typecheck、TypeScript 178/178、Python 48/48，零跳过；修复提交 `4268ae3` 的独立源码归档通过 typecheck、TypeScript 155/155、Python 44/44。独立聚焦复核确认初审四项 Important 与 junction 别名 Minor 均已关闭，无新增确认缺陷或暂缓项。保留先前一次附件测试进程提前退出及后续通过证据，不宣称已定位其根因。

交付与全部裁决记录：[验证记录](D:/Codex/RiskMind/generic-agent-decoupling-20261125/validation.md)、[聚焦复核](D:/Codex/RiskMind/generic-agent-decoupling-20261125/focused-final-review.md)、[裁决与代价](D:/Codex/RiskMind/generic-agent-decoupling-20261125/rulings.md)。建模与模型传输验证分别使用合成数据、本地脚本化提供方，不代表真实 LLM 或业务验收。当前分支和共享目录保留，未推送或合并。
