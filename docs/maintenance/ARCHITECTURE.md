# DSH-PX 五层正交架构与数据边界

本文档定义 DSH-PX 当前基线的模块分层、依赖规则、磁盘数据归属与受众隔离边界。历史重构设计依据见 [0.10 架构契约](../design/ARCHITECTURE-010.md)。

## 1. 五层正交架构全景

```mermaid
flowchart TD
    subgraph L1["第 1 层：交互接入与多渠道协作层（可选外围）"]
        UI["DSH 原生 Desktop / Web 入口"]
        CH["dsh-px-channels（官方飞书适配 · 双模式 QQ · 统一核心 · 角色信箱 · 虚拟空间）"]
        COMM_IM["官方 IM + 社区派生：@deepseek-ai/dsh-im-bundle · @deepseek-ai/dsh-feishu · dsh-onebot-qq"]
    end

    subgraph L2["第 2 层：角色与长期记忆中枢层"]
        MEM["dsh-px-memory（role / memory / knowledge / skills / history / segments / host / client）"]
        COMM_MN["社区原包：dsh-mnemon 0.5.72"]
    end

    subgraph L3["第 3 层：任务账本与工作台协作层"]
        TF["dsh-px-taskflow（Goal/Team 总览 · 工作账本 · task_state / task_wait）"]
        WS["dsh-px-workspace（会话头工作工具 · 会话索引 · 共享存储）"]
        PANELS["可选协作面板：dsh-px-annotations（定时/产物已回归官方 dsh-schedule / ui-deliverables）"]
        COMM_WS["社区配套：dsh-context 0.97.0 · dsh-better-sidebar 0.35.1（含补丁）"]
    end

    subgraph L4["第 4 层：具身环境操作与隔离层"]
        COMP["dsh-px-computer（官方 CUA 默认开启 + PX 安全护栏 · 浏览器占用 · EnvironmentProvider）"]
        ENV["执行驱动：官方 @deepseek-ai/dsh-cua · 三模式 Edge（ctx.browserUse）· RoleVm（WSL2 隔离 vm-guest）· Minecraft 桥"]
    end

    subgraph L5["第 5 层：基础底座、共享契约与宿主覆盖层"]
        CORE["dsh-px-core 基础组：dsh-px-workbench · dsh-px-updater · dsh-px-workspace"]
        SHARED["packages/shared/（构建时内联 · 仅多消费者契约与 host-contracts）"]
        SRC["src/（src/main Desktop 装配与升级 · src/patches 补丁隔离 · src/shared 发行契约）"]
    end

    HOST["锁定上游运行时：DeepSeek Harness 0.3.0-rc.4（Cordis 4.2.1 + React 19 + Electron + Web）"]

    CH --- COMM_IM
    CH --> MEM
    MEM --- COMM_MN
    TF --- COMM_WS
    PANELS --> WS
    COMP --> ENV
    L1 --> SHARED
    L2 --> SHARED
    L3 --> SHARED
    L4 --> SHARED
    CORE --> SHARED
    L5 --> HOST
```

## 2. 模块依赖硬规则（由 `check:health` 持续守护）

1. **禁止跨包直接穿透引用**：任何 `packages/<A>/src/**` 不得直接 `import` 另一插件 `packages/<B>/src/**` 或根 `src/**`；跨插件契约必须上收至 `packages/shared/`（通过 Cordis 服务或共享契约协作）。
2. **`packages/shared/` 纯净约束**：禁止在 `packages/shared/` 中放置仅被单个包使用的业务模块；共享层仅承载跨两包及以上的工具、UI 原语、策略与 [host-contracts.ts](../../packages/shared/host-contracts.ts)。
3. **基础包不可被外围渠道污染**：`dsh-px-core`（`workbench`、`updater`、`workspace`）装入 Desktop `installation` 层，保持轻量稳定；多渠道协作（飞书、QQ、角色通信）完全独立于可选 profile 包 `dsh-px-channels`。
4. **单文件体量与类型约束**：源码文件保持 `<= 450` 行、禁止压缩写法（无大括号多语句与逗号链）、持续收敛 `any` 数量；构建产物 `packages/*/lib/` 不入库，按需生成。

## 3. 磁盘存储与配置归属

| 数据类别                    | 实际位置                                                                                  | 所有者                                       | 升级 / 卸载策略                                 |
| :-------------------------- | :---------------------------------------------------------------------------------------- | :------------------------------------------- | :---------------------------------------------- |
| 会话正文、凭据、模型配置    | `DSH_HOME`（默认 `%USERPROFILE%\.dsh-px`）                                                | DSH 原生                                     | 卸载与更新永久保留，PX 不改写正文               |
| 插件激活与原生设置补丁      | `DSH_HOME/cordis.patch.yml`                                                               | DSH + `src/main/native-composition-patch.ts` | 升级仅做幂等迁移，保留用户禁用项与自定义配置    |
| 受管组合包状态与回滚备份    | `DSH_HOME/.dsh-px/composition-state.json`                                                 | `src/main/native-composition.ts`             | 原子写入；安装失败自动回退上一组合              |
| 角色、热记忆、导航与经历    | `DSH_HOME/storages/dsh-px-memory/`                                                        | `dsh-px-memory`                              | 按角色独立维护，不随工作区切换丢失              |
| PX 四范围知识库             | `DSH_HOME/storages/dsh-px-knowledge-scopes/`                                              | `dsh-px-memory`（复用 Documents 引擎）       | 与原 Mnemon 存储隔离共存                        |
| 渠道绑定、去重与角色信箱    | `DSH_HOME/storages/dsh-px-channels/`、`storages/dsh-px-qq/`、`storages/dsh-px-role-mail/` | `dsh-px-channels`                            | 0.9 → 0.14 原地继承，不丢历史映射               |
| 批注与工作区索引            | `DSH_HOME/storages/dsh-px-workspace/`                                                     | `dsh-px-workspace`                           | 损坏时保留原件；旧 `schedules` 字段仅保留读兼容 |
| Electron 窗口状态与更新缓存 | `%APPDATA%\dsh-px-desktop`                                                                | 官方 Desktop 外壳                            | 与 `DSH_HOME` 分离，卸载只清理外壳缓存          |

## 4. 受众隔离与安全边界

- **四类交互受众**：`本机私密会话`（完整用户权限）、`外部公开群聊`（使用受限公共预设 `px-channel-public`，禁止越权读写本机私有资料）、`明确授权成员`（可触发原群任务与私聊审批/提问回传）、`受控角色信箱`（仅允许显式授权的角色关系间有界交流，隔离双方私有会话与记忆）。
- **官方 CUA 护栏与渠道隔离**：官方 DSH 0.3 原生桌面驱动默认开启（后台优先），`dsh-px-computer` 通过 `ctx.tools.guard` / `tools/pre-execute` / `tools/post-execute` 拦截直接 `cua` 及 `cua_run_code` 内嵌调用；终端、密码管理器、安全软件、系统快捷键与 DSH 自身始终硬禁止，外部公共渠道自动阻断 `cua`、`cua_run_code`、`px_browser` 与 `role_vm`。
- **环境抽象与角色专属虚拟空间**：[environment-provider.ts](../../packages/dsh-px-computer/src/environment-provider.ts) 将执行环境抽象为 `DesktopEnvironmentProvider`，现已同时注册 `HostWindowsEnvironmentProvider`（`host-windows`，由官方 CUA 驱动）与基于 WSL2 隔离的 `RoleVmEnvironmentProvider`（`vm-guest`，支持 SHA-256 校验一键 Alpine 3.21.3 初始化、Windows 交互式接管终端与有界后台作业 `exec_bg`/`bg_list`/`bg_read`/`bg_stop`，强制关闭宿主机盘符自动挂载与 `.exe` 互操作，不争抢宿主机键鼠焦点），并通过 [role-vm-contract.ts](../../packages/shared/role-vm-contract.ts) 接入 `dsh-px-channels` 的 `vm-space` 渠道收件箱与 `dsh-px-memory` 环境自我认知。
