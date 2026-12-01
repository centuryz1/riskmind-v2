# 2026 年 12 月 2 日演示交接清单

目标：同事克隆或拉取指定版本后，能够浏览完整案例、聊天记录、核对实验结论和下载成果；配置自己的模型服务后，可以继续操作。本清单已按 2026 年 12 月 1 日晚发布的 `demo-2026-12-02` 版本快照更新并完成全新克隆启动验收。

## 当前交付范围（已收录至 `main` 与标签 `demo-2026-12-02`）

| 业务案例 | 实验及诊断记录 | 聊天文件 | 图表 | 远端已收录 |
| --- | ---: | ---: | ---: | --- |
| 供应链订单贷-演示 | 6 | 1 | 9 | 是 |
| 微业贷-演示 | 3 | 1 | 9 | 是 |
| 票税贷-演示 | 3 | 2 | 8 | 是 |
| 科企贷-演示 | 4 | 1 | 8 | 是 |
| **合计** | **16** | **5** | **34** | **是** |

四个案例均标注使用合成数据，均有评分卡和 XGBoost 冻结模型、开发验证与独立 OOT 记录。除上述四个演示案例外，仓库还保留历史项目（`DS1浏览器评分卡`、`project-1795656998396`、`建模`、`111`、`scorecard-ds1-smoke-20261201`）与历史 Agent 评测归档（`evals/archive/20261130-agent-task-eval`）。

## 已在发布中解决的交接项

- **实验台与交互代码**：已完整提交 `server/research-state.ts`、`extensions/research-workbench/`、`server/web/research-workbench.js`、`server/telemetry.ts` 及会话可移植性修复。
- **运行时与评估产物收录**：`.gitignore` 已显式保留 `runtime/research-state.json`、`runtime/telemetry-history.json`、`runtime/vknow-experience-cards/`、`runtime/tool-output/`；模型评估预测与回执已整理至紧凑路径 `eval/<short input hash>/`，满足 Windows 路径长度要求。`.gitattributes` 对 `/workbench/**` 和 `/evals/archive/**` 启用 `-text`，保证跨机检出字节与 `demo/manifest.json`（513 个文件 SHA256、11 个冻结模型）一致。
- **换机路径与会话续接**：运行时相对路径解析至当前克隆目录，保留原始会话头（`cwd` 与 `parentSession`）作为来源记录；支持在无模型凭据下查看全部历史对话、分支与研究记录。
- **票税贷结论同步**：`票税贷-演示/workspace/project-memory.md` 已与实验台及 `workspace/research/review-report.md` 同步为当前选择 `EXP02`，同时保留 `EXP01` 历史对比记录。
- **环境锁定与说明**：`requirements-demo.lock.txt` 固定 Python 演示依赖，`setup_v2.cmd` 与 `README.md` 已更新为当前案例与验收流程，并已完成干净临时克隆的端到端验收。

## 已知限制（演示前请了解）

- **合成数据说明**：所有演示案例与历史评测均基于合成数据，AUC/KS/PSI 等指标用于展示建模与实验台流程，不代表真实业务效果。
- **票税贷口径差异**：票税贷实验台当前选中 `EXP02`（开发期消融），已有冻结评分卡与 XGBoost 模型仍为此前的 13 特征版本，尚无基于 `EXP02` 重训及独立 OOT 终验的交付记录。
- **微业贷锚点记录**：微业贷锚点的 OOF 指标保留在原 Notebook 与会话中，原运行未单独保存逐笔 OOF 概率文件。
- **在线提问需自备模型配置**：不配置模型凭据即可浏览全部历史聊天、图表、实验台、模型成果和运行追踪；如需现场让 Agent 继续回答，需在本机配置模型接口凭据。

## 全新克隆验收结果

- 四个演示业务项目与历史项目均可在界面与 API 中加载，五份演示原始聊天文件可查看，票税贷的两个会话及分支可切换。
- 16 条实验及诊断记录、父子关系、当前版本、决策理由、经验卡与遥测快照可查看，且与报告一致。
- 34 张图表、报告、预测文件与 Notebook 导出正常，513 个快照文件 SHA256 与 11 个冻结模型重算核验全部通过。
- 无模型凭据的隔离环境中可正常启动并浏览全部历史内容；服务重启后历史与实验总账保持完整，原记录不被修改。

## 给演示者的操作说明

同事拉取或克隆后，可按以下方式在 Windows 上启动（全新克隆建议使用短路径如 `C:\rmv2`，且为尚未存在的新目录）：

```powershell
# 方式一：全新克隆固定演示标签
git clone -c core.longpaths=true --branch demo-2026-12-02 --single-branch https://github.com/centuryz1/riskmind-v2.git C:\rmv2
cd C:\rmv2

# 方式二：若本地已有 main 分支仓库，直接拉取最新提交
git pull origin main
```

随后依次执行：

```powershell
.\setup_v2.cmd
.\start_v2.cmd
```

建议以供应链订单贷（`供应链订单贷-演示`）作为主案例：查看输入与任务口径 → 浏览建模聊天与过程 → 展示锚点、诊断和消融对比 → 解释最终选择 → 查看独立 OOT、图表与经验卡。其他三个案例用于展示不同业务输入和诊断过程。现场如需让 Agent 新增操作，建议在项目副本或新会话中进行，保留原始演示快照供复核。
