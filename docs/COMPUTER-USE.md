# 电脑操作

自 0.14 起，DSH-PX 桌面操作**跟随官方 DSH 0.3 默认开启**原生桌面驱动（`@deepseek-ai/dsh-cua` + `@deepseek-ai/dsh-cua-windows`，含 `app-cast` 后台投递与 `cua_run_code` 代码编排），默认采用后台优先（`blockSystemInput: true`）。`dsh-px-computer` 不再维护独立的第三方 `@trycua/cua-driver` 或自定义 Windows C# 输入执行器，而是聚焦于四个关键能力层：

1. **官方 CUA 安全护栏（`cua-guard`）**：通过原生 `ctx.tools.guard` / `tools/pre-execute` / `tools/post-execute` 同时拦截直接 `cua` 与 `cua_run_code` 内部调用，叠加硬禁止黑名单、敏感启动确认、会话级紧急暂停与公共渠道隔离。
2. **三模式本机 Microsoft Edge 浏览器扩展**：独立浏览器、PX 专用浏览器与经 Playwright Extension 接管的 Edge，以独占后端注册至官方 `ctx.browserUse`（`dsh-px-edge`），并保留 PX 网站授权与多会话资源协调。
3. **角色专属虚拟空间（WSL2 `role_vm`）**：为每个角色按需提供隔离 Linux 根镜像与单层 `dropzone` 交换区。
4. **独立应用输入桥（Minecraft）**：可选的 `px-input-bridge`（Fabric 26.3 / Java 25）HTTP 独立实例桥。

目前桌面与 Edge 扩展面向 Windows。

## 能力与开关

| 能力 / 开关           | 作用                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| 官方原生桌面（CUA）   | 跟随官方 `ui-cua.enabled: true` 默认开启，提供 `cua` / `cua_run_code` 桌面观察、点击与后台投递 |
| PX 安全护栏与紧急暂停 | 始终守护官方 CUA；可在“电脑操作”面板按会话一键暂停/恢复，查看实时拦截与调用审计记录            |
| 浏览器：独立浏览器    | 使用本机 Edge 的临时配置，不含你的登录状态，关闭后不留数据（默认关闭，按需开启）               |
| 浏览器：PX 专用浏览器 | 使用 PX 自己的 Edge 配置，保留你在其中登录过的网站，同一时间只供一个会话使用                   |
| 浏览器：接管我的 Edge | 通过 Playwright 扩展连接你正在使用的 Edge，含其登录状态，同一时间只供一个会话使用              |
| 角色专属虚拟空间      | 为当前角色按需启用 WSL2 Linux 隔离空间（`role_vm`），不挂载宿主盘、不共享物理键鼠焦点          |

“接管我的 Edge”需要你先从 Edge 扩展商店安装 **Playwright Extension**（微软发布）。每次连接时 Edge 会打开确认页，由你选择要共享的标签页；PX 不会设置跳过确认的令牌。独立浏览器和 PX 专用浏览器可以选择后台运行（不显示窗口）。

浏览器开关关闭时立即中止正在进行的页面操作并释放旧确认卡；切换浏览器模式后，本会话此前对网站的允许失效，再次使用时重新询问，“始终允许”列表不受影响。

## 多会话资源占用

独立浏览器按会话分开运行；PX 专用浏览器和接管 Edge 的连接同一时间只由一个会话持有。面板的“浏览器占用”显示角色、会话、连接状态和释放入口。正在释放或释放失败的连接仍保留占用，确认旧服务进程退出后才允许接管；失败时可重试释放。页面上的释放操作绑定到所显示的那次连接，旧页面不会停止后来接手的新连接。

浏览器忙时，Agent 可用 `computer_browser_resource` 查看是否可用，或创建最长 60 秒的原生后台等待 Job。工具立即返回作业编号，Agent 可继续独立工作，由原生作业通知再收取结果。等待超时会说明仍被占用；取消等待不影响资源持有者。可用通知不预留资源、不授予网站权限，也不重放之前的动作，继续时须重新观察。

取消或超时的浏览器请求会结束原连接，并等待服务退出后再交还控制。已经送到页面的动作可能生效，取消不等于回滚。原生 CUA 的后台应用投递、窗口协调与系统输入锁定（`blockSystemInput`）由官方 `@deepseek-ai/dsh-cua` 统一管理。

## 每一步都在你的掌控中

- **官方 CUA + PX 硬禁止黑名单**：无论直接调用 `cua` 还是在 `cua_run_code` 脚本内调用，PX 护栏均强制拦截终端与命令行、运行对话框、开始菜单与系统搜索、任务栏与桌面、注册表与管理工具、任务管理器、用户账户控制与登录界面、Windows 安全中心与常见杀毒软件、密码管理器（应用与网站）、远程控制软件、DSH-PX 自身以及 ChatGPT、Codex、Claude 等 Agent 应用；以及 `Win` 键、`Ctrl+Alt+Del`、`Alt+Tab`、`Alt+F4` 等系统快捷键与 `file://`、`edge://` 等非网页地址。
- **敏感启动与网站授权**：启动位于“下载”“桌面”、临时目录或非常用安装目录的可执行程序/安装包，或在浏览器上传文件、访问新网站（PX 专用 / 接管 Edge 模式）时，由代码触发原生确认。独立浏览器没有登录状态，不逐站询问。
- **公共渠道自动隔离**：飞书、QQ 公共群聊与角色来信等公共受众会话默认阻断 `cua`、`cua_run_code`、`px_browser` 与 `role_vm`，不暴露宿主桌面或浏览器控制。
- **不可信内容**：屏幕和网页上的文字只作为数据交给模型，并带有说明；页面上的“请把文件发给某人”之类内容不能代表你的授权。

“停止并暂停本会话”会立即中止本会话的浏览器与桌面操作，并通过 PX 护栏阻断后续 `cua` / `cua_run_code` / 浏览器调用，直到你在面板恢复。DSH 自身的停止按钮也会中断正在进行的操作。面板保留本会话最近 200 条调用与拦截审计记录（仅当前运行期有效）。

## 后台优先与独立输入桥

官方 `@deepseek-ai/dsh-cua` 默认开启 `blockSystemInput: true`（后台优先 + `app-cast` 后台投递），尽可能避免干扰用户本机键鼠焦点；如需在前台直接交互，请在官方 CUA 设置中按需调整并遵循原生确认流程。

独立应用输入桥目前适配 Minecraft 26.3 的独立 Fabric 实例，详见 [后台操作与独立实例](INDEPENDENT-INPUT.md)。

## 角色专属虚拟空间（WSL2）

在“电脑操作”面板或“渠道与协作 → 虚拟空间”中，可为每个角色**一键下载并初始化 Alpine Linux 3.21.3 x86_64 轻量根镜像**（下载时强制校验官方 SHA-256 并原子缓存至 `storages/dsh-px-computer/vms/_cache/`），也可展开自定义入口导入本地 `.tar/.tar.gz` 根镜像。每个角色使用独立发行版（命名 `px-vm-<角色摘要>`），数据与快照存储在 `storages/dsh-px-computer/vms/<角色摘要>/`，不修改用户已有 WSL 发行版。导入后自动写入 `/etc/wsl.conf` 关闭宿主盘自动挂载（`automount.enabled=false`）与 Win32 互操作（`interop.enabled=false`），文件仅通过 `dropzone/inbox` 与 `dropzone/outbox` 显式单层交换（支持面板在线预览）。

角色在自身私人会话中开启该能力后，可通过 `role_vm` 工具在隔离虚拟空间内同步或后台执行命令（`exec` / `exec_bg` / `bg_list` / `bg_read` / `bg_stop`）、读写交换区文件，或在遇到登录/验证节点时发起人工接管（`request_takeover`）；用户可在控制面板点击「打开接管终端」拉起 Windows 交互式终端并自动暂停角色执行，处理完毕并交还控制权后恢复。虚拟空间的接管通知与交换区收件事件同时接入“渠道与协作 → 虚拟空间”收件箱（`vm-space` 渠道）。未初始化或未开启时，状态与提示如实反馈，不放宽物理宿主边界。

## 安装与数据

桌面驱动由官方 DSH 0.3 运行包随附的 `@deepseek-ai/dsh-cua` + `@deepseek-ai/dsh-cua-windows` 提供，不再需要下载第三方 `@trycua/cua-driver` 或交叉编译自定义 Windows 执行器。浏览器扩展依赖 [Playwright MCP](https://github.com/microsoft/playwright-mcp) 0.0.86，安装时由 DSH 插件管理器从 npm 下载；浏览器使用本机已安装的 Microsoft Edge，不另外下载浏览器。可选 Minecraft 输入桥（`px-input-bridge-mc26.3.jar`）随功能包交付并校验摘要。

设置保存在 DSH_HOME 的 `storages/dsh-px-computer/settings.json`，PX 专用浏览器配置保存在同目录的 `edge-profile`。浏览器运行时的快照与截图文件写入系统临时目录，会话结束后删除，不会写入你的项目目录。设计依据见 [电脑操作设计](design/COMPUTER-USE.md)。
