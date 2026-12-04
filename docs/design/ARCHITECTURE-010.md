# DSH-PX 0.10 架构契约与演进设计

本文档定义 DSH-PX `0.10`（协议代际 10）的模块边界、数据归属与演进契约。产品总体边界与优先级见 [PRODUCT.md](../PRODUCT.md)、[PLUGINS.md](../PLUGINS.md) 与 [ROADMAP.md](../ROADMAP.md)。

## 1. 核心定位与五层正交结构

DSH-PX 定位为基于 DeepSeek Harness（DSH）的**独立长期助理**，以**人格（Persona）**作为持续演进的基本单位，统一组织长期记忆、专有技能、行为习惯与表达风格，通过五层解耦架构交付能力：

1. **交互接入层（可选外围）**：原生 Desktop / Web 工作台，以及独立可选的多渠道插件 `dsh-px-channels`（统一收件、三档注意力、按聊天绑定人格、审批与幂等分段投递，通过薄适配器接入飞书、QQ 及后续平台，并承载受控人格信箱）。渠道能力不得侵入不可卸载的基础层 `dsh-px-core`。
2. **人格中枢层（`dsh-px-memory`）**：按 `persona`、`memory`、`knowledge`、`skills`、`history`、`segments`、`client` 划分清晰子域，保证热记忆溯源去重、四范围知识修订、人格专有技能目录与经验提炼回测闭环的清晰边界。
3. **任务与工作台层（`dsh-px-taskflow`、`dsh-px-workspace` 及配套面板）**：复用 DSH 原生 Session / Goal / Job / Team，提供工作账本、`task_state` / `task_wait`、执行证据、引用批注、产物与定时调度；工作区面板插件仅通过 `packages/shared/workspace/` 共享契约协作，禁止直接穿透引用其他插件内部源码。
4. **环境操作与隔离层（`dsh-px-computer`）**：在上层权限审批、观察快照代次校验与资源占用租约之下，通过抽象的 `DesktopEnvironmentProvider` 与 `BrowserEnvironmentProvider` 接入具体执行环境——当前实现为本机 Windows 驱动（后台优先 + 前景租约）与 Playwright 浏览器，同时为后续接入独立虚拟机客户机环境（不争抢宿主机键鼠焦点）预留标准契约。
5. **基础底座与宿主覆盖层（`dsh-px-core`、`packages/shared/`、`src/`）**：`dsh-px-workbench` 回归轻量定位（运行诊断、观测下界活动快照、模型窗口策略与工作区辅助）；`packages/shared/` 仅保留被两个及以上模块复用的底层基础设施与宿主强类型契约；所有面向锁定 DSH 宿主与社区包的补丁集中在 `src/` 中受契约测试守护。

## 2. 模块依赖与健康硬边界

由 `scripts/check-code-health.mjs` 与 `config/code-health-baseline.json` 持续执行棘轮门禁（只允许单向收敛，不允许指标恶化）：

- **禁止跨包穿透引用**：插件源码不得直接引用另一插件内部文件或 `src/`；跨包契约必须上收至 `packages/shared/` 并满足多消费者约束。
- **共享层纯净约束**：禁止在 `packages/shared/` 新增仅被单个消费者使用的业务文件；单包业务文件必须归属其唯一所有包。
- **文件体量与类型约束**：新文件默认上限 450 行、零 `any` 类型逃逸、禁止无大括号多语句及逗号链式压缩写法；存量文件按阶段拆分下降。
- **构建产物按需生成**：`packages/*/lib/` 纳入 `.gitignore`，由 `npm run build`、`npm run test` 及 Pack 构建自动生成，不再提交入 Git。

## 3. 0.9 → 0.10 无损升级与数据兼容原则

- **存储路径原样继承**：统一渠道包 `dsh-px-channels` 继续原地读取既有 `storages/dsh-px-channels`、`storages/dsh-px-qq`、`storages/dsh-px-persona-mail` 及原生 `configEditor` 中的 `dsh-px-channel-settings`、`dsh-onebot-qq` 配置，不丢失账号、凭据、收件去重记录与历史绑定。
- **会话与预设兼容**：既有会话绑定中的 `provider: 'qq' | 'feishu'` 标识不变；公共渠道预设同时兼容既有 `px-channel-public` 与 `px-qq-public` 引用。
- **组合包平滑迁移**：Desktop 装配器（`src/main/native-composition.ts`）在升级到代际 10 时，识别并平滑替换受管的旧 `dsh-px-qq` 依赖为 `dsh-px-channels`，同时尊重用户既有禁用/卸载选择及自管社区包。
