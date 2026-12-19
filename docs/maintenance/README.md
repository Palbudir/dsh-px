# DSH-PX 长期维护手册

本目录与源码同等重要，是维护 DSH-PX 架构边界、DSH 宿主基座、社区/自制插件清单、补丁台账与升级发布流程的唯一工程权威入口。

产品定位与验收硬标准见 [产品目标](../PRODUCT.md)，能力边界见 [当前能力与运行边界](../STATUS.md)，后续规划见 [路线图](../ROADMAP.md)。

## 维护手册导览

| 文档                                      | 核心内容                                                                      | 何时查阅                                            |
| :---------------------------------------- | :---------------------------------------------------------------------------- | :-------------------------------------------------- |
| [架构与边界](ARCHITECTURE.md)             | 五层正交架构、存储与配置归属、受众隔离与跨包依赖硬边界                        | 新增模块、调整插件归属、排查数据落盘或权限边界      |
| [DSH 基座与补丁台账](BASE-AND-PATCHES.md) | 锁定 DSH 宿主能力分工、Cordis 服务注入、Desktop 覆盖层与全部上游补丁台账      | 升级 DSH 基座、排查宿主行为差异、评估补丁退役       |
| [插件全图谱](PLUGINS-MAP.md)              | 8 个自制受管插件、2 个组合包、5 个官方/社区成员、官方 CUA 与 3 个待迁移社区包 | 定位功能所有者、核对服务注入、路由、工具与降级策略  |
| [开发期验证与诊断](DEV-VERIFICATION.md)   | 仓库内建四引擎浸泡/能力/角色生命周期验证与只读脱敏复现提取（不随产品发行）    | 排查内存/文件锁/SQLite 句柄、角色记忆与工具利用问题 |
| [升级与发版规程](UPGRADE-PLAYBOOK.md)     | DSH 基座升级、社区包重新派生、协议代际提升、质量门禁、实机验收与离线签名      | 准备任何新版本、升级上游或社区依赖、执行发布        |

## 五条不可违背的工程不变量

1. **角色（Role）是产品第一公民**：长期记忆、四范围知识、专有技能、习惯与表达风格围绕角色组织；不把外部渠道胶水反向堆入核心底座。
2. **复用 DSH 原生内核，不另造影子运行时**：对话执行、工具权限、Goal/Job/Team、凭据与插件生命周期均由 DSH 持有；PX 只维护受摘要校验的可审查覆盖层与原生插件。
3. **严格受众与权限隔离**：本机私密会话、外部群聊、明确授权成员与受控角色信箱边界分明；外部渠道接入绝不自动开启电脑或浏览器操作权限。
4. **诚实边界与可核验主义**：工具返回不等于任务完成，观测为零不等于宿主空闲，检索命中不等于语义正确，界面可见不等于功能通过。
5. **配置与数据保护**：所有插件业务写入采用原子替换；升级保留既有凭据、会话、自定义插件声明与显式禁用项；测试与验收一律使用隔离数据目录。

## 自动化质量棘轮与防线

所有护栏集中在 `npm run check:repo` 与 `node scripts/release-quality.mjs` 中强制执行：

| 检查命令                           | 守护内容                                                                                          | 配置文件 / 脚本                                                                         |
| :--------------------------------- | :------------------------------------------------------------------------------------------------ | :-------------------------------------------------------------------------------------- |
| `npm run check:plugins`            | 8 个自制插件目录、版本、入口、`cordis.patch.yml` 与宿主锁定交叉一致                               | [plugins.json](../../config/plugins.json) · [products.json](../../config/products.json) |
| `npm run check:health`             | 架构健康单向棘轮（0 超长文件、0 跨包违规边、0 单消费者 `shared/`、`any` 上限）                    | [code-health-baseline.json](../../config/code-health-baseline.json)                     |
| `npm run check:docs`               | `README.md`、`CONTRIBUTING.md`、`NOTICE.md`、`AGENTS.md` 与 `docs/**/*.md` 本地链接与隐私路径校验 | [check-docs.mjs](../../scripts/check-docs.mjs)                                          |
| `npm run check:secrets`            | 凭据、私钥与敏感片段拦截                                                                          | [check-secrets.mjs](../../scripts/check-secrets.mjs)                                    |
| `npm run typecheck`                | Host / Client / Scripts 三套 `tsconfig` 严格类型校验                                              | `tsconfig*.json`                                                                        |
| `npm run test`                     | 按需构建 `packages/*/lib/` 并执行三层测试（`contracts/`、`integration/`、`unit/`）                | [run-tests.mjs](../../scripts/run-tests.mjs)                                            |
| `npm run dev:verify` / `dev:soak`  | 运行四引擎开发期验证与 200 会话内存/句柄/SQLite/原子写浸泡（不进入发行产物）                      | [DEV-VERIFICATION.md](DEV-VERIFICATION.md)                                              |
| `node scripts/release-quality.mjs` | 全量门禁 + Java 25 输入桥 + 社区派生校验 + 候选 Pack 核对                                         | [release-quality.mjs](../../scripts/release-quality.mjs)                                |

## 三层测试分层规范

- **`test/contracts/`**：锁定宿主合约（`upstream-contracts.mjs`）、产品与宿主版本对齐、补丁摘要与锚点、Zod 运行时依赖校验、工具 Schema 兼容等硬契约测试。
- **`test/integration/`**：组合包装配与升级迁移（`native-composition`）、缓存与回退、多任务并发、电脑/浏览器驱动及 QQ 连接与策略集成测试。
- **`test/unit/`**：各插件纯逻辑单元、状态机、存储原子读写、注意力路由、批注投影与工作账本单元测试。

> 维护文档与代码同步演进：任何修改插件职责、新增/退役上游补丁、变更存储路径或升级宿主/社区版本时，必须在同一 PR 中同步更新本目录对应文档，并通过 `npm run check:docs`。
