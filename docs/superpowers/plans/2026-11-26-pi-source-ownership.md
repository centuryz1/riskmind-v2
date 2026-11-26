# Pi 源码纳入 RiskMind Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将 Pi 1.6.0 的 8 个运行时包作为 RiskMind 自己维护的源码纳入仓库，并让构建、启动、插件和实际模型调用使用这些源码。

**Architecture:** 根 npm workspace 连接 `pi/packages/` 下的 8 个包，按依赖顺序从固定模型快照构建。RiskMind 使用本地 SDK 的公开代理接口；启动和开发命令管理构建与服务生命周期。

**Tech Stack:** Node.js ≥ 24.15.0、TypeScript 7.0.2、npm workspaces、tsx、node:test、Vitest 4.1.12、现有 Python 工作进程。

**Spec:** [已批准的书面设计](C:/Users/century/Desktop/abwang/riskmind_v2/docs/superpowers/specs/2026-11-26-pi-source-ownership-design.md)。

四项任务已在当前 main 完成。最终应用 TypeScript 207/207、Python 48/48；独立评审和实际开发/SSE 重载验收通过。当前工作台由标准 `npm start` 加载最终产品代码，详见 `../verification/2026-11-26-pi-source-ownership.md`。

## Global Constraints

- 上游：`https://github.com/earendil-works/pi.git`，标签 `v1.6.0`，提交 `faac585884ae2c013a6b1400f3e9e77f10b34bac`。
- 包目录：`agent / ai / coding-agent / codemode / mcp / schema / telemetry / tui`；内部包名、初始版本 `1.6.0` 和第三方运行依赖固定版本保留，8 个包均为私有包。
- 保留 MIT 全文和 `Copyright (c) 2025 Mario Zechner`。源码、测试、示例及静态资源由本仓库直接跟踪。
- Node.js 最低 `24.15.0`；TypeScript 固定 `7.0.2`；Pi 使用 ES2024 与上游导入重写配置，应用继续 NodeNext 和严格检查。
- 模型快照：43 个提供方，schema `6`；结构 SHA256 `cf81c98674754d33b055b4849f575837848dbaf14f64709a3443a445b4a98a62`；manifest SHA256 `cc46553f3f008788e667600a873d3d83a4df8fe46c67b06c65b16fd828450e8b`。
- 安装使用 `npm ci --ignore-scripts`；正常构建使用 AI `build:offline` 和 Coding Agent `build:unbundled`，不联网更新模型目录。
- 全部直接和传递 Pi 运行依赖指向本地 workspace；保持 TLS 验证、代理和 NO_PROXY 行为。
- 保留当前前端/API、工具、插件、用户交互、Python、项目隔离和会话语义；保留所有现有文件、未提交修改及其暂存状态。
- 验证副本包括记录的完整当前应用源码基线，排除依赖、构建产物和用户数据。只转移、提交本次迁移的差异。
- Windows 递归清理前检查最终绝对路径与实际路径位于指定工作区或本次测试临时目录；只停止本次创建并核对归属的进程。

## Review Focus

1. 插件目录存在另一份 Pi 安装时必须发现并拒绝使用，防止只检查根模块路径；由 Task 1 的解析测试覆盖。
2. 模型 JSON 被改动、缺失或与生成源码结构不一致时，构建明确失败；由 Task 1 的快照损坏测试覆盖。
3. Windows junction、带空格的路径和目录名前缀相同的外部目录必须正确识别归属；由 Task 1 的真实路径测试覆盖。
4. 连续源码变化、构建中的新变化及编译失败不能并发重建或启动旧产物；由 Task 3 的调度测试覆盖。
5. 开发关闭、父进程退出和活动 Python 工作进程必须完成清理，其他服务不受影响；由 Task 3 的 IPC 生命周期测试覆盖。

---

## 执行工作区与文件边界

当前路径 `C:\Users\century\Desktop\abwang\riskmind_v2` 指向实际 Git 根 `D:\DesktopFiles\abwang\riskmind_v2`。以下相对路径均相对于执行工作区的 Git 根；所有命令显式设置工作目录。

用户已批准 Native 执行并明确要求“直接在 main 里进行”：在当前工作区的 main 分支实施四项任务，最后使用允许的 `gpt-6.1-sol max` 做一次独立迁移评审。main 已安全快进到当前已提交的应用基线，现有未提交文件及暂存状态保留。

在本计划的忽略工作目录记录原 Git 差异、暂存差异、未跟踪源码清单及相关文件的 SHA256；仅暂存和提交本次改动。全新安装与真实开发验证仍在临时副本及独立 workbench 中执行，排除依赖、构建产物、用户数据和凭据。最终复核当前工作区迁移内容、并行变化及原暂存状态，无需从另一 worktree 回迁。

文件职责：`pi/` 保存维护的上游代码与资源；`scripts/pi-runtime.ts` 定义包元数据和归属校验；`scripts/build-pi.ts` 编排构建；`scripts/check-pi.ts` 提供校验命令；`scripts/dev-runtime.ts` 调度开发重建；`scripts/dev.ts` 连接监视与进程；`server/dev-entry.ts` 承担开发子进程的服务启动和 IPC 关闭；`scripts/verify-pi-runtime.ts` 仅执行显式的真实模型验收。

## Task 1: 纳入源码、模型快照与本地构建

**Files:**

- Create: `pi/LICENSE`、`pi/SOURCE.md`、`pi/tsconfig.base.json`、`pi/vitest.base.ts`、`pi/scripts/package-files.mjs`、`pi/scripts/package-files.test.mjs`，以及 8 个 `pi/packages/<directory>/` 的完整被跟踪文件。
- Create: `scripts/pi-runtime.ts`、`scripts/build-pi.ts`、`scripts/check-pi.ts`、`tests/ts/pi-source.test.ts`。
- Modify: 根 `package.json`、`package-lock.json`、`tsconfig.json`、`.gitignore`；新增或增量修改根 `.gitattributes`。

**Interfaces:**

- Produces: `PI_PACKAGES: readonly { directory: string; name: string; buildScript: "build" | "build:offline" | "build:unbundled" }[]`，按 `telemetry → schema → tui → codemode → mcp → ai → agent → coding-agent` 排列，`directory` 为根相对路径。
- Produces: `assertLocalPiLinks(root: string): void`，检查包清单、锁文件和已安装目录的本地链接；不要求构建产物已存在。
- Produces: `resolveLocalPiPackages(root: string, fromDirectories?: readonly string[]): Promise<{ from: string; name: string; entryPath: string }[]>`，从指定目录通过新 Node ESM 进程解析模块，校验实际入口文件与本地归属；默认检查根、上述 3 个插件安装目录及全部 8 个 workspace，共 96 次解析，输出绝对目录和入口路径。
- Produces: `verifyModelSnapshot(root: string): void`，检查固定 manifest、逐文件哈希并执行上游 `validateGeneratedModelData(packageRoot)`。
- Produces: `buildPiPackages(root: string): Promise<void>`；CLI `npm run build:pi` 和 `npm run check:pi`，失败退出码非零。

- [x] **Step 1: 固定执行基线并验证原行为。** 按已批准的工作区选择准备基线，记录 HEAD、工作区/暂存差异、相关未跟踪文件和 Node/Python 版本；在该完整基线上运行 `npm run typecheck`、`npm run test:ts`、实际 Python 的 `-X utf8 -m pytest tests/py -q`。记录通过数或具体失败，不用历史结果替代本轮基线。
- [x] **Step 2: 写归属和快照的失败测试。** `pi-source.test.ts` 的 `runtime packages resolve locally from root and plugins` 验证 8 个本地链接/私有版本、根和 `pi-web-access / pi-doc-reader / @spences10/pi-telemetry` 目录的 ESM 解析。`workspace paths support junctions and spaces without escaping` 建立临时带空格与 junction 的目录验证 `realpath`；`plugin private registry copies are rejected` 和该路径测试拒绝私有注册表副本及相似前缀的外部目录。`model snapshot rejects missing modified and stale data` 分别删一个 JSON、改一个 JSON 和制造过期 manifest，必须拒绝；正确快照通过。`model snapshot survives an autocrlf checkout` 在临时 Git 目录以 `core.autocrlf=true` 检出快照，核对原始字节和哈希。

```ts
assert.equal(packages.length, 8);
assert.equal(manifest.schemaVersion, 6);
assert.equal(Object.keys(manifest.files).length, 43);
assert.throws(() => assertLocalPiLinks(escapedFixture.root));
assert.throws(() => verifyModelSnapshot(corruptedFixture.root));
```

- [x] **Step 3: 运行 RED。** `node --import tsx --test tests/ts/pi-source.test.ts`；预期因本地源码/校验接口尚不存在或仍解析已发布 Pi 而失败，保留输出。
- [x] **Step 4: 导入核对的上游文件。** 优先复用 `C:\Users\century\AppData\Local\Temp\riskmind-pi-source-review-20261126`，对 8 个包和公共脚本做稀疏检出，核对 HEAD 为固定提交后复制指定文件；不存在时以固定标签在新临时目录浅克隆并核对同一提交。完整导入包内被跟踪内容，只复制所需根配置和公共脚本，不复制 `.git`。
- [x] **Step 5: 固定并核验模型快照。** 在新临时目录从锁文件记录的 1.6.0 发布包取出模型 JSON；先核对 tarball SRI，再核对 Global Constraints 的模型校验值，将 JSON 和 `.manifest.json` 纳入 `pi/packages/ai/src/providers/data/`。`pi/SOURCE.md` 记录来源、版本、提交、完整性、快照和本地适配。原发布包 SRI 为 `sha512-9hL+eygFDEiFp//cydeUfmFsKmEqpmvsNPb10Y1W8+m5K9O+sx1hMStfu6nukrBD5sl6mP4RykCYBBNEgsVLfw==`。
- [x] **Step 6: 实现上述元数据、校验与构建接口。** 根 workspace 显式列出 8 个目录；包名与 `1.6.0` 保持，设置 `private: true`。AI 默认 `build` 改为 `npm run build:offline`，Coding Agent 默认 `build` 改为 `npm run build:unbundled`；其 `./rpc-entry` 导出对齐已生成的 `./dist/rpc-entry.js`，将这些构建适配记录在来源说明。类型配置对齐 ES2024，根类型检查纳入 `scripts/**/*.ts`；新脚本使用静态导入和可擦除 TypeScript 语法。根 `.gitattributes` 增加 `/pi/packages/ai/src/providers/data/*.json -text`，保持包括 manifest 在内的快照字节。构建依次运行 metadata 指定的包脚本，先检查链接和快照，最后检查实际模块解析；公共文件操作脚本的递归清理核对包内绝对路径。运行 npm 时使用跨平台进程调用，避免将路径拼入 shell 文本。
- [x] **Step 7: 更新锁文件并构建。** 在执行工作区运行 `npm install --package-lock-only --ignore-scripts`、`npm ci --ignore-scripts`、`npm run build:pi`、`npm run check:pi`、`npm run typecheck`。忽略各包 `dist`、嵌套 `node_modules` 和缓存；模型快照必须可被 Git 跟踪。预期每包构建成功、静态资源和声明存在、8 包全部本地解析。
- [x] **Step 8: 运行 GREEN 并提交本任务差异。** 重跑 `pi-source.test.ts` 和 `node --test pi/scripts/package-files.test.mjs`；另运行 AI 和 Coding Agent 各自的默认 `npm run build --workspace=<包名>`，确认离线构建成功、RPC 入口文件存在、快照哈希保持不变。验证通过后检查暂存内容与本任务文件清单一致，提交源码/资源、构建和对应测试，不包含并行修改。

## Task 2: 公开本地 SDK 网络接口

**Files:**

- Modify: `pi/packages/coding-agent/src/index.ts`、`server/http-runtime.ts`、`server/index.ts` 中本次拥有的初始化导入/调用、`tests/ts/http-proxy.test.ts`、`pi/SOURCE.md`。

**Interfaces:**

- Consumes: Task 1 的本地 Coding Agent 构建入口与 `buildPiPackages`。
- Produces: SDK 公共导出 `configureHttpDispatcher(timeoutMs?: number): void`。
- Preserves: `initializePiHttpTransport(): void` 及 `createRiskMindServer` 启动时执行一次的行为。

- [x] **Step 1: 添加公共接口的失败测试。** 在现有代理测试中添加 `owned SDK exports HTTP dispatcher configuration`，断言 SDK 公开接口为函数；另在新进程内重复初始化后完成真实 CONNECT 代理和 localhost 绕过请求，断言响应仍分别为 `PROXIED_MODEL_RESPONSE`、`LOCAL_RESOURCE_RESPONSE`。保留现有代理测试的隔离环境与超时。预期公开导出测试失败，既有代理回归保持原证据。
- [x] **Step 2: 运行 RED。** `node --import tsx --test tests/ts/http-proxy.test.ts`；预期 SDK 尚无该导出。
- [x] **Step 3: 实现静态公共导出与应用调用。** 在本地 SDK 导出既有 HTTP 配置函数；`http-runtime.ts` 静态导入该函数，保留一次初始化保护。已有 `server/index.ts` 初始化导入/调用沿用并核对，不重复添加；只暂存这些属于本次的行。记录本地 API 改动与原因。
- [x] **Step 4: 构建并验证 GREEN。** `npm run build:pi`、`npm run typecheck`、`node --import tsx --test tests/ts/http-proxy.test.ts tests/ts/pi-source.test.ts`；预期全部通过，静态公开接口从本地编译产物加载，TLS 验证保持启用。
- [x] **Step 5: 提交本任务差异。** 只提交 SDK 导出、HTTP 初始化与对应测试/来源记录；同一文件的并行修改保持原状态。

## Task 3: 源码构建进入启动与开发流程

**Files:**

- Create: `scripts/dev-runtime.ts`、`scripts/dev.ts`、`server/dev-entry.ts`、`tests/ts/pi-dev.test.ts`。
- Modify: 根 `package.json`、`start_v2.cmd`、`README.md`、`pi/SOURCE.md`。

**Interfaces:**

- Consumes: Task 1 的构建 CLI 和 Task 2 的服务网络初始化。
- Produces: `classifyDevChange(relativePath: string, change?: { root: string; eventType: "change" | "rename" }): "pi" | "app" | "ignore"`。忽略仍存在目录的 `change` 属性通知；文件修改、缺失路径及目录 `rename` 继续触发对应处理。
- Produces: `createDevSupervisor(options: { build: () => Promise<void>; start: () => Promise<{ stop: () => Promise<void> }>; onError: (error: unknown) => void; debounceMs?: number }): { start: () => Promise<void>; changed: (kind: "pi" | "app") => void; close: () => Promise<void> }`。默认合并事件延迟 `150 ms`，同一时刻最多一次构建或服务切换。
- Produces: 开发子进程 IPC：就绪 `{ type: "riskmind.dev.ready", url: string }`、关闭请求 `{ type: "riskmind.dev.stop" }`。关闭等待 `app.close()` 并退出；父连接断开也触发同一幂等关闭。
- Produces: `npm start` 先构建，`npm run dev` 初次构建和监视重建，双击启动使用同一入口。

- [x] **Step 1: 写开发调度与真实子进程的失败测试。** `pi-dev.test.ts` 的 `changes rebuild serially before restarting` 在初次启动后清空事件记录，验证 `stop → build → start`、连续事件合并和构建期间新事件最终生效；`failed builds wait for a correction without restarting` 验证失败后不启动、应用变更仍须先重建、修正后恢复；`closing prevents later starts` 验证关闭取消后续操作。`dev IPC shutdown releases the server and Python worker` 在隔离 workbench 中运行 Python 工具并关闭，确认端口和工作进程释放，独立测试进程仍在运行；`parent disconnect closes the dev server` 验证父连接断开。`dev change classification excludes generated paths` 覆盖 Pi 源码/资源/config、应用源码、`dist`、嵌套依赖与生成目录。各等待有明确超时，使用事件同步。

```ts
assert.equal(classifyDevChange("pi/packages/agent/src/agent.ts"), "pi");
assert.equal(classifyDevChange("pi/packages/ai/dist/index.js"), "ignore");
assert.equal(classifyDevChange("server/web/app.js"), "app");
assert.deepEqual(events, ["stop", "build", "start"]);
assert.equal(maxConcurrentBuilds, 1);
assert.equal(startsAfterFailedBuild, 0);
```

- [x] **Step 2: 运行 RED。** `node --import tsx --test tests/ts/pi-dev.test.ts`；预期缺少分类/调度接口或开发入口。
- [x] **Step 3: 实现分类与调度接口。** Pi 的 `src/**`、包清单、构建配置和公共构建脚本触发重建；根构建/依赖配置也触发重建。应用代码触发服务重启；生成目录、依赖和测试输出忽略。停止完成后才构建；构建失败保留必须重建的状态，后续应用变更也不能直接启动旧产物。关闭等待当前任务结束且不再启动；错误完整反馈给调用者。
- [x] **Step 4: 实现监视和开发子进程。** `dev.ts` 用 Node 文件监视连接调度器，构建通过新 Node 进程执行 `scripts/build-pi.ts`，服务使用 `--import tsx` 启动 `server/dev-entry.ts` 并等待 IPC 就绪。开发入口复用 `loadAppConfig/createRiskMindServer`，提供幂等 IPC 关闭和父连接断开清理；不增加 HTTP 关闭接口。停止只针对创建的子进程，关闭失败明确报错。
- [x] **Step 5: 连接启动脚本并更新使用说明。** 根 `prestart` 为 `npm run build:pi`，`dev` 为 `node scripts/dev.ts`。`start_v2.cmd` 保留现有环境配置并改为 `call npm start`。README 说明本地源码路径、`npm ci --ignore-scripts`、构建/检查/开发命令和模型快照更新；保留已有并行文档内容。
- [x] **Step 6: 验证 GREEN。** `npm run typecheck`、`node --import tsx --test tests/ts/pi-dev.test.ts`；在独立目录实际 `npm start` 与 `npm run dev`，修改临时 Pi 源码，确认新的编译行为进入服务；制造一次编译错误、恢复后确认重启，核对生成目录不循环触发。核对双击入口确实调用同一个构建启动链。
- [x] **Step 7: 提交本任务差异。** 只提交开发生命周期、启动入口、相关测试和本次文档行。

## Task 4: 全新安装、真实模型与当前工作台验收

**Files:**

- Create: `scripts/verify-pi-runtime.ts`、`docs/superpowers/verification/2026-11-26-pi-source-ownership.md`。
- Modify: 根 `package.json` 增加显式真实验收命令，计划任务完成记录；按实际结果更新本次 README/来源说明。

**Interfaces:**

- Consumes: 前三项任务的构建、解析、代理和服务入口。
- Produces: `runLiveAgentProbe(): Promise<{ provider: string; modelId: string; answer: string; caseId: string; sessionId: string }>`；`npm run verify:pi:live` 显式运行，普通测试不联系真实模型。
- Produces: 逐项验收结果、执行日志位置、最终工作区和服务状态；记录实际测试数量及限制。

- [x] **Step 1: 在全新目录验证全新依赖安装。** 复制记录的完整应用基线和本次源码，排除依赖、构建产物、用户数据与凭据。在该目录运行 `npm ci --ignore-scripts`、`npm run build:pi`、`npm run check:pi`、`npm run typecheck`。确认安装日志和锁文件没有下载 8 个已发布 Pi 包，模型目录未联网刷新；临时目录使用独立 workbench。
- [x] **Step 2: 完成回归和上游相关验证。** 在执行工作区运行完整 `npm run test:ts` 和实际 Python 的 `-X utf8 -m pytest tests/py -q`。上游离线测试运行 `npm run test --workspace=@earendil-works/pi-agent-core -- test/agent.test.ts test/agent-loop.test.ts test/agent-tool-typebox.test.ts`，以及 `npm run test --workspace=@earendil-works/pi-coding-agent -- test/http-dispatcher.test.ts test/sdk-session-manager.test.ts test/sdk-client-identity.test.ts test/sdk-skills.test.ts`。保留各自通过、失败和未运行范围；修复本次回归。
- [x] **Step 3: 实现并运行真实模型探测。** 探测使用临时 workbench 和现有只读模型配置，经 `createRiskMindServer` 创建独立项目，先订阅该会话结算事件，再调用 `sessionHost.sendChat`。最多等待 `90_000 ms`；检查助手无模型错误且最终回复 `OK`，超时终止并明确失败。输出提供方/模型、响应与会话标识，关闭服务和工具；不打印凭据。运行 `npm run verify:pi:live`；另由既有通用 Agent 集成测试验证真实工具执行与会话保存，分别记录证据。
- [x] **Step 4: 独立审阅并修复。** 按用户选择的执行方式完成相应评审；Native 使用 `gpt-6.1-sol max` 对迁移差异和本计划 Review Focus 做一次独立审阅，提供基线与实际证据。修复有效反馈并重跑受影响验证；未满足验收条件不得记为完成。
- [x] **Step 5: 应用到原工作区。** 对比记录基线与原工作区当前状态，只应用迁移文件与相关行；处理并行变化时保留其内容和暂存状态。先核对并停止本次此前创建的工作台进程，再在原工作区安装锁文件依赖、构建、检查本地 Pi 解析并运行类型检查和 `pi-source/http-proxy` 回归。最终应用若产生新的代码差异，补充相应验证和评审。对最终差异复核并提交本次内容，避免把并行修改作为整文件提交。
- [x] **Step 6: 启动并验收用户工作台。** 通过构建后的标准入口隐藏启动服务，检查首页 HTTP 200、健康接口和实际本地 Pi 解析，核对现有项目文件、历史和交互记录保留。真实探测只在独立项目运行，原失败附件任务不自动重放。记录端口、归属已核对的进程和日志。
- [x] **Step 7: 完成记录与交付。** 检查所有 Spec 验收条件均有实际证据，写验证记录和本计划完成勾选。报告源码修改入口、构建/开发命令、测试结果、最终服务链接及实际限制；不推送、不发布。仅在隔离工作区已不再需要时按原生工具规则归档。

## 覆盖自检

Spec 的源码/许可证/版本、workspace/编译器/静态资源和模型快照由 Task 1 覆盖；公开网络接口由 Task 2 覆盖；启动与开发生命周期由 Task 3 覆盖；并行基线、全新安装、应用/上游测试、真实模型、评审、原工作区和数据保留由 Task 1 的基线步骤及 Task 4 覆盖。Review Focus 五项各有归属测试；计划不改变已批准的源码范围或执行权限。
