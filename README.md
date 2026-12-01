# RiskMind v2 · 通用 Coding Agent 工作台

基于 **Pi 1.6.0** 的项目工作台。Agent 围绕用户目标读取文件、编写和运行 Python、生成图表与文件成果；专属方法通过项目可选的能力包接入。

代码仓库：[centuryz1/riskmind-v2](https://github.com/centuryz1/riskmind-v2)。

## 当前能力

- **项目与代码**：空白项目即可开始；输入保存在 `inputs/`，项目代码、报告和模型保存到 `workspace/`，运行中间文件保存在 `scratch/`。
- **持久 Python**：同一项目保留变量和执行上下文，支持表格读取、代码执行、图表回传、运行记录和带图表的 Notebook 导出。
- **对话与附件**：支持文件拖入、文件选择和截图粘贴。失败保留草稿，模型请求失败可以恢复原消息重试；附件按项目与会话保存并核对原文件内容。
- **用户交互**：Agent 使用 `ask_user` 提问，支持选项和自由输入；真实回答后续接同一任务。支持暂停、继续、取消、服务重启恢复及对话分支。
- **通用插件**：接入 Pi 网页检索、公共网页与 PDF 读取、文档读取和本地执行遥测；用法、固定版本及读取范围见 [插件说明](docs/pi-plugins.md)。
- **按任务加载能力**：Agent 根据任务选择已安装的能力包（表格风险建模、数据体检与 EDA、贷中贷后监控与策略分析），读取 Skill 后加载对应的只读脚本和声明的工具。
- **推理、检索与记忆**：支持按模型能力切换思考深度（`off`/`low`/`medium`/`high`）并折叠展示；支持项目内安全检索（`dev_glob`/`dev_grep`）以及通过 `workspace/project-memory.md` 自动延续跨轮关键口径；支持接入本地模型资产库只读查询工具（`search_model_assets`）。
- **实验台与成果**：记录锚点、诊断、消融、父子关系、当前研究基准和证据；右侧画布支持 Markdown、CSV/TSV、JSON、代码和图片的在线预览，以及经验卡正文审核编辑。
- **运行追踪**：本地 SQLite 保存新增运行；已归档的追踪快照可随仓库换机查看，并按运行 ID 与本机新增记录合并。
- **历史查看**：旧项目和不兼容会话只读，可切换查看同项目的历史和下载成果；通用项目可返回兼容会话继续工作。

当前代码执行范围是持久 Python 和项目文件操作，尚未提供任意 Shell 执行。文件和 Python 具有应用层路径检查、宿主状态保护、脱敏与长输出截断；这些检查不等同于操作系统沙箱。

## 快速开始（拿到仓库后三步）

2026 年 12 月 2 日演示使用固定标签 `demo-2026-12-02-ready`。此前的 `demo-2026-12-02` 保留为修复前快照。仓库自带四个合成业务案例，以及早期示例和历史 Agent 评测。业务案例包括 **16 条实验/诊断记录、5 份原始会话、33 张展示图表**，并保留输入版本、Notebook、冻结模型、开发/OOT 逐笔预测、回执、经验卡草稿和长工具输出。重复图片和旧草稿仍保留在历史中。

演示环境：**Node.js ≥ 24.15.0**、**Python 3.11 或 3.12**（推荐 3.12，安装时勾选 “Add to PATH”）。Python 演示依赖固定在 `requirements-demo.lock.txt`，避免重新安装时改变计算环境。

```powershell
git clone -c core.longpaths=true --branch demo-2026-12-02-ready --single-branch https://github.com/centuryz1/riskmind-v2.git D:\rmv2
cd D:\rmv2
```

> 若本地已克隆 `main` 分支，直接执行 `git pull` 即可同步最新版本。`D:\rmv2` 应是尚未存在的新目录。Windows 建议使用这种短路径。

1. **双击 `setup_v2.cmd`** — 自动装固定依赖、建 `.venv`、编译 Pi，并核对演示文件与冻结模型。
2. **双击 `start_v2.cmd`** — 启动并打开 `http://127.0.0.1:8820/`。
3. **看演示**：选择 `供应链订单贷-演示`、`微业贷-演示`、`票税贷-演示` 或 `科企贷-演示`，查看历史聊天、实验台、图表、模型成果和运行追踪。票税贷包含两个会话，可在历史列表切换。

> 不配模型也能打开界面和浏览全部历史聊天记录；要让 Agent 真正回答问题，需要第 4 步。

4. **配置模型（可选）**：复制 `config/models.example.json` 到 `%USERPROFILE%\.pi\agent\models.json`，把 `baseUrl`、`apiKey` 和 `models[0].id` 换成你自己的 OpenAI 兼容服务。改了 model id 的话，同步改 `%USERPROFILE%\.pi\agent\settings.json` 里的 `defaultModel`，或在界面里重新选一次模型。

`setup_v2.cmd` 安装依赖并构建本地文件；校验阶段只读核对演示记录，失败会显示具体原因。它不会初始化或覆盖已有项目。详细演示路线、验证记录和已知限制见 [演示交接说明](docs/demo-handoff-2026-12-02.md)。

票税贷实验台当前为用户改选的 **EXP02**；已有冻结评分卡仍为此前的 13 特征版本，尚无 EXP02 重训和独立 OOT 交付记录。微业贷锚点的 OOF 指标保留在原 Notebook/会话里，原运行未单独保存其逐笔 OOF 概率。合成案例和历史评测用于展示流程，不代表真实业务效果。

## 安装与启动（手动步骤）

演示需要 Node.js ≥ 24.15.0 和 Python 3.11/3.12。固定版本的遥测插件使用 Node.js 内置 SQLite。

```powershell
cd D:\rmv2
npm ci --ignore-scripts
python -m venv .venv
$riskmindPython = (Resolve-Path '.venv\Scripts\python.exe').Path
& $riskmindPython -m pip install -r requirements-demo.lock.txt
& $riskmindPython -m pip check
$env:RISKMIND_V2_PYTHON = $riskmindPython
npm run build:pi
npm run demo:verify
npm start
```

也可双击 `start_v2.cmd`，默认访问 `http://127.0.0.1:8820/`。启动入口在服务就绪后打开浏览器，同项目已经运行时复用现有服务。模型请求读取 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`，并保留模型配置中的代理排除规则。安装脚本按显式 `RISKMIND_V2_PYTHON`、本仓库 `.venv`、Windows Python Launcher、系统 PATH 检测 Python 3.11/3.12；服务按显式解释器、本仓库 `.venv`、系统 PATH 选择解释器。服务使用本机 Pi 模型配置（默认 `~/.pi/agent/models.json`）；模型接口、凭据与可用模型需要实际配置。

| 环境变量 | 用途 |
| --- | --- |
| `RISKMIND_V2_PYTHON` | 已安装所需依赖的 Python 可执行文件绝对路径 |
| `RISKMIND_V2_WORKBENCH` | 项目和上传文件根目录，默认本仓库 `workbench/` |
| `RISKMIND_V2_HOST` / `RISKMIND_V2_PORT` | 默认 `127.0.0.1` / `8820` |
| `PI_CODING_AGENT_DIR` | Pi 模型与运行配置目录 |
| `RISKMIND_V2_CAPABILITIES` | 能力清单目录，默认本仓库 `capabilities/` |
| `RISKMIND_V2_SKILLS` | 显式添加的全局 Skill 路径；Windows 用分号分隔，默认空 |
| `RISKMIND_V2_TELEMETRY` | 默认启用项目本地运行追踪；设为 `0` 后重启服务关闭 |

### 接入 vKnow

在 v2 本机的 `config/vknow.local.json` 填写 vKnow 地址、只读密钥和知识库 ID。服务启动后，Agent 会根据对话需要自动检索。

```json
{
  "baseUrl": "https://vknow.example.internal",
  "readOnlyKey": "<vKnow 只读密钥>",
  "expertDataset": "<专家知识库 ID>",
  "experimentDataset": "<历史案例库 ID>"
}
```

`experimentDataset` 可省略。Agent 向 vKnow 发送预定义建模术语，在当前对话里保留引用片段。vKnow 提供专家知识与已发布案例。当前项目的实验事实来自 v2 项目记录。

首版评分卡交付后，成果面板会显示经验卡供审核。配置 `experimentDataset` 和具有该库写权限的 `writeKey` 后，可审核完整正文并点击「确认并发布」。具有读写权限的密钥可分别填入 `readOnlyKey` 和 `writeKey`。服务保存所审核的正文摘要和 vKnow 集合回执。若未收到有效回执，请按卡片上显示的集合名称到 vKnow 核对。

演示锁文件已包含建模依赖。自行开发时可分别安装基础与能力包依赖，安装到服务实际使用的解释器：

```powershell
& $riskmindPython -m pip install -r capabilities/tabular-risk-modeling/requirements.txt
```

## 修改与构建 Agent 源码

Pi 源码由本仓库直接维护，位于 `pi/packages/`。Agent 循环在 `agent/src/`，模型适配在 `ai/src/`，SDK、工具和会话在 `coding-agent/src/`。其余五个运行包也通过本地 npm workspace 使用。来源、许可证、本地适配与模型快照见 [Pi 来源说明](pi/SOURCE.md)。

```powershell
npm ci --ignore-scripts
npm run build:pi
npm run check:pi
npm run dev
```

`npm start` 和双击启动都先构建本地 Pi。开发命令合并连续文件变化，Pi 源码变化时先关闭该开发服务及 Python 进程、按依赖顺序构建，再启动服务；应用代码变化重启服务。编译失败会保留错误并等待修正，生成目录不会触发重建。

模型目录 JSON 和 manifest 作为固定快照纳入 `pi/packages/ai/src/providers/data/`，正常构建使用离线校验。更新模型目录需显式生成，并将生成源码、快照和本地校验值一起审阅提交，具体步骤见来源说明。

## 使用评分卡与 XGBoost 扩展

在新建或已有的可执行项目里，直接说明建模目标和输入口径，例如「用这份数据训练首版贷前评分卡」。Agent 会读取相关 Skill，加载建模脚本及工具。加载记录随当前会话保存，恢复会话时可以继续使用。

能力包结构：

```text
capabilities/tabular-risk-modeling/
  capability.json
  delivery-extension.ts
  requirements.txt
  skills/scorecard-modeling/SKILL.md
  skills/xgboost-modeling/SKILL.md
  scripts/shared.py
  scripts/scorecard_project.py
  scripts/train_scorecard.py
  scripts/train_xgboost.py
  scripts/demo.py
  references/modeling-contract.md
```

项目评分卡把已核实的口径、数据版本和基线配置保存在 `workspace/scorecard/project.json`。服务中断后，在原项目对话点击「继续」，Agent 可调用 `deliver_scorecard_baseline` 重载并核验冻结模型。工具在对话中发送首版说明，提供逐笔预测、分数和核验回执的位置，并结束本轮。追加对照须记录问题，默认最多一个不同配置。

Skill 提供方法指导，脚本提供可适配的基线与必需的数据检查。评分卡保存训练期分箱、WOE、LR 系数与评分刻度；XGBoost 保存训练期预处理与真实 Booster。两种方法都要求明确的训练/开发验证数据，并在冻结模型后使用独立测试数据评估。

可直接运行合成数据演示（输出目录须为空）：

```powershell
& $riskmindPython capabilities/tabular-risk-modeling/scripts/demo.py --output .\workbench\_modeling-demo
```

演示生成相同的 720/240/240 行训练、开发验证、最终测试文件，实际训练、保存、重新加载并预测两个模型，输出 `summary.json`、`report.md`、模型 JSON、预处理、冻结 SHA256、预测文件和评估回执。AUC/KS 来自本次计算，不能代表真实业务表现。

Agent 读取相关 Skill 后，可在 `python_exec` 中通过 `load_resource_script` 加载脚本，路径来自该 Skill 所在能力包。详见 [评分卡 Skill](capabilities/tabular-risk-modeling/skills/scorecard-modeling/SKILL.md)、[XGBoost Skill](capabilities/tabular-risk-modeling/skills/xgboost-modeling/SKILL.md) 与 [脚本契约](capabilities/tabular-risk-modeling/references/modeling-contract.md)。

## 添加新的专属能力

在 `capabilities/` 下新增目录、Skill 与必要的脚本或参考材料，再声明清单：

```json
{
  "id": "fraud-analysis",
  "name": "反欺诈分析",
  "description": "围绕欺诈模式开展表格与关系分析",
  "skills": ["skills/fraud-analysis/SKILL.md"]
}
```

`SKILL.md` 需要 `name`、`description` frontmatter，清单路径必须留在能力目录内。Agent 可发现能力目录中已注册的 Skill，读取匹配的 Skill 后在当前会话使用同包资源。项目工具对能力包只读。已有项目保存的 `capabilityIds` 继续用于兼容旧配置。

## 文件、交互与兼容

保留 `/api/v2/cases` 作为项目 API。`GET /api/v2/capabilities` 返回能力目录；项目 `artifacts` 和 `files?path=...` 返回成果与授权文件下载。

项目会话列表标明当前会话、兼容性与只读状态。`GET /api/v2/cases/:id?sessionPath=...` 仅查看该项目列出的历史，不创建运行时或重放任务；执行切换仍需使用兼容会话。

聊天附件支持 PNG/JPEG/WebP/GIF、CSV/TSV/TXT、Excel、Parquet、JSON、CSV/TSV gzip、PDF、DOCX 和 PPTX；每条消息最多 10 个附件，单张图片 10 MB，单份数据 100 MB，总计 200 MB。发送图片需要用户选择已配置的视觉模型。数据附件不受旧建模阶段或留出集文件名限制，但原始输入和宿主记录不能由 Agent 改写。

交互状态保存在项目 `runtime/agent-interactions.json`，会话使用 JSONL。回答、暂停、继续与取消接口携带当前 `sessionId`；回答另携带 `answers`。状态 `version` 和会话归属防止旧响应覆盖新问题或分支。重启后中断的执行需要继续，闲置状态不代表业务目标完成。

旧建模扩展、CLI、领域资产桥接和原 Skill 源码保留在隔离的旧实现中，默认 Agent 不加载；旧 `confirm`、`score` 等执行入口返回 HTTP 410。旧项目、模型、决策、历史以及旧设置字段保留，通用服务不原地迁移或应用旧建模规则。

## 验证

```powershell
npm run typecheck
npm run check:pi
npm run test:ts
& $riskmindPython -X utf8 -m pytest tests/py -q
npm run eval:smoke
npm run demo:verify
```

真实模型端到端风控评测可使用 `npm run eval:live`（在隔离临时目录运行，报告输出至 `evals/reports/`）。集成测试使用真实 Pi 工具循环、HTTP、Python、文件与会话，只替换远程模型传输为本地脚本化提供方。建模演示使用合成数据；这些验证不等同于真实 LLM 或业务数据验收。

`demo/manifest.json` 保存交接文件的 SHA256 与原会话来源。`npm run demo:verify` 核对文件、实验证据与输入版本，再重新加载冻结模型验证开发/OOT 逐笔预测、分数及指标。它不重训模型、不改写记录。维护者在有意更新演示后可执行 `npm run demo:capture`，审阅清单和文件变化再发布；同事查看或继续建模不需要执行该命令。

2026 年 11 月 30 日 Agent 合成任务的历史报告和复跑入口见 [历史评测归档](evals/archive/20261130-agent-task-eval/README.md)，其中 13/13 是当时的结果，不能代替本次版本验证。
