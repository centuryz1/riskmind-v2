# Pi 源码纳入 RiskMind

日期：2026-11-26。状态：设计与实施计划已获用户批准，并按用户要求在当前 main 分支实施；源码、构建和模型连接验证已完成，最终独立评审及工作台重启验收进行中。结果记录于 `../verification/2026-11-26-pi-source-ownership.md`。

## 目标与依据

用户要求：“把 pi 源码纳入项目，直接修改维护成我们的项目”。Pi 的 Agent 循环、模型适配、工具与会话实现成为 RiskMind 仓库内可修改、可构建的代码，后续维护通过本仓库的版本记录完成。

用户已确认采用以下范围：纳入 Pi 1.6.0 的 8 个运行时包，通过本地 npm workspace 使用它们，固定构建与模型目录，将代理初始化纳入公共接口，并验证现有应用兼容性。内部包名继续用于插件兼容。

本方案选择运行时源码直接纳入仓库。完整上游仓库还包含独立应用与其他子系统；同时全面改包名需要适配第三方插件。两者都增加本次迁移工作，运行时源码范围足以实现当前 Agent 的自主维护。

## 源码范围与归属

源码基线：

- 上游仓库：`https://github.com/earendil-works/pi.git`。
- 标签：`v1.6.0`。
- 提交：`faac585884ae2c013a6b1400f3e9e77f10b34bac`。
- 许可证：MIT，保留 `Copyright (c) 2025 Mario Zechner` 及许可全文。

目录为本仓库内普通文件，由 RiskMind 的 Git 直接跟踪：

```text
pi/
  LICENSE
  SOURCE.md
  tsconfig.base.json
  vitest.base.ts
  scripts/
  packages/
    agent/
    ai/
    coding-agent/
    codemode/
    mcp/
    schema/
    telemetry/
    tui/
```

| 源码目录 | 保留的内部包名 | 职责 |
| --- | --- | --- |
| `pi/packages/agent` | `@earendil-works/pi-agent-core` | Agent 循环与工具执行 |
| `pi/packages/ai` | `@earendil-works/pi-ai` | 模型目录、提供方和流式调用 |
| `pi/packages/coding-agent` | `@earendil-works/pi-coding-agent` | SDK、会话、资源与扩展 |
| `pi/packages/codemode` | `@earendil-works/pi-codemode` | 代码工具运行支持 |
| `pi/packages/mcp` | `@earendil-works/pi-mcp` | MCP 支持 |
| `pi/packages/schema` | `@earendil-works/pi-schema` | Schema 类型与校验 |
| `pi/packages/telemetry` | `@earendil-works/pi-telemetry` | Pi 内部追踪支持 |
| `pi/packages/tui` | `@earendil-works/pi-tui` | SDK 所依赖的终端组件与工具 |

每个包保留上游 Git 跟踪的源码、测试、配置、文档、示例和静态资源。补齐其构建与选定测试需要的公共脚本和配置。上游 `.git`、发布自动化及其他应用不进入本地运行链。

`pi/SOURCE.md` 记录基线、纳入范围、许可证、模型目录快照来源与校验值，以及 RiskMind 对包清单、构建和公共 API 的维护改动。8 个包初始版本均保留 `1.6.0`，设置为私有包。RiskMind 后续修改由本仓库提交与发布版本识别；同步上游更新时明确评审差异。

## 本地依赖与构建

根 `package.json` 显式声明这 8 个 workspace。现有 Pi 导入以及第三方插件的 Pi 依赖都解析到这些本地包；内部依赖版本保持与本地 workspace 一致。更新根锁文件，覆盖全部直接与传递 Pi 运行时依赖。

安装与验证必须检查两层证据：锁文件中 8 个 Pi 包均为本地链接，实际模块解析路径经 `realpath` 后均位于本仓库的 `pi/packages/`。插件目录下也执行解析检查，防止出现第二份注册表 Pi。

构建工具与运行要求：

- Node.js 最低版本沿用 `24.15.0`。
- TypeScript 固定为上游使用的 `7.0.2`。
- Pi 使用上游 ES2024、声明和相对导入重写配置。应用编译配置对齐所需的 ES2024 类型，继续使用现有 NodeNext 和严格检查。
- 保留第三方运行依赖的固定版本；新增构建、测试依赖记录在根锁文件。
- 依赖安装使用 `npm ci --ignore-scripts`，随后显式执行本项目构建。

根目录提供 `npm run build:pi`，依次构建：`telemetry → schema → tui → codemode → mcp → ai → agent → coding-agent`。AI 使用 `build:offline`，Coding Agent 使用 `build:unbundled`，保留 SDK、声明及静态资源复制步骤。Web Agent 的验收使用该构建产物。

包的公开入口指向从本地源码生成的 `dist`。各包的 `dist`、缓存与依赖目录被 Git 忽略。全新检出可以从被跟踪的文件完成构建；构建失败或缺少产物时，启动明确失败。

## 固定模型目录

上游 Git 未纳入发布包所需的 `src/providers/data/*.json`。本次从固定的 `@earendil-works/pi-ai@1.6.0` 发布包取出模型目录 JSON 和 `.manifest.json`，纳入本地 AI 源码资源目录。

提取前核对发布包版本与锁文件中的发布包完整性记录，提取后核对 manifest 的逐文件 SHA256、schema、模型结构和提供方集合。记录快照来源、发布包完整性及 manifest 校验值；本地源码的模型数据校验在构建时继续执行。

当前安装的 1.6.0 快照已核对：43 个提供方，schema 为 `6`，逐文件哈希与 manifest 一致。结构哈希为 `cf81c98674754d33b055b4849f575837848dbaf14f64709a3443a445b4a98a62`，manifest 文件 SHA256 为 `cc46553f3f008788e667600a873d3d83a4df8fe46c67b06c65b16fd828450e8b`。实际从发布包提取时再次核对这些值。

正常构建、启动和开发重建使用已纳入的快照，不调用在线模型目录生成步骤。以后更新模型目录时显式运行生成和校验，将生成的源码结构与 JSON 一起审阅、提交。

## 启动、开发与第一项源码改动

`npm start` 在运行服务前完成 Pi 构建；`start_v2.cmd` 走同一启动入口，确保双击启动也使用项目内构建的 Agent。

`npm run dev` 先构建并启动服务，监视应用代码和 Pi 的源码、资源、构建配置。Pi 相关文件变化时，合并连续事件，停止该开发命令拥有的服务进程，按依赖顺序重建，成功后重新启动。构建失败时输出错误并等待修正，不启动失败的产物。监视排除 `dist`、`node_modules` 和其他生成目录，避免重建循环。应用代码变化继续支持开发重启。

首次维护改动是在本地 Coding Agent 公共 SDK 入口导出已有的 `configureHttpDispatcher(timeoutMs?: number): void`。RiskMind 的 `server/http-runtime.ts` 改用这个公开导出，保留现有启动时执行一次的初始化行为。

这项改动使模型请求继续遵循 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`，并以真实代理回归验证。TLS 验证保持启用。公开接口出现在本地构建中、应用实际使用该接口，是源码改动已进入运行链的直接证据。

## 兼容与工作区要求

迁移以当前项目的前端/API、工具、插件、项目隔离和 Pi JSONL 会话为兼容基准。保留当前自定义工具、持久 Python、用户问答、暂停、取消、恢复和分支语义；文件访问与执行权限沿用现有边界。

当前工作区存在与插件、模型资产和前端有关的未提交修改。实施时先记录基线，保留这些修改及其暂存状态，只提交和报告本次源码迁移的差异。项目输入、成果、配置、历史和已保存的交互状态均保留。

应用兼容验收使用已记录的完整当前源码基线，包括现有未提交功能。全新安装验证在独立目录复制该基线，排除依赖、构建产物和用户数据；Pi 本身的构建输入须由本次纳入并跟踪的源码和资源提供。该验证副本不把并行功能的未提交文件自动归入本次提交。

最终服务重启针对用户实际使用的工作区。测试中的临时项目与模型调用不写入现有用户会话，也不自动重放先前失败的附件任务。实施过程中的开发重启与最终服务重启均沿用现有中断恢复机制。

## 验收条件

1. 在全新临时目录中，以本次纳入并跟踪的 Pi 源码、资源、配置和根锁文件完成 `npm ci --ignore-scripts`、`npm run build:pi`，再基于已记录的当前应用源码验证类型检查和服务启动；无需下载任何已发布的 Pi 运行包，也无需联网更新模型目录。
2. 8 个 Pi 包的锁文件链接、根目录解析和现有插件目录解析均指向本地 workspace；缺失本地构建会明确报错。
3. 本地 SDK 的公开代理接口从源码生成，RiskMind 实际调用该接口；现有真实 CONNECT 代理与 NO_PROXY 回归通过，TLS 验证保持启用。
4. `npm start` 和双击启动入口使用本地构建。开发命令验证源码变更后的重建与重启、构建错误后的等待恢复，以及生成文件不会触发重建循环。
5. 本项目现有 TypeScript 和 Python 回归通过。新增验证覆盖依赖解析、模型快照校验和构建/开发流程；Pi 源码的测试聚焦 Agent 循环、SDK 与网络配置，远程提供方及非本次范围的上游测试另列实际结果。
6. 使用隔离临时项目完成一次实际已配置模型调用，并核对至少一项现有工具/会话集成行为。脚本化响应测试与真实模型结果分别记录。
7. 验证完成后重启当前工作台，检查首页、健康接口及实际本地模块解析，确认保留用户项目文件和历史。未满足的条件如实保留为未完成。

## 当前审阅边界

本文件固定迁移的范围、接口和验收要求。书面设计批准后编写实施计划；计划审阅及执行方式确定后开始源码纳入、依赖安装与产品代码修改。
