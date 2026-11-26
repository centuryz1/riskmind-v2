# Pi 源码迁移验证

2026-11-26。在用户要求的当前工作区 `main` 分支实施，起点为 `bdd3886`。应用与源代码验证已完成；最终独立评审和实际工作台重启正在进行。

| 验收项 | 实际结果 |
| --- | --- |
| 源码与许可证 | 纳入 Pi `v1.6.0`、提交 `faac585884ae2c013a6b1400f3e9e77f10b34bac` 的 8 个运行包及公共配置/脚本，共 1,886 个上游被跟踪文件；保留 MIT 许可全文。源码为仓库普通文件。 |
| 模型快照 | 发布 tarball SRI 已核验；43 个提供方 JSON 和 manifest 已纳入。schema `6`、逐文件 SHA256、固定结构/manifest 哈希及上游结构校验均通过。损坏、缺失、过期及 autocrlf 检出测试通过。 |
| 本地依赖 | 8 个私有 `1.6.0` workspace；锁文件、实际链接及根/3 个插件目录的 32 次 ESM 解析均为本地源码产物。注册表副本、越界链接与缺失产物会失败。 |
| 全新安装 | 无依赖/构建产物/用户数据/凭据的全新副本完成 `npm ci --ignore-scripts`、源码构建、解析检查与类型检查。安装日志无 8 个已发布 Pi tarball 下载，锁文件使用本地链接。模型目录未在线生成。 |
| 默认构建 | AI 默认 `build` 离线，Coding Agent 默认 `build` 为 unbundled；声明、静态资源、CLI 与 RPC 入口存在。Windows junction 和带空格路径验证通过。 |
| 网络接口 | 公共 SDK 导出 `configureHttpDispatcher`，应用静态调用一次。真实 CONNECT 代理与 NO_PROXY localhost 绕过、重复初始化测试通过；TLS 验证启用。 |
| 启动/开发 | 全新副本实际 `npm start` 构建并提供首页；`npm run dev` 中 Pi 源码 VERSION 修改进入新 HTTP 服务。两次编译错误期间未启动旧产物（含后续应用编辑），修正后恢复；生成文件没有触发重启循环。双击入口调用 `npm start`。 |
| 开发生命周期 | 串行合并事件、构建期间变更、失败后的重建要求和关闭测试通过。IPC 重复关闭及父连接断开释放服务端口；真实 Python 进程结束，独立测试进程保持运行。 |
| 应用回归 | TypeScript **195/195**，Python **48/48**，无失败/跳过；公共文件操作 **7/7**。 |
| 上游相关回归 | Agent 循环/Agent/TypeBox：3 文件 **82/82**；HTTP/SDK 会话/客户端身份/Skills：4 文件 **17/17**。 |
| 真实模型 | 隔离临时项目使用已有模型配置，`deepseek / deepseek-flash` 最终回复 **OK**，无模型错误。会话 `01a215dd-fffb-7313-9b04-877bd1e5a4c1`；普通测试只使用本地脚本化传输。 |
| 工具与会话 | 既有通用 Agent 集成测试执行真实 Python、保存成果及会话；交互、暂停、恢复、取消、分支和隔离回归通过。 |
| 现有工作区 | 25 个基线源码文件原始字节保留，README 的既有编辑保留；13 个用户项目/历史文件 SHA256 完全一致。仅暂存迁移拥有的文件和共享文件行。 |
| 独立评审 | 待记录最终结论。 |
| 最终工作台 | 待重启与首页/健康/模块路径验收。 |

验证副本：`C:\Users\century\AppData\Local\Temp\riskmind Pi fresh source xvs1ch93`。日志在本计划的 `.superpowers/sdd/2026-11-26-pi-source-ownership/`，交付前归档到独立验证目录。

维护决定：上游 SDK 会话用例原有 Unix 路径分隔符假设，并在本机误选了不可用的 WSL Bash。用例改为平台路径与提示规范化路径校验，Windows 使用实际 Git Bash 的 `pwd -W`，保留真实会话目录/提示/工具行为断言；测试末尾统一释放会话并校验临时目录后重试清理。若适配错误可能漏检平台路径回归，实际 Bash cwd 和会话目录断言继续约束该风险。SDK 验证命令的 PATH 显式加入 `C:\Git\bin`，没有修改系统配置。

本轮未运行全部上游提供方、TUI、其他应用或远程 API 测试。真实模型证据限于上述一次连接与回复，不代表所有提供方或业务建模验收。原失败附件任务未重放。

```powershell
npm ci --ignore-scripts
npm run build:pi
npm run check:pi
npm run typecheck
npm run test:ts
python -X utf8 -m pytest tests/py -q
npm run verify:pi:live
```
