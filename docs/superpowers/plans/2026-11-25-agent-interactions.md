# 通用 Agent 询问卡实施计划

> **For agentic workers:** Use superpowers:executing-plans and superpowers:test-driven-development to implement the following tasks in this session.

**Goal:** Agent 可在任意已支持任务中询问用户，保存回答并继续原会话。

**Architecture:** 复用 Pi 1.6.0 会话。新增一个持久交互状态模块、一个 ask_user 扩展和一个前端卡片模块；不引入新调度框架。

**Tech Stack:** TypeScript、Node.js、Pi 1.6.0、原生浏览器 DOM。

**Spec:** 用户 2026-11-25 的简化要求及授权：“就像其他的通用agent一样，简简单单就行，你要是觉得合适就开始做”。旧设计中的步骤调度与通用审批框架不再适用。

## Global Constraints

- 1–3 个问题；可选选项，始终允许自由输入；不默认提交答案。
- 问题与答案按项目及 sessionId 隔离，保存在 runtime/agent-interactions.json。
- 回答不会写建模审批；现有 request_confirmation 保留。
- 同一询问重复提交相同答案只继续一次；冲突、无效和过期回答不能执行。
- 暂停时可保存答案，点击继续后执行；取消后旧问题不能恢复。
- 保留既有并发变动，只修改必要接入位置。
- 测试使用真实 Pi 和本地脚本化模型接口；真实 LLM 判断质量单独报告。

## Review Focus

- 询问与写文件同批时，等待期间后续工具不能执行。
- 重启和切换分支后的回答只能恢复所属会话。
- 回答被接受但续接失败时保留答案并允许重试。
- 暂停、取消与回答并发时不能意外开始执行。
- 前端刷新、重复点击和切换项目不能丢草稿或串答。

### Task 1: 后端询问与会话控制

**Files:** server/agent-interactions.ts、extensions/agent-interactions/index.ts、server/session-host.ts、server/index.ts、tests/ts/agent-interactions.test.ts、tests/ts/helpers/interaction-fixture.ts。

**Interfaces:** GET cases/:id/interactions 返回 {sessionId,status,version,request,error?}；POST interactions/:requestId/answer 接收 {sessionId,answers:Record<string,string>}；POST session/{pause,resume,cancel}。conversation.interaction 与 SSE interaction_updated 使用同一视图。

- [x] 写真实 Pi + HTTP + 文件产物的行为测试：等待、续接一次、校验、重启、项目隔离、暂停/继续/取消和分支隔离。
- [x] 先观察缺少 ask_user 及并发边界的测试失败，再实施对应修复。
- [x] 实现最小持久状态、ask_user 顺序执行及等待门禁；Host 按 AgentSession 保存续接 Promise，防止重复执行或旧会话阻塞新会话。
- [x] 运行后端 27 项回归及 `npm run typecheck`，通过。

### Task 2: 前端卡片与交付

**Files:** server/web/agent-interactions.js、server/web/app.js、server/web/index.html、server/web/styles.css、tests/ts/agent-interactions-web.test.ts、README.md、旧设计文档。

**Interfaces:** RiskMindAgentInteractions.createDraft 保存项目/session/request 草稿；createCard 渲染选择与自由输入；使用 Task 1 的 API 与状态。

- [x] 写草稿保持、校验、重复提交、错误重试及项目隔离测试，先观察模块缺失导致的失败。
- [x] 实现询问弹窗与简洁会话控制；SSE 更新不能清空输入，旧 HTTP 响应不能覆盖较新状态。
- [x] 更新实际简化设计与 README；依据用户追加要求，将询问区改为输入框上方的浮层。
- [x] 类型检查通过；全量 TypeScript 102/102、Python 10/10。浏览器实测桌面 1400×900 和窄屏 390×844，完成保存回答、刷新、继续、取消和新任务流程。
- [x] 独立评审发现的确认缺陷已修复，最后的旧预检退出及订阅生命周期专项复核通过。

## 执行记录

- 已创建 codex/agent-interactions 分支。原业务源码均未跟踪，不能通过新 worktree 获得可运行基线；在现有目录实施小范围补丁。
- 原文件备份及 SHA256 已保存在 D:/Codex/RiskMind/agent-interactions-20261125/baseline；仅根据备份及本任务新增文件审阅差异。
- 不打包或提交其他线程的源码变动。
- 最终截图、回归日志、实际报告、状态及验收记录位于 D:/Codex/RiskMind/agent-interactions-20261125/。
- 本地脚本化接口证明交互机制；真实 LLM 的提问时机和回答质量尚未验收。
