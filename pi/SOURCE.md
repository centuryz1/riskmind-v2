# RiskMind 维护的 Pi 源码

本目录是 RiskMind 仓库直接跟踪、修改和构建的 Agent 源码。

- 上游：https://github.com/earendil-works/pi.git
- 标签：`v1.6.0`
- 提交：`faac585884ae2c013a6b1400f3e9e77f10b34bac`
- 许可证：MIT，保留 `LICENSE` 中的 Copyright (c) 2025 Mario Zechner。
- 范围：agent、ai、coding-agent、codemode、mcp、schema、telemetry、tui 的全部 1,881 个上游被跟踪文件，以及根许可证、TypeScript/Vitest 配置和公共文件操作脚本，共 1,886 个文件。未包含上游 Git 元数据和其他应用。

八个包保留 `@earendil-works/*` 包名及 `1.6.0` 版本以兼容插件，均设为私有 workspace。运行入口来自本地源码生成的 `dist`，锁文件和根/插件 ESM 解析由 `npm run check:pi` 校验。

模型快照来自 `@earendil-works/pi-ai@1.6.0` 的发布 tarball：

`https://registry.npmjs.org/@earendil-works/pi-ai/-/pi-ai-1.6.0.tgz`

提取前已核对完整性：

`sha512-9hL+eygFDEiFp//cydeUfmFsKmEqpmvsNPb10Y1W8+m5K9O+sx1hMStfu6nukrBD5sl6mP4RykCYBBNEgsVLfw==`

`packages/ai/src/providers/data/` 保存 43 个提供方 JSON 和 `.manifest.json`。schema 为 `6`，结构 SHA256 为 `cf81c98674754d33b055b4849f575837848dbaf14f64709a3443a445b4a98a62`，manifest SHA256 为 `cc46553f3f008788e667600a873d3d83a4df8fe46c67b06c65b16fd828450e8b`。每次构建检查原始字节哈希及上游模型结构校验，Git 属性关闭快照的换行转换。另对 43 个完整生成分片与聚合文件按路径排序、内容规范化为 LF 后的 JSON 对象计算 SHA256，固定为 `366131c88964cacf5c9483371d4cd3c8edaf793a95b77ff00c671976bdd5c1fd`；错误的 JSON 导入、提供方调用及聊天/图像/分类器映射均会被拒绝。

本地构建适配：

- 编译器固定为 TypeScript `7.0.2`；保留上游 ES2024、声明、静态资源和相对导入重写配置。
- AI 的默认 `build` 调用 `build:offline`，使用已纳入的模型快照。
- Coding Agent 的默认 `build` 调用 `build:unbundled`；`./rpc-entry` 和 CLI 入口对齐 `dist/rpc-entry.js`、`dist/cli.js`。
- 公共文件清理脚本验证绝对路径及实际路径归属，拒绝删除包根或包外目标。
- 每个包编译前调用其安全 `clean`，删除已移除或重命名源码留下的旧产物；构建后检查根、3 个插件和 8 个 Pi workspace 的 96 次模块解析。
- 构建完成后使用 `npm rebuild --ignore-scripts --bin-links --no-save` 仅重新链接 8 个本地 Pi 包，补建 `pi` 和 `pi-ai` 命令；关闭配置保存及安装/prepare 脚本。开发监视过滤已有目录的属性变更通知，继续响应源码编辑、删除和目录移动，避免清理构建产物造成重复重建。
- Coding Agent 的公共 SDK 导出已有的 `configureHttpDispatcher(timeoutMs?: number): void`，RiskMind 服务静态调用一次，让嵌入式模型请求遵循代理及 NO_PROXY 配置。真实 CONNECT 代理回归核对重复初始化和 localhost 绕过，TLS 验证继续启用。
- Coding Agent 与 MCP 的 `cross-spawn` 固定为 `7.1.2`，根依赖覆盖同步约束插件间接依赖，修复 Windows 批处理启动时的参数注入问题（GHSA-ghv9-86vm-4v8m）。
- SDK 会话管理用例适配 Windows 的路径分隔符、提示中规范化路径与 Git Bash `pwd -W`，仍核对真实会话目录、提示和 Bash 工作目录；测试结束统一释放会话，并在已校验的临时目录内重试 Windows 文件清理。

安装使用 `npm ci --ignore-scripts`，随后执行 `npm run build:pi`。正常构建和启动不会在线生成模型目录。更新模型目录需显式执行上游生成命令，核对并同时更新生成源码、JSON、manifest、本地固定校验值和本说明，经测试后提交。后续源码改动与上游同步由 RiskMind Git 提交记录维护。

`npm start` 的 `prestart` 执行同一源码构建，`start_v2.cmd` 调用该入口。`npm run dev` 监视源码与构建配置，以串行调度合并事件；Pi 变化时通过 IPC 等待服务关闭、重建并等待新服务就绪。失败构建保持重建要求，关闭或父进程断开会结束活动 SSE、排空正在初始化的会话并清理活动 Python 工作进程。
