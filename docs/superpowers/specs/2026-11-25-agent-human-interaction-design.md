# 通用 Agent 人机交互

2026-11-25 简化实施版。依据用户授权：“就像其他的通用agent一样，简简单单就行，你要是觉得合适就开始做”。

Agent 先利用当前上下文和工具解决疑问。只有缺失的目标、范围、偏好或必要信息会影响结果且无法自行核实时，才调用 `ask_user`。此能力适用于现有工具支持的报告、查询、文件处理与建模等任务。

## 用户操作

1. 聊天输入框上方出现轻量询问弹窗，包含 1–3 个问题，可点选，也可自由输入。弹窗与输入框对齐，内容可滚动，提交按钮固定在底部。
2. 填写完后点击“提交并继续”；回答写回原会话，Agent 接着处理。
3. 待答问题与未提交草稿随所属对话保留；刷新后重新打开对应项目会恢复。
4. 执行中可暂停。暂停时仍可保存回答，弹窗收成一行状态，点击“继续”后才执行。
5. “更多任务操作”中可以取消；旧问题不能再恢复任务，用户可发新消息开始新任务。

建模的数据口径、训练方案和 OOT 解锁仍使用现有 `request_confirmation` 确认卡及真实批准记录。普通回答只补充任务信息。

## 实现

- `server/agent-interactions.ts`：项目 `runtime/agent-interactions.json` 保存会话状态、问题、回答和续接标记，按 `sessionId` 隔离。
- `extensions/agent-interactions/index.ts`：注册 `ask_user`，一批包含询问工具时使用顺序执行；待答或停止期间阻止后续工具。
- `server/session-host.ts`：复用 Pi JSONL 会话，保存人工回答后启动续接；续接 Promise 按 AgentSession 隔离，同一回答仅触发一次续接。暂停和取消只等待目标会话；SDK 异步预检及实际启动时核对会话和停止代次，切换分支后旧请求不会联系模型接口。
- `server/index.ts`：提供查询、回答及暂停/继续/取消接口，SSE 推送 `interaction_updated`。
- `server/web/agent-interactions.js`：询问弹窗及回答草稿；不预选、不自动提交，选择选项时保留独立的自由输入栏。
- `server/web/app.js`、`index.html`、`styles.css`：对话界面接入卡片与控件。

状态为 `idle / running / waiting_user / pausing / paused / cancelling / cancelled / failed`。`cancelling` 期间拒绝新消息，停止完成后才接受新任务。`idle` 只表示当前回合闲置，业务任务是否完成仍需依据实际产物及验收。重启后中断的执行由用户点击继续，系统不会自动重复启动。

本版沿用每个项目的 Pi 会话。某个会话待答时，该会话停止执行；其他项目可继续。已执行的独立工具结果保留。

## 接口

| 操作 | 接口 |
| --- | --- |
| 查询当前交互 | `GET /api/v2/cases/:id/interactions` |
| 提交回答 | `POST /api/v2/cases/:id/interactions/:requestId/answer`，`{sessionId, answers}` |
| 暂停、继续、取消 | `POST /api/v2/cases/:id/session/{pause,resume,cancel}`，`{sessionId}` |

`conversation.interaction` 和 SSE 使用同一 `{sessionId,status,version,request,error?}` 视图；状态变化时 `version` 递增，前端同时核对请求代次和版本，防止旧 HTTP 响应覆盖较新的 SSE。回答会校验所有题目、空值、未知题目和当前会话；相同答案复用已保存记录，冲突答案返回 409。建模批准保存成功与自动续接分开报告，续接失败不会把已保存的批准显示成失败。

## 验证

测试使用真实 Pi 工具循环、HTTP 服务、会话文件及实际生成的报告，只将外部模型接口替换成本地脚本化响应。覆盖等待期间的工具阻断、同一会话续接、并发重复回答、失败重试、暂停、取消、重启和分支隔离，以及前端草稿恢复。

浏览器操作和最终全量验证结果保存在 `D:/Codex/RiskMind/agent-interactions-20261125/`。这些验证证明交互机制可运行；真实模型是否适时提问需要另行实际 LLM 验收。
