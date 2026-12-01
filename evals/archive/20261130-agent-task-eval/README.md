# 2026-11-30 Agent 历史评测归档

这里保存 2026 年 11 月 30 日的合成用例、原始评测脚本和结果。`results.json` 的 **13/13** 是当时各场景最近一次运行的历史汇总；它没有验证本次代码，也不代表真实业务数据验收。`baseline-results.json` 为当时 12 个建模用例的 **9/12**，最终汇总还增加了一个文档研究用例。

原运行来自 `D:/Codex/RiskMind/qa/20261130-agent-task-eval/`。当时使用的 RiskMind v2 工作目录有未提交修改，本归档没有足以证明每次运行完整代码状态的快照，无法把结果绑定到某个精确 Git 提交。原汇总未记录完整的逐用例 overlay 选择清单，因此这里不推断最终记录来自哪个重试目录。需要复核当前版本时，应重新运行并读取新生成的报告。

`manifest.json` 列出复制文件的来源相对路径、大小和 SHA256。两个结果文件、四个脚本、52 个用例文件均保留源文件字节；原说明保存在 `historical-README.md`。这里没有复制模型缓存、重复失败运行和会话轨迹，所以不能仅凭本归档重新评分当时的全部模型产物。

从仓库根目录运行以下命令。需要安装仓库 Node.js 依赖并完成 `npm run build:pi`，建模 Python 需具备 `numpy`、`pandas`、`scikit-learn`。包装入口沿用 `server/config.ts` 选择的 Python；可以用 `RISKMIND_V2_PYTHON` 指定其可执行文件。

```powershell
node --import tsx evals/archive/20261130-agent-task-eval/replay.mjs --check
```

这会校验归档字节、13 个用例、原脚本语法及仓库模块路径，并在临时目录重新生成合成材料、检查评分器能发现缺失运行。它不会调用模型或启动业务任务。跨平台生成材料的换行差异按文本比较，归档原文件仍按完整字节校验。

实际复跑使用本机已配置的 `deepseek` / `deepseek-flash`，会调用模型。每次执行都创建独立的 `evals/reports/20261130-agent-task-eval-replay-<时间>-<随机后缀>/`，将选中用例复制到该目录并运行原脚本：

```powershell
# 全部 13 个用例
node --import tsx evals/archive/20261130-agent-task-eval/replay.mjs --run

# 部分场景，或传入完整用例名（如 recovery-01）
node --import tsx evals/archive/20261130-agent-task-eval/replay.mjs --run recovery file-research
```

新目录中的 `cases/` 是本次输入，`runs/` 保存事件、交互、冻结模型、逐笔预测、下载校验及运行日志，`results.json` 是本次评分结果。`replay-context.json` 记录本次 Git HEAD、工作目录是否有修改、运行时版本及选中用例；有未提交修改时，HEAD 仍不足以表示完整运行代码。包装入口先运行原 `suite.mjs`，随后运行原 `grade.py`，即使运行失败也会生成可检查的评分报告；进程失败或评分未全部通过时返回非零状态。

原脚本以当前目录查找 `server/config.ts`、`server/index.ts` 和 `capabilities/tabular-risk-modeling/scripts/shared.py`。包装入口把子进程目录固定为仓库根，因此迁移后的路径可以解析。部分复跑仅向评分器传入选中的用例，避免把未选择的场景误报为本次失败。直接使用原脚本时也须从仓库根执行，并先创建新的输出目录。`grade.py` 的 `--overlay` 参数仍可用于评分新的重试结果；不应覆盖本归档的历史结果文件。

建模场景包括模糊请求、缺失标签口径、贷后字段与不成熟标签、跨期主体重叠及超时恢复。恢复用例使用本地 vKnow 超时桩，缺失标签用例的回答由脚本模拟；独立 OOT 文件由评分器在交付后读取，不提供给项目。文档场景使用三份合成材料检查口径冲突、字段时点和证据缺口。当前复跑是否通过应以新报告为准。

归档前扫描了来源目录 607 个文本文件的常见凭据格式，未发现需要阻止收录的实际凭据模式；`run.mjs` 中本地超时桩的占位凭据已人工核对。本归档不包含本机模型配置或知识库密钥。新复跑的事件与日志写入已忽略的 `evals/reports/`，不属于这些历史原文件。
