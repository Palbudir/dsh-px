# 插件目录与扩展合约

[config/plugins.json](../config/plugins.json) 记录自制插件与待迁移的社区插件。自制插件共同跟随 [Pack 版本](../config/products.json)，与 Desktop 版本分别校验。原生宿主版本、依赖与 peer 只由 [native-pack.json](../config/native-pack.json) 声明。版本与入口边界见 [Pack 与 Desktop](EDITIONS.md)。

## 能力所有者

Desktop 将 updater、workbench、workspace 装配为 installation 层的 `dsh-px-core` 基础包；文件与终端（`dsh-px-files`）、当前任务（`dsh-px-taskflow`）、引用与批注（`dsh-px-annotations`）、记忆与知识（`dsh-px-memory`）、电脑操作（`dsh-px-computer`）、渠道与协作（`dsh-px-channels`）作为六个 profile 功能包安装；社区与官方 IM 清单中的成员另外独立安装。基础包和文件包是组合包，不代表另写执行服务。原 `dsh-px-schedules` 与 `dsh-px-artifacts` 已于 0.14 退役，由官方原生 `dsh-schedule` / `ui-schedule` 与 `ui-deliverables` / `workspace-changes` 承担。成员继续使用下表的职责、组件 ID 和业务存储。

“插件”主页管理六个 PX 可选能力与独立官方/社区成员；基础组件通过真实部署进入内置运行清单。版本与诊断使用常规设置页。独立 `dsh web` 安装聚合 Pack 时仍显示一个可展开成员的整合包；它与 Desktop 使用同一份插件实现。

| 插件               | 功能                                                                                                                            | 必需或可降级的依赖                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| dsh-px-updater     | Pack 版本、签名 Pack 更新清单检查与提示                                                                                         | HTTP 服务；检查需要网络；仅打开 Desktop 更新窗口，不在插件内安装或停止宿主                  |
| dsh-px-workbench   | 运行诊断、工作区入口、上下文档位护栏、活动快照                                                                                  | 活动判断依赖 Agent、任务与终端合约；其它操作依赖对应原生服务                                |
| dsh-px-taskflow    | 原生 Goal/Team 总览、账本关联与执行证据；组合 dsh-context 观测                                                                  | 原生目标、团队、投影与会话存储；团队可选，Agent 工具不依赖侧栏                              |
| dsh-px-workspace   | 会话头工作工具入口、会话内容索引与共享存储                                                                                      | 原生会话、输入与 HTTP 服务；保留旧数据格式读兼容                                            |
| dsh-px-annotations | 会话选句、内容引用、批注与草稿插入                                                                                              | workspace 与原生会话视图、结构化输入引用、侧栏服务                                          |
| dsh-px-memory      | 新会话角色选择、会话头角色徽章、固定角色与接续、定时任务角色归属与主动汇报、原生历史检索及四范围知识与 Skills                   | 原生 systemPrompt、工具、会话、`schedule` 与侧栏；默认不启用自动记忆模型请求                |
| dsh-px-computer    | 叠加官方 DSH CUA 的硬安全护栏 + 三模式本机 Edge（`ctx.browserUse`）+ WSL2 `role_vm`（一键 Alpine/双向交换区/接管终端/后台作业） | 官方 `@deepseek-ai/dsh-cua`、`ctx.browserUse`、Playwright MCP、本机 Edge、可选 Minecraft 桥 |
| dsh-px-channels    | 统一左侧“渠道与协作”入口（官方飞书/官方 QQ 多模态 + OneBot QQ + 角色通信 + 虚拟空间）及内部渠道预设隔离                         | 官方 `@deepseek-ai/dsh-im-bundle` / `@deepseek-ai/dsh-feishu`、`dsh-onebot-qq`、原生权限    |
| dsh-better-sidebar | 文件、编辑器、终端、文件变动与任务视图                                                                                          | 原生终端及对应工具依赖；随 Pack 提供适配 0.3 `connection.admit()` 的固定版本（0.35.1）      |

“已安装”“已加入组合包”和“实际服务已激活”是不同状态。在“运行与帮助”检查实际依赖。禁用 betterSidebar 会影响由它提供的文件变动等面板；PX 的批注、执行记录和官方定时/产物视图使用原生侧栏注册，官方会话侧栏仍可使用。

## 待迁移的社区插件

旧外壳随附的 dshmarket、dsh-mermaid-render 与 dsh-find-plugin 首发不进入 Pack，列于 `deferredCommunity`。它们需要逐个核对原生 0.3 宿主接口、来源与许可后再加入；在此之前可以通过官方插件管理器自行安装，PX 不对其兼容性作出声明。

## 代码结构

- `packages/<name>/src/index.ts`：宿主入口与 API。
- `packages/<name>/src/client.tsx`：客户端注册入口；复杂页面放入 `src/client/`。
- `packages/shared/`：构建时内联的主题、请求、状态和合约工具，不是额外运行时插件。
- `packages/<name>/lib/`：由构建脚本按需生成的交付产物，`.gitignore` 已忽略，不提交入 Git 仓库。
- `scripts/plugins/`：统一插件构建工具；`scripts/build-native-pack.ts` 组装原生 Pack。

## 集成约束

1. React 由 DSH 宿主提供；客户端不引入 Node 模块或另一份 React。
2. 宿主产物只保留 Node 内置导入；共享实现构建时内联。
3. 服务通过 Cordis 注入获取，并随生命周期释放。可选依赖缺失时显示降级说明，不能让整组能力静默消失。
4. 宿主不存在的能力诚实降级。插件不直接提供重启、停机或安装操作，也不报告宿主进程状态；只读宿主能力标记允许展示桌面更新入口。桌面主进程仅接受自身更新窗口的安装请求，并沿用原生任务退出流程。
5. UI 优先使用公开插槽与服务。宿主 DOM 兼容代码集中于适配层，变更核心版本时必须单独回归。
6. 输入事件显式携带目标会话上下文。请求取消、任务所有者和结果来源不可省略。
7. 插件 HTTP API 通过原生 Connection 验证宿主登录会话，并保留 Host、Origin、Fetch Metadata 和写操作标记检查。
8. 会话正文仍由 DSH 管理。插件仅保存自身业务状态，恢复不自动重复执行有副作用的工作。
9. 日志仅保存必要诊断；不提交凭据、用户对话、整份设置或本机运行数据。

修改第三方依赖时核对来源、许可、公开合约及原生模块兼容性。不要手改安装目录中的副本作为正式修复。组合包成员变化后需重启服务；用户自定义声明与明确禁用项在升级时保留。

## 官方与社区能力组合

自 0.5 起的发行清单 schema 2 在 PX 基础包、六个功能包之外，单独声明官方 IM 与社区成员。当前固定来源、版本、许可与完整性见 [community-plugins.json](../config/community-plugins.json)：`@deepseek-ai/dsh-im-bundle` 0.3.0-rc.4、`@deepseek-ai/dsh-feishu` 0.3.0-rc.4、`dsh-context` 0.97.0、`dsh-mnemon` 0.5.72，以及 `dsh-onebot-qq` 0.12.1 的受管兼容版本 `0.12.1-px.1`（另见 [插件全图谱](maintenance/PLUGINS-MAP.md) 与 [基座与补丁台账](maintenance/BASE-AND-PATCHES.md)）。构建器保存上游原始归档，Desktop 在原生 profile 中分别安装，保留包身份与配置页，不把它们嵌进 PX 功能包；0.14 升级自动退役旧版 PX 托管的 `dsh-px-schedules`、`dsh-px-artifacts` 及 `@xmanrui/dsh-im`（迁移至官方 `@deepseek-ai/dsh-im-bundle`）。派生修改单独披露，不称为未修改的社区原包。

0.6 起受管组合通过 `px-knowledge-v2` 默认装配标记，一次性启用 General 策略和 PX 四范围知识 Source；原项目档案保留为手动来源，避免重复自动注入。启用原生生命周期以组装可调用 View，关闭闲时复盘；不默认启用运行时记忆、外部 Provider 或自动历史提炼。完成装配后保留用户后续设置。PX 知识当前复用公开的 Documents 引擎 0.6.13，各范围分开存于 DSH_HOME 的 `storages/dsh-px-knowledge-scopes`；原 Mnemon 存储目录保留。

经验流程复用 Skills Source 0.6.3 的候选、修订、回测记录与文件采纳，以角色和项目分开实例化，并挂载当前角色私有技能根目录（`customRoot`）以支持人工采纳为角色私有、项目共享或全局共享 Skill。生成器通过原生 Job 和仅能提交结构化结果的子智能体运行；它没有交互式 Agent 预设，不继承预设中的终端和委派工具。后台记录仍由 DSH 保存，但不加入普通角色历史检索。模拟回测检查方案覆盖，真实工具执行与采纳决策另行核对。

IM 全面迁移至官方 `@deepseek-ai/dsh-im-bundle`（含 `@deepseek-ai/dsh-im`、`@deepseek-ai/dsh-im-connector`、`@deepseek-ai/dsh-im-connector-feishu`、`@deepseek-ai/dsh-im-connector-qq`）及 `@deepseek-ai/dsh-feishu`。机器人配置与扫码/凭据绑定由官方原生入口管理；PX 在其上通过 `dsh-px-channels` 提供角色固定绑定、公共群聊受众隔离、授权成员私聊/群任务边界与角色通信。不同使用者若共用一个会话，就共用该会话的上下文；这不是独立账户的租户隔离系统。

社区成员保留原名称、版本与许可，详见 [第三方声明](../NOTICE.md)。用户已有独立 dsh-context 或 Mnemon 时，保留其版本、声明、禁用选择和配置；不转成 PX 受管安装。用户已删除的成员不因启动或更新而复活。安装失败一并恢复 profile 清单、锁文件与配置。

独立 Web 通过原生插件管理器安装聚合 PX Pack，并分别安装需要的官方/社区包；下载归档的 `package/distribution/` 中附有经过校验的原始 tarball，也可按上述固定版本从 npm 安装。已有社区安装不重复添加或覆盖。Mnemon 的 Web 配置由用户通过其原生配置页设置：建议 General 策略、PX 知识自动参与召回/写入/投影、原项目档案仅手动参与，开启生命周期和路由说明，关闭闲时复盘、运行时记忆与记忆空间。浏览器连接 PX Desktop 的同一服务时，直接共用 Desktop 已安装的组合。

taskflow 的 `task_state` 读取原生权威状态；冷读取只使用原生投影恢复与只读存储，不唤醒 Agent。账本保存时的 Goal/Team 引用由宿主校验，并与当前状态分开。`task_wait` 只观察当前会话的原生 Job、Team 变化和插话，最长等待 60 秒；它不读取作业输出、不唤醒成员、不启动或取消工作。0.14 代际升级到 DSH 0.3.0-rc.4（兼容代际 14），全面对接官方原生 CUA、官方 IM/飞书与 React 19 客户端，并复验全部原生覆盖层与社区兼容派生；先更新 Desktop，再使用同代际 Pack 独立更新。

Desktop 构建覆盖层还修复原生 Skill 菜单的永久目录缓存：查询候选和打开技能引用时重新使用原生 `skills.list`，合并同一会话正在进行的请求，只在名称变化时通知词表；不会后台轮询或改写调用权限。禁用仍由宿主检查。该修复位于 [native-skill-catalog.ts](../src/patches/native-skill-catalog.ts)，校验锁定版本的完整行为函数并更新运行时文件摘要；CSS 构建路径差异不影响行为校验。连接该宿主的 Web 页面使用相同客户端模块；仅在未修改的官方宿主安装 Pack 不会替换它的原生 UI 文件。

## 官方 IM 与飞书集成

0.14 退役旧版第三方 `@xmanrui/dsh-im` 派生补丁与独立接收模式覆盖层，全面使用官方 `@deepseek-ai/dsh-im-bundle`（`ctx.im` / `ctx.imConnector`）与 `@deepseek-ai/dsh-feishu`。飞书应用长连接、事件确认、卡片交互与官方 QQ Bot 扫码接入均由官方通道提供；PX 专注于角色固定绑定、公共群聊受众策略（阻断 `cua` / `cua_run_code` / `px_browser` / `role_vm` 与宿主工具）、飞书工具护栏及角色邮箱/通知汇总。跨渠道接收的设计边界见 [持续活动规划](design/PERSISTENT-ACTIVITIES.md)。

## QQ 双模式与兼容成员

0.14 起 QQ 渠道支持双模式并存：

- **官方 QQ Bot 模式**：通过 `@deepseek-ai/dsh-im-bundle` 随附的 `@deepseek-ai/dsh-im-connector-qq` 官方扫码绑定，零额外本机桥接进程，适合标准 QQ Bot 对话与任务。
- **个人 QQ 账号模式（OneBot）**：使用独立包身份 `dsh-onebot-qq`，从上游 `0.12.1` 派生为 `0.12.1-px.1`。构建首先核对固定 npm SRI 和文件摘要，再应用可审查的兼容修改；发行验收重新生成派生结果并逐文件对照。上游名称、许可与来源保留，不能把派生版本称为未修改的社区原包。原始来源在 [qq-community.json](../config/qq-community.json)，修改在 [qq-compatibility.ts](../src/patches/qq-compatibility.ts)。

个人 QQ 原生传输、会话工厂和发送仍由社区成员实现；PX 负责可信发送者标记、公共预设、原聊天任务路由、会话模型校验、投递去重及单一设置页。公共权限使用原生工具 guard，配置和凭据分别归原生 configEditor / credentials；原生审批和提问通过同一等待请求交回答案。投递回执不是另一套任务状态。账号配置只保存在社区成员的 `pxQq` 字段，既有第三方字段不覆盖；自行安装的上游版本保留，只有配套兼容成员可以启用 PX 个人 QQ 接入。详见 [QQ 使用说明](QQ.md)。

## 侧栏兼容补丁

随附的 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 0.35.1 使用其 MIT 许可。该版已原生适配 DSH 0.3 `connection.admit()` 认证与 `__DSH_TRANSPORT__` 地址；PX 仅保留 3 项最小兼容补丁：客户端 Markdown 相对图片/本地文件链接重写、HTML 沙箱相对资源装配与安全预览保护。来源 SRI、原始与结果 SHA-256 定义于 [sidebar-auth-compatibility.ts](../src/patches/sidebar-auth-compatibility.ts)，补丁只作用于构建目录中的私有拷贝。

该版本没有自己的终端注册表，不需要旧补丁的终端计数服务。workbench 读取已观察会话中的两类终端资源：各 Agent 的工具终端（`terminals` 服务，官方预设把它装在每个预设版本共享的隔离插件组里，按 Agent 通过 `agentPresets.serviceFor` 查找）和用户在侧栏打开的交互 shell（宿主的 `terminalController`）。官方接口没有完整终端所有者枚举；后台任务读取也只覆盖当前 Agent 和无主任务。因此活动接口返回 `scope: observed-sessions`、`known: false`，`observedKnown` 仅表示该范围内读取成功。数量是观测下界，零不表示宿主空闲；该接口不参与停机决策。缺少服务或接口不兼容时，连观测结果也报告为未知。

功能插件的宿主注册由原生依赖注入管理；workspace 只创建一个共享存储所有者。

客户端手动创建的样式必须声明归属并由自己的 Cordis effect 清理。公共样式按使用者计数，不能被后来加载的原生模块认领或提前删除。可选面板通过原生侧栏注册贡献工具栏入口。

批注附件通过原生 `inputTriggers` 的引用序列化与输入事件实现；不直接改写编辑器 DOM，不接管发送按钮。引用快照保持不可变，使撤销和发送中途的新修改不会改变已经捕获的批注。界面按原生 clipboard / detect 两种坐标投影换算编辑范围，保留同一草稿中的文件引用。
