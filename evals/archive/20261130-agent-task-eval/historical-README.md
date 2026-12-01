# RiskMind v2 Agent 任务评测

从 RiskMind v2 仓库根目录运行。使用本机已配置的 DeepSeek Flash 和隔离工作台。所有样本和文档均为合成。建模回执由脚本重载冻结模型逐笔复核，独立 OOT 由评测脚本在交付后评估。恢复场景使用本地 vKnow 超时桩，在口径保存后通过 HTTP 停止、重启并继续同一会话。评测没有知识库写入操作。

## 重新运行

以下 PowerShell 命令为每次运行创建新的结果目录。需要仓库的 Node.js 依赖、建模 Python 依赖和本机模型配置。

~~~powershell
$rmEval = 'D:/Codex/RiskMind/qa/20261130-agent-task-eval'
$rmRun = Join-Path $rmEval ('replay-' + [guid]::NewGuid().ToString('N').Substring(0,8))
[System.IO.Directory]::CreateDirectory($rmRun) | Out-Null
node (Join-Path $rmEval 'suite.mjs') (Join-Path $rmEval 'cases') $rmRun
python -B -X utf8 (Join-Path $rmEval 'grade.py') (Join-Path $rmEval 'cases') $rmRun --output (Join-Path $rmRun 'results.json')
~~~

给 `suite.mjs` 追加前缀 `open-task`、`missing-label`、`data-defects`、`recovery` 或 `file-research` 可选跑任务。重跑部分失败用例时，可给 `grade.py` 传入一个或多个 `--overlay <运行目录>`，同一场景以最后一个目录的记录为准。

## 验收

- `open-task` 以模糊的建模请求起步，按资料确定任务口径并交付。
- `missing-label` 先读材料再问一个关键业务问题，收到模拟业务用户的回答后继续。
- `data-defects` 排除贷后字段、跨期重复与未成熟标签，检查样本 ID、标签及独立 OOT 边界。
- `recovery` 保持会话与口径版本，控制 vKnow 重试，恢复后交付一次。
- `file-research` 阅读三份原始材料，交付有文件和章节出处、篇幅受控的一页说明。

每次运行保存事件轨迹、提问、冻结回执和产物下载校验。查看 [原始评分卡基线](baseline-results.json) 与 [最终验收](results.json)。最终验收汇总各场景最近一次验收，运行目录保留原始结果和修复后复跑。
