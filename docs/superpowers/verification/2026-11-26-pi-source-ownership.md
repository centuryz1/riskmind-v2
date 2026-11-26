# Pi 源码迁移验证

2026-11-26。在用户要求的当前工作区 `main` 分支实施，起点为 `bdd3886`。源码迁移、应用回归、独立评审及当前工作台重启验收已完成。最终产品代码提交为 `4d2fe40`，后续提交仅更新交付记录。

| 验收项 | 实际结果 |
| --- | --- |
| 源码与许可证 | 纳入 Pi `v1.6.0`、提交 `faac585884ae2c013a6b1400f3e9e77f10b34bac` 的 8 个运行包及公共配置/脚本，共 1,886 个上游被跟踪文件；保留 MIT 许可全文。源码为仓库普通文件。 |
| 模型快照 | 发布 tarball SRI 已核验；43 个提供方 JSON 和 manifest 已纳入。schema `6`、逐文件 SHA256、固定结构/manifest/44 个生成模块哈希及上游结构校验均通过。缺失、过期、JSON/生成绑定/聚合映射损坏及 autocrlf 检出测试通过。 |
| 本地依赖 | 8 个私有 `1.6.0` workspace；锁文件、实际链接及根/3 个插件目录/8 个 workspace 的 96 次 ESM 解析均为本地源码产物。插件或 workspace 私有注册表副本、越界链接与缺失产物会失败。 |
| 全新安装 | 无依赖/构建产物/用户数据/凭据的全新副本完成 `npm ci --ignore-scripts`、源码构建、解析检查与类型检查。安装日志无 8 个已发布 Pi tarball 下载，锁文件使用本地链接。模型目录未在线生成。 |
| 默认构建 | AI 默认 `build` 离线，Coding Agent 默认 `build` 为 unbundled；声明、静态资源、CLI 与 RPC 入口存在。每轮构建安全清理旧输出，删除源码后的暖构建明确拒绝旧导出。冷安装后 `pi --version` 与 `pi-ai --help` 经真实离线 npm exec 成功；补链禁用安装脚本与清单保存。Windows junction 和带空格路径验证通过。 |
| 网络接口 | 公共 SDK 导出 `configureHttpDispatcher`，应用静态调用一次。真实 CONNECT 代理与 NO_PROXY localhost 绕过、重复初始化测试通过；TLS 验证启用。 |
| 启动/开发 | 全新副本实际 `npm start` 构建并提供首页；最终 Python 控制器运行真实 `npm run dev`，初次仅启动一个服务，Pi 源码 VERSION 修改进入新 HTTP 服务且活动 SSE 正常结束。两次编译错误期间均无旧产物启动（含后续应用编辑），修正后恢复；生成文件不触发重启。双击入口调用 `npm start`。 |
| 开发生命周期 | 串行合并事件、构建期间变更、失败后的重建要求和关闭测试通过；初始化期间断开的 SSE 不写头、不创建心跳或注册客户端。IPC 重复关闭及父连接断开释放服务端口；真实 Python 进程结束，独立测试进程保持运行。实际 Windows 构建目录属性通知不再造成循环，文件修改/删除及目录 rename 仍受监视。源码与开发聚焦回归 **25/25**。 |
| 应用回归 | 完整 TypeScript **207/207**，Python **48/48**，无失败/跳过；公共文件操作 **7/7**。 |
| 上游相关回归 | Agent 循环/Agent/TypeBox：3 文件 **82/82**；HTTP/SDK 会话/客户端身份/Skills：4 文件 **17/17**。 |
| 真实模型 | 隔离临时项目使用已有模型配置，`deepseek / deepseek-flash` 最终回复 **OK**，无模型错误。会话 `01a215dd-fffb-7313-9b04-877bd1e5a4c1`；普通测试只使用本地脚本化传输。 |
| 工具与会话 | 既有通用 Agent 集成测试执行真实 Python、保存成果及会话；交互、暂停、恢复、取消、分支和隔离回归通过。 |
| 现有工作区 | 24 个基线源码文件原始字节保留；共享 SessionHost 的既有修改及 CRLF、README 的既有编辑均保留；13 个用户项目/历史文件 SHA256 完全一致。仅暂存迁移拥有的文件和共享文件行。 |
| 独立评审 | gpt-6.1-sol max 首轮四项 Important 与一项 CLI 兼容问题全部修复；随后针对新 SSE 竞态及 Windows 开发循环做聚焦复核。最终 `4d2fe40` 通过，无剩余发现；独立文件事件分类检查 **21/21**。无暂缓项。 |
| 最终工作台 | 已核对旧服务的创建时间、命令及 npm 祖先后仅停止该服务；标准隐藏 `npm start` 加载 `4d2fe40`。首页 HTTP 200，`/api/v2/health` 正常、Pi `1.6.0`，现有项目数 1；根目录 96 次解析、类型检查、两条 CLI 与保留审计通过。服务 PID **24788**，npm 父 PID **28728**，创建时间 `2026-11-26T13:12:18.4251040+08:00`；地址 `http://127.0.0.1:8820/`。Python 为 `C:\anaconda3\python.exe`。 |

验证副本：`C:\Users\century\AppData\Local\Temp\riskmind Pi fresh source xvs1ch93`。最终已移除仅用于调查的 dev 事件日志，2,044 个记录文件与主工作区字节一致且哈希核对通过；该副本完成最终 96 次解析、类型检查和两条 CLI 检查。冷安装已验证，无需重复安装。

完整日志、基线差异、保留审计和最终服务记录归档目录为 `D:\Codex\RiskMind\pi-source-ownership-20261126-0788700b`。关键证据：`task-4-tests.log`、`checkpoint-final-python.log`、`review-final-upstream-agent.log`、`review-final-upstream-sdk.log`、`final-dev-report.json`、`final-dev-process-294717e476.log`、`final-fresh-audit.json`、`final-main-check.log`、`final-main-typecheck.log`、`final-service.json` 和 `preservation.json`。服务 stdout/stderr 原始文件仍在系统临时目录，另复制快照进入归档。

维护决定：上游 SDK 会话用例原有 Unix 路径分隔符假设，并在本机误选了不可用的 WSL Bash。用例改为平台路径与提示规范化路径校验，Windows 使用实际 Git Bash 的 `pwd -W`，保留真实会话目录/提示/工具行为断言；测试末尾统一释放会话并校验临时目录后重试清理。若适配错误可能漏检平台路径回归，实际 Bash cwd 和会话目录断言继续约束该风险。SDK 验证命令的 PATH 显式加入 `C:\Git\bin`，没有修改系统配置。

维护决定：44 个生成模型模块按 LF 规范化后的完整源码 SHA256 固定为 `366131c88964cacf5c9483371d4cd3c8edaf793a95b77ff00c671976bdd5c1fd`。此前结构检查未拒绝错误的 JSON 导入、展开调用和聚合映射，固定源码哈希补齐这些检查；合法格式变化也需在显式更新模型目录时同步维护固定值。

早期探针的 Node 原生异常退出、日志就绪竞态和一次初始 SSE 读空均保留在归档。最终观察性 Python 探针完整通过，初次只启动一个服务；先前初始 SSE 现象没有在最终运行复现，不宣称已确定其单一根因。控制器时间校验与副本记录问题已在验证脚本中修正，未改变产品行为。

最终 task-done 首次运行的 207 个断言通过，但额外的 generic-agent 文件 after-hook 在清理临时目录时返回 Windows `EPERM`；失败没有记为任务完成。该既有 fixture 未改动，无现存测试 Python/Bash/Node 进程；同一 shell 的聚焦组 8/8 和完整重跑 207/207 均通过，未为此修改产品或测试源码。失败日志 `task-4-tests-cleanup-failed.log`、聚焦日志 `task-4-generic-teardown.log` 和残留 `.interaction-test-YM7oVY` 目录保留，未宣称已确定或修复该次系统清理异常的根因。

本轮未运行全部上游提供方、TUI、其他应用或远程 API 测试。真实模型证据限于上述一次连接与回复，不代表所有提供方或业务建模验收。原失败附件任务未重放。

自动批准审查拒绝删除临时目录 `C:\Users\century\AppData\Local\Temp\riskmind-pi-review-early-sse-a174b99e89f5425092ab4e2d5e432536`，返回理由仅为 `blocked by policy`；该目录保留，未换工具绕过拒绝。仅归档并清理本计划的 ignored 工作目录，原有四个 `.interaction-test-*` 保留。

```powershell
npm ci --ignore-scripts
npm run build:pi
npm run check:pi
npm run typecheck
npm run test:ts
python -X utf8 -m pytest tests/py -q
npm run verify:pi:live
```
