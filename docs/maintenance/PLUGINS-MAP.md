# 自制插件与社区插件全图谱

本文档系统梳理 DSH-PX 当前集成的全部 **8 个受管自制插件**、**2 个组合装配包**、**5 个官方/社区插件成员**、**电脑操作运行组件**以及 **3 个待迁移社区插件** 的精确职责、服务契约与边界。

## 1. 组合装配层（Desktop 发行分层）

PX Desktop 不把所有能力打成单个不可拆巨包，而是由 [pack-distribution.ts](../../scripts/pack-distribution.ts) 拆分为两层：

- **`dsh-px-core`（Installation 基础层）**：内嵌 `dsh-px-updater`、`dsh-px-workbench`、`dsh-px-workspace`，随 Desktop 私有运行时激活，提供内容索引、共享存储、运行诊断与版本服务。
- **6 个独立 Profile 功能包**：`dsh-px-files`（包装 `dsh-better-sidebar@0.35.1`）、`dsh-px-taskflow`、`dsh-px-annotations`、`dsh-px-memory`、`dsh-px-computer`、`dsh-px-channels`，在“插件”主页可分别启停，升级时保留用户的禁用与自定义声明。原 `dsh-px-schedules` 与 `dsh-px-artifacts` 已于 0.14 退役，回归官方 `dsh-schedule` / `ui-schedule` 与 `ui-deliverables` / `workspace-changes`。

## 2. 8 个自制受管插件明细（[plugins.json](../../config/plugins.json)）

| 插件包                                                               | 核心职责                                                                                                                                                                              | 主要提供 / 消费的服务或路由                                                                                                                                                                      | 存储目录 / 关键特性                                                                                                                                                   |
| :------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [dsh-px-memory](../../packages/dsh-px-memory/src/index.ts)           | **角色中枢**：新会话欢迎页角色选择、会话头角色徽章、固定会话角色、跨会话有界接续、热记忆溯源、四范围知识、同角色历史检索、原生 Skills 与经验→Skill 候选回测                           | 消费 `sessions`/`systemPrompt`/`tools`/`jobs`/`mnemonMemory`/`pxRoleVm`；通过原生 Slot 优先级提供左侧“角色与记忆”、欢迎页角色芯片与会话头徽章；HTTP `/dsh-px-memory`、`/dsh-px-roles`            | `storages/dsh-px-memory/`、`storages/dsh-px-knowledge-scopes/`；复用 `dsh-mnemon-source-documents@0.6.13` 与 `dsh-mnemon-source-skills@0.6.3`                         |
| [dsh-px-channels](../../packages/dsh-px-channels/src/index.ts)       | **统一多渠道接入**（可选）：左侧“渠道与协作”统一入口（联动官方机器人扫码页）、官方飞书渠道、双模式 QQ、按聊天绑定角色、审批转发、角色信箱与 `vm-space`，并隐藏内部公共渠道预设        | 消费 `pxMemory`/`pxRoleVm`/`agents`/`agentPresets`/`im`/`imConnector`；提供 `pxQq`、左侧 `im-bots` 优先级覆盖页与 `设置 → 渠道与协作`；HTTP `/dsh-px-channels`、`/dsh-px-qq`、`/dsh-px-vm-space` | `storages/dsh-px-channels/`、`storages/dsh-px-qq/`、`storages/dsh-px-role-mail/`；内部预设 `px-channel-public` / `px-qq-public` 自动对人类列表隐藏并拒绝手动切换      |
| [dsh-px-computer](../../packages/dsh-px-computer/src/index.ts)       | **官方 CUA 安全护栏 + 三模式 Edge + 角色虚拟空间**：叠加官方原生 CUA 的硬禁止/敏感启动确认/会话暂停护栏；注册独占 `ctx.browserUse` Edge 后端；管理 WSL2 `role_vm` 与 Minecraft 输入桥 | 提供 `pxRoleVm`；通过 `ctx.tools.guard` / `tools/pre-execute` 拦截 `cua` / `cua_run_code`；注册 `px_browser` / `role_vm`；HTTP `/dsh-px-computer`                                                | 跟随官方 `ui-cua.enabled: true`（后台优先）；内置 `host-windows` 与 WSL2 隔离 `vm-guest`（[vm-wsl-manager.ts](../../packages/dsh-px-computer/src/vm-wsl-manager.ts)） |
| [dsh-px-taskflow](../../packages/dsh-px-taskflow/src/index.ts)       | **原生任务账本与证据**：Goal/Team 总览、压缩可恢复工作账本、`task_state` 冷读取、`task_wait`（最长 60s）与按需执行证据                                                                | 消费 `goals`/`teams`/`jobs`/`sessionProjections`；注册 `task_*` 工具；提供“当前任务”侧栏面板                                                                                                     | 不造第二套任务权威；工具返回与业务完成显式分离                                                                                                                        |
| [dsh-px-workbench](../../packages/dsh-px-workbench/src/index.ts)     | **轻量诊断与窗口策略**：运行与帮助诊断、已观察范围活动下界快照、模型上下文分档与跨档接续策略                                                                                          | 提供 `pxContextPolicy`、`pxAudiencePolicies`；HTTP `/dsh-px-workbench`；客户端 `运行与帮助` 设置页                                                                                               | 0.10 剥离渠道后回归轻量定位；明确声明活动零值不等于宿主空闲                                                                                                           |
| [dsh-px-workspace](../../packages/dsh-px-workspace/src/index.ts)     | **工作台共享底座**：原生会话头右侧工具入口（文件 / 当前任务 / 工具，通过 `conversation.session.header.utilities` 装配，不再使用全屏顶栏覆盖层）、会话内容索引与唯一业务共享存储所有者 | 提供 `pxWorkspace` 服务与 `pxHtmlPreview` 沙箱预览渲染器；HTTP `/dsh-px-workspace`                                                                                                               | `storages/dsh-px-workspace/`；保留旧版 `schedules` 字段只读兼容                                                                                                       |
| [dsh-px-annotations](../../packages/dsh-px-annotations/src/index.ts) | **引用与批注**：已保存消息选句、原生 `inputTriggers` 结构化引用标签与待发意见管理                                                                                                     | 注入 `pxWorkspace`、原生 `conversation` 与 `inputTriggers`                                                                                                                                       | 引用快照不可变；每组最多 20 条，不改写编辑器 DOM                                                                                                                      |
| [dsh-px-updater](../../packages/dsh-px-updater/src/index.ts)         | **版本与签名更新提示**：展示 Pack 版本与适配宿主，按固定公钥校验签名 Pack 更新清单                                                                                                    | 消费 `webServer`、`settings`；提供 `设置 → DSH-PX 版本`                                                                                                                                          | 不直接停止宿主或自行覆盖安装；桌面端仅唤起独立更新窗口                                                                                                                |

## 3. 官方与社区 6 个配套插件（[community-plugins.json](../../config/community-plugins.json) + `dsh-px-files`）

| 包名                         |   上游版本   | PX 交付形态                                      |     许可     | 负责能力与集成边界                                                                                                                                                        |
| :--------------------------- | :----------: | :----------------------------------------------- | :----------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dsh-better-sidebar`         |   `0.35.1`   | 内置于 `dsh-px-files`（含精简补丁）              |     MIT      | 文件树、CodeMirror 编辑器、交互终端、Git 变更与任务视图；适配 `0.3.0` `connection.admit()`                                                                                |
| `@deepseek-ai/dsh-im-bundle` | `0.3.0-rc.4` | 官方原包（校验 SRI 原样分发）                    |     MIT      | 官方 IM 底座、连接器框架、飞书与官方扫码 QQ Bot（`@deepseek-ai/dsh-im-connector-qq`）                                                                                     |
| `@deepseek-ai/dsh-feishu`    | `0.3.0-rc.4` | 官方原包（校验 SRI 原样分发）                    |     MIT      | 官方飞书开放能力与工具集；PX 叠加公共群聊受众护栏与角色绑定                                                                                                               |
| `dsh-context`                |   `0.97.0`   | 独立社区原包（校验 SRI 原样分发）                |  Apache-2.0  | 原生上下文构成、用量与演变观测视图，不替代任务状态或工作账本                                                                                                              |
| `dsh-mnemon`                 |   `0.5.72`   | 独立社区原包（`px-knowledge-v2` 一次性默认装配） |     MIT      | 长期记忆与知识策略底座；PX 默认启用 General 策略与四范围知识 Source，关闭自动闲时复盘/运行时记忆以防静默调用                                                              |
| `dsh-onebot-qq`              |   `0.12.1`   | 受管兼容派生 `0.12.1-px.1`                       | BSD-3-Clause | 个人 QQ 账号 OneBot 11 传输、会话桥接与 `silk-wasm` 语音解码；PX 注入受众边界、角色路由、原子持久化与安全工具过滤，见 [qq-community.json](../../config/qq-community.json) |

## 4. 电脑操作原生驱动与外部工具组件

| 组件                               |   锁定版本   | 来源 / 构建方式                                                     | 职责与安全说明                                                                                              |
| :--------------------------------- | :----------: | :------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------- |
| `@deepseek-ai/dsh-cua` + `windows` | `0.3.0-rc.4` | 随官方 DSH 0.3 运行包提供                                           | 官方原生 Windows 桌面驱动（含 `app-cast` 后台投递与 `cua_run_code`），默认开启、后台优先；PX 叠加硬安全护栏 |
| `@playwright/mcp`                  |   `0.0.86`   | `dsh-px-computer` 固定依赖                                          | 三模式本机 Microsoft Edge 自动化，以独占后端注册至官方 `ctx.browserUse`（`dsh-px-edge`）                    |
| `px-input-bridge`                  |   随 Pack    | 构建时由 Java 25 + Gradle 9.6.0 编译 `integrations/minecraft-input` | 可选的独立 Minecraft 26.3 Fabric 实例有界输入桥 JAR，不自动安装到用户游戏目录                               |

## 5. 待迁移社区插件（`deferredCommunity`）

列于 [plugins.json](../../config/plugins.json) 的 `deferredCommunity`，暂不随 Pack 预装，用户可通过原生插件管理器自行评估安装：

- **`dshmarket`**：插件市场入口，暂不作为 PX 受管默认依赖。
- **`dsh-mermaid-render`**：独立图表渲染器，待上游适配 `0.3` 宿主后再评估。
- **`dsh-find-plugin`**：插件发现助手，待上游更新宿主兼容范围后再评估。
