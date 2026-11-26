# Sophon 配置与 Agent 扩展验收

2026-11-26，直接在 `main` 完成，基线为 `fe04803d2c9c4fe4f3de615ba9cb22570fdb34bd`。本轮源码范围是 `server/http-runtime.ts`、`server/index.ts` 的初始化调用及 `tests/ts/http-proxy.test.ts`；其他已有未提交改动保留。

默认模型已设置为 `sophon/deepseek`，接口为 `https://sophon-api.vzoom.com/ai/v1`。认证保存在本机 `C:/Users/century/.pi/agent/auth.json`，模型与默认设置保存在同目录的 `models.json`、`settings.json`，前端偏好同步到该模型。认证内容不纳入提交。原提供方配置保留。

## 修复与失败复现

完整服务器会话原先出现 TLS `ECONNRESET`，而独立接口调用成功。服务器启用 Pi HTTP dispatcher 后使用环境代理 `127.0.0.1:7897`；相同 Pi 请求经代理失败，排除 Sophon 主机后回复 `42`，证据为 `sophon-validation/proxy-bypass-probe.json`。

现在启动服务器时读取默认 provider 的 `auth.env.NO_PROXY/no_proxy`，合并进程已有排除规则，再安装 Pi dispatcher。仅应用所选默认 provider 的配置，保留原 localhost 排除和其他主机的代理路由。规则合并在一次性初始化 guard 之前执行，支持先无参数预初始化、随后创建服务器的调用顺序。回归分别复现并关闭了首次启动及预初始化遗漏的问题。

评审发现基础代理测试可能读取用户的真实认证配置，导致结果随本机设置变化。测试现使用自己的空 agentDir；在合成父配置 `no_proxy=model-endpoint.invalid` 下，修复前出现 `ENOTFOUND`，修复后 4/4 通过。独立评审确认两项 P2 已关闭，指定差异内没有剩余阻塞项。

## 验证结果

| 检查 | 结果 |
| --- | --- |
| Sophon 原始流式文本、工具调用及结果回放、图片 OCR | 3/3，通过 |
| 本地代理行为回归 | 4/4，通过；首次启动、预初始化、其他代理路由及 localhost 保留 |
| `npm run test:ts` | 217/217，通过，无失败、跳过或取消，退出码 0 |
| `C:/anaconda3/python.exe -X utf8 -m pytest tests/py -q` | 48/48，通过，退出码 0 |
| `npm run typecheck` | 通过，退出码 0 |
| `npm run check:pi` | 通过：96 次本地模块解析、43 个模型提供方，退出码 0 |
| 正式服务重启 | 本地源码重建全部 8 个 Pi 包；8820 健康检查及默认模型正常 |

真实 Sophon Agent 在隔离 workbench 中完成 8 项验收（`sophon-validation/live-agent-run-6-result.json`，退出码 0）：

1. 默认模型为 `sophon/deepseek`，真实文本请求正常。
2. 上传并通过 Python 分析 100000 行模拟订单，验证 `sum_cents=149950000`、`missing_notes=14286`；渠道合计为线上 49984333、合作 49983000、门店 49982667。实际 JSON 与独立预期一致，PNG 图表已生成并检查。
3. 同一 Pi 会话沿用 Python 内存中的 `qa_orders`，计算渠道不同取值个数为 3，结果文件仅包含整数。
4. 图片附件识别出 `RISKMIND TEST`、`ORDER RMA-2048`、`AMOUNT 1250.00`。
5. 实际调用 `read_doc` 读取技术 PDF，回复文档标题并总结 ReAct 概念。
6. 导出 Notebook v4，包含 12 个执行过的代码单元及输出。
7. 取消 Python 工具调用，未生成后续完成文件。
8. 取消后实际执行 `40 + 2`，回复 42；观察至原工具开始后 22 秒，没有迟到文件。

为进一步确认取消发生在代码执行期间，另运行两项真实模型检查（`sophon-validation/live-agent-run-7-result.json`，`testScope=executing_python_cancellation`，退出码 0）：先预热内核，再由 Python 写入开始标记并进入 20 秒睡眠。观察到标记且任务未完成后才取消，24 ms 内 settled；随后在同一会话执行得到 42，至原调用开始后 22 秒仍未出现完成文件。这两项均通过。

## 连续运行与重启

连续测试使用本地受控模型传输，保留真实 HTTP、Pi、Python 执行及持久化链路；它验证运行稳定性，不代表远程 LLM 连跑 10 分钟。

最终 `soak-run-6` 完成 600.365 秒、1048 回合，全部成功，3 个 Python kernel 始终稳定。覆盖 GB18030 CSV、UTF8 TSV、CSV.GZ、XLSX、Parquet、JSON 六种格式，空文件拒绝、Python 异常和超时后的恢复。关闭服务后旧 kernel 全部退出；新服务恢复 3 个项目的原会话及消息，Notebook 含 527 个代码单元。完整脚本 4 项检查通过，退出码 0，证据为 `soak-run-6/soak-result.json`。

早期 `soak-run-4` 的 600.764 秒、1036 回合连续阶段成功，但最终关闭断言误将已退出、尚未移除的 JS 子进程 handle 计为存活，因此完整脚本失败。采集器现只统计仍未退出且属于该 workbench 的 Python 子进程。`soak-run-5` 的短测试与最终完整 10 分钟重跑均通过；早期失败证据保留。

真实模型早期轮次还发现测试脚本假设不当：期待根目录 `artifacts/` 而产品使用 `workspace/artifacts/`；对包含额外正确字段的 JSON 做全对象比较；将“不同 channel 的数量”理解为去重个数而 Agent 正确输出各渠道订单数量；文档工具断言未包括实际注册的 `read_doc`。现使用明确要求和对应结果断言，这些属于测试修正。

## 正式前端与保留情况

前端地址为 `http://127.0.0.1:8820/`。实际浏览器刷新后显示 `DeepSeek (Sophon)`；旧历史消息与成果正常显示。

重启前确认正式项目空闲，通过受管理终端正常关闭旧服务，再执行 `npm start`。重启后原 session ID `01a2157f-5e21-70cf-902a-ca0b6d5e4374` 和 98 条消息一致；对输入、工作区成果和 Pi JSONL 历史共 26 个文件的 SHA256 比较全部一致。证据为 `sophon-validation/formal-before-final-restart.json`、`formal-after-final-restart.json`。

本轮使用模拟订单、生成的测试图片和现有技术文档，未使用真实业务数据。Sophon 探测未返回 reasoning 内容，因此不据此声明思考模式已验证；结果也不代表所有提供方或所有业务任务均无问题。

完整本机证据位于 `.superpowers/qa/2026-11-26-agent-extended-validation/`，包括各轮日志、失败记录、RED/GREEN 回归和隔离 workbench。本记录补充此前的 `2026-11-26-agent-validation.md`，保留其历史。
