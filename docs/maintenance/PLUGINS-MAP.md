# 自制插件与社区插件全图谱

本文档系统梳理 DSH-PX 当前集成的全部 **10 个受管自制插件**、**2 个组合装配包**、**5 个活跃/派生社区插件**、**电脑操作运行驱动**以及 **3 个待迁移社区插件** 的精确职责、服务契约与边界。

## 1. 组合装配层（Desktop 发行分层）

PX Desktop 不把所有能力打成单个不可拆巨包，而是由 [pack-distribution.ts](../../scripts/pack-distribution.ts) 拆分为两层：

- **`dsh-px-core`（Installation 基础层）**：内嵌 `dsh-px-updater`、`dsh-px-workbench`、`dsh-px-workspace`，随 Desktop 私有运行时激活，提供内容索引、共享存储、运行诊断与版本服务。
- **8 个独立 Profile 功能包**：`dsh-px-files`（包装 `dsh-better-sidebar@0.33.0`）、`dsh-px-taskflow`、`dsh-px-artifacts`、`dsh-px-annotations`、`dsh-px-schedules`、`dsh-px-memory`、`dsh-px-computer`、`dsh-px-channels`，在“插件”主页可分别启停，升级时保留用户的禁用与自定义声明。

## 2. 10 个自制受管插件明细（[plugins.json](../../config/plugins.json)）

| 插件包                                                               | 核心职责                                                                                                                                                        | 主要提供 / 消费的服务或路由                                                                                                                                         | 存储目录 / 关键特性                                                                                                                                              |
| :------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [dsh-px-memory](../../packages/dsh-px-memory/src/index.ts)           | **角色中枢**：固定会话角色、跨会话有界接续、热记忆溯源（含冲突重叠检测与 `replacesId` 原子替换）、四范围知识、同角色历史检索、原生 Skills 与经验→Skill 候选回测 | 消费 `sessions`/`systemPrompt`/`tools`/`jobs`/`mnemonMemory`/`pxRoleVm`；提供 `pxMemory`/`pxNativeHistorySubjects`/`pxRoleNavigation`；HTTP `/dsh-px-memory`        | `storages/dsh-px-memory/`、`storages/dsh-px-knowledge-scopes/`；8 子目录、0 `any`；复用 `dsh-mnemon-source-documents@0.6.8` 与 `dsh-mnemon-source-skills@0.5.21` |
| [dsh-px-channels](../../packages/dsh-px-channels/src/index.ts)       | **统一多渠道接入**（可选）：飞书受管接收、普通 QQ 账号接入、统一收件与三档注意力、按聊天绑定角色、审批转发、受控角色通信与虚拟空间渠道（`vm-space`）            | 消费 `pxMemory`/`pxRoleVm`/`agents`/`agentPresets`/`dshIm`；提供 `pxQq` 与统一设置页 `设置 → 渠道与协作`；HTTP `/dsh-px-channels`、`/dsh-px-qq`、`/dsh-px-vm-space` | `storages/dsh-px-channels/`、`storages/dsh-px-qq/`、`storages/dsh-px-role-mail/`；从 0.10 起吸收原 `dsh-px-qq` 并兼容旧配置                                      |
| [dsh-px-computer](../../packages/dsh-px-computer/src/index.ts)       | **具身电脑、浏览器与角色专属虚拟空间**：经会话授权操作 Windows 桌面应用、Playwright 浏览器与 WSL2 隔离角色虚拟空间，默认关闭                                    | 提供 `pxRoleVm`；注册 `computer_*` / `browser_*` / `role_vm` 工具；HTTP `/dsh-px-computer`（含 `environments`、`vmHost` 与 `roleVm`）；前置审批与前景租约           | 可取消独立驱动子进程；内置 `host-windows` 与 WSL2 隔离 `vm-guest`（[vm-wsl-manager.ts](../../packages/dsh-px-computer/src/vm-wsl-manager.ts)）                   |
| [dsh-px-taskflow](../../packages/dsh-px-taskflow/src/index.ts)       | **原生任务账本与证据**：Goal/Team 总览、压缩可恢复工作账本、`task_state` 冷读取、`task_wait`（最长 60s）与按需执行证据                                          | 消费 `goals`/`teams`/`jobs`/`sessionProjections`；注册 `task_*` 工具；提供“当前任务”侧栏面板                                                                        | 不造第二套任务权威；工具返回与业务完成显式分离                                                                                                                   |
| [dsh-px-workbench](../../packages/dsh-px-workbench/src/index.ts)     | **轻量诊断与窗口策略**：运行与帮助诊断、已观察范围活动下界快照、模型上下文分档与跨档接续策略                                                                    | 提供 `pxContextPolicy`；HTTP `/dsh-px-workbench`；客户端 `运行与帮助` 设置页                                                                                        | 0.10 剥离渠道后回归轻量定位；明确声明活动零值不等于宿主空闲                                                                                                      |
| [dsh-px-workspace](../../packages/dsh-px-workspace/src/index.ts)     | **工作台共享底座**：顶栏工具入口（文件 / 当前任务 / 工具）、会话内容索引与唯一业务共享存储所有者                                                                | 提供 `pxWorkspace` 服务与 `pxHtmlPreview` 沙箱预览渲染器；HTTP `/dsh-px-workspace`                                                                                  | `storages/dsh-px-workspace/`；供 `artifacts`/`annotations`/`schedules` 通过 `packages/shared/workspace/` 协作                                                    |
| [dsh-px-annotations](../../packages/dsh-px-annotations/src/index.ts) | **引用与批注**：已保存消息选句、原生 `inputTriggers` 结构化引用标签与待发意见管理                                                                               | 注入 `pxWorkspace`、原生 `conversation` 与 `inputTriggers`                                                                                                          | 引用快照不可变；每组最多 20 条，不改写编辑器 DOM                                                                                                                 |
| [dsh-px-schedules](../../packages/dsh-px-schedules/src/index.ts)     | **定时任务**：单次/周期定时任务配置、投递状态追踪与安全启停                                                                                                     | 注入 `pxWorkspace` 与会话输入服务                                                                                                                                   | 服务离线不补发积压；从损坏备份恢复时默认暂停                                                                                                                     |
| [dsh-px-artifacts](../../packages/dsh-px-artifacts/src/index.ts)     | **产物面板**：会话产物列表归集与快速预览跳转                                                                                                                    | 注入 `pxWorkspace` 与右侧栏服务                                                                                                                                     | 轻量无独立存储，完全依赖 `pxWorkspace` 索引                                                                                                                      |
| [dsh-px-updater](../../packages/dsh-px-updater/src/index.ts)         | **版本与签名更新提示**：展示 Pack 版本与适配宿主，按固定公钥校验签名 Pack 更新清单                                                                              | 消费 `webServer`、`settings`；提供 `设置 → DSH-PX 版本`                                                                                                             | 不直接停止宿主或自行覆盖安装；桌面端仅唤起独立更新窗口                                                                                                           |

## 3. 活跃与派生的 5 个社区插件（[community-plugins.json](../../config/community-plugins.json)）

| 社区包               | 上游版本 | PX 交付形态                                      |     许可     | 负责能力与集成边界                                                                                                                                                        |
| :------------------- | :------: | :----------------------------------------------- | :----------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `dsh-better-sidebar` | `0.33.0` | 内置于 `dsh-px-files`（含精简补丁）              |     MIT      | 文件树、CodeMirror 编辑器、交互终端、Git 变更与任务视图；`0.33.0` 已内置前端大依赖并原生修复目录跳根/保存竞态/文档图片                                                    |
| `dsh-context`        | `0.90.1` | 独立社区原包（校验 SRI 原样分发）                |  Apache-2.0  | 原生上下文构成、用量与演变观测视图，不替代任务状态或工作账本                                                                                                              |
| `dsh-mnemon`         | `0.5.60` | 独立社区原包（`px-knowledge-v2` 一次性默认装配） |     MIT      | 长期记忆与知识策略底座；PX 默认启用 General 策略与四范围知识 Source，关闭自动闲时复盘/运行时记忆以防静默调用                                                              |
| `@xmanrui/dsh-im`    | `5.12.0` | 受管兼容派生 `5.12.0-px.1`                       |     MIT      | 飞书（及上游 14 渠道生态）原生机器人配置与传输层；PX 补齐接收模式修订控制与原生恢复卡片，见 [im-community.json](../../config/im-community.json)                           |
| `dsh-onebot-qq`      | `0.11.2` | 受管兼容派生 `0.11.2-px.1`                       | BSD-3-Clause | 普通 QQ 账号 OneBot 11 传输、会话桥接与 `silk-wasm` 语音解码；PX 注入受众边界、角色路由、原子持久化与安全工具过滤，见 [qq-community.json](../../config/qq-community.json) |

## 4. 电脑操作原生驱动与外部工具组件

| 组件                   | 锁定版本 | 来源 / 构建方式                                                                    | 职责与安全说明                                                                                                            |
| :--------------------- | :------: | :--------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------ |
| `@trycua/cua-driver`   | `0.28.0` | npm SDK + [computer-driver.json](../../config/computer-driver.json) 摘要校验二进制 | Windows 窗口观察、UI 树与后台操作核心驱动（暂固定 `0.28.0` 已验证二进制；上游 `0.73.x` N-API 重写需单独专项验证后再评估） |
| `px-windows-input.exe` | 随 Pack  | 构建时由 `packages/dsh-px-computer/native/*.cs` 编译                               | 独立 Windows 后台/前景输入与控件辅助执行器，写入包内清单校验                                                              |
| `px-input-bridge`      | 随 Pack  | 构建时由 Java 25 + Gradle 9.6.0 编译 `integrations/minecraft-input`                | 可选的独立游戏实例有界输入桥 JAR，不自动安装到用户游戏目录                                                                |
| `@playwright/mcp`      | `0.0.86` | `dsh-px-computer` 固定依赖                                                         | 独立隔离会话浏览器自动化与受控站点授权；配合本机 Edge 运行                                                                |

## 5. 待迁移社区插件（`deferredCommunity`）

列于 [plugins.json](../../config/plugins.json) 的 `deferredCommunity`，暂不随 Pack 预装，用户可通过原生插件管理器自行评估安装：

- **`dshmarket`**（上游 `1.86.1`，已声明兼容 `0.2.2-rc.1`）：插件市场入口，暂不作为 PX 受管默认依赖。
- **`dsh-mermaid-render`**（上游 `0.1.11`，peer 仍停留在 `0.1.5-rc.2`）：独立图表渲染器，待上游适配 `0.2.2` 后再评估。
- **`dsh-find-plugin`**（上游 `0.4.0`，peer 仍停留在 `0.1.7-alpha.1`）：插件发现助手，待上游更新宿主兼容范围后再评估。
