# 开发期验证、浸泡与诊断架构（dev-harness）

本文档说明 DSH-PX 仓库内建的开发期工程验证与诊断框架 `dev-harness/`。该框架用于在开发阶段快速发现并定位底层内存/句柄/文件管理问题、工具与技能利用障碍、跨会话角色记忆退化以及实机问题复现。

> **严格的非发行边界**：`dev-harness/` 仅属于开发与质量基础设施，绝不打包进 `dsh-px-pack-*.tgz` 或 `DSH-PX-Desktop-*.exe`。该边界由 [dev-harness-boundary.test.ts](../../test/contracts/dev-harness-boundary.test.ts) 持续锁定。

## 为什么独立设立开发期验证框架

依赖真实日常使用再手工发现问题，会导致“发现异常 → 定位原因 → 最小复现 → 修复回归”周期过长。`dev-harness/` 将真实插件直接装配到进程内 Cordis 兼容宿主（`DevHostRig`）中，在数秒内以隔离数据目录完成高密度浸泡、权限边界矩阵、时间压缩角色生命周期和脱敏现场提取。

## 验证引擎矩阵

| 引擎                                               | 源码模块                               | 覆盖问题域                                                                                                                                                                                                                            | 核心验收硬标准                                                                                                                                                                                                                      |
| :------------------------------------------------- | :------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. 基础内存、句柄、子进程与文件浸泡** (`soak`)   | `dev-harness/soak-engine.ts`           | Windows 瞬时文件锁（`EBUSY`/`EPERM`/`EACCES`）、原子写入回滚、高频会话创建/卸载内存收敛、SQLite 完整性与句柄释放、`dsh-px-computer` 设置原子写与 MCP 子进程退出                                                                       | 瞬时锁自动重试成功；持续失败不破坏旧文件且残留 `.tmp` 为 `0`；GC 后单会话堆增量受控；所有 `.sqlite` 通过 `PRAGMA quick_check`；`dispose()` 后以 `rmSync(..., { force: false })` 彻底删除目录无句柄泄漏；子进程退出后存活 PID 为 `0` |
| **2. 工具、环境与技能利用诊断** (`capabilities`)   | `dev-harness/capability-engine.ts`     | 提示词组装与预算、公共受众预设缺失 fail-closed、工具 JSON Schema 与可自纠错误引导、角色私有技能隔离与 `pxRoleResources` / `pxAudiencePolicies` 拦截                                                                                   | 私有会话包含核心段落且不超预算；未就绪公共预设以 `409` 拒绝；核心工具非法参数不抛未处理 `TypeError`；角色私有技能与工具黑名单严格按角色与受众隔离                                                                                   |
| **3. 时间压缩角色生命周期仿真** (`role-lifecycle`) | `dev-harness/role-lifecycle-engine.ts` | 跨会话记忆落地（`project`/`role`）、规则纠正与遗忘替代、跨会话原文检索（`role_history`）与片段快照、有界交接（`throughSeq`）与隐私零泄露                                                                                              | 新会话正确召回旧约定；`forget` 后旧习惯立即退出后续注入；交接严格卡死在 `throughSeq`；跨角色与公共群聊金丝雀泄露率为 `0%`                                                                                                           |
| **4. 角色认知、多轮压缩与能力基准** (`role-eval`)  | `dev-harness/eval-benchmark-engine.ts` | 角色多状态自我认知（含 VM 未初始化/运行/接管与公共隔离）、16 轮 3 次压缩下 `replacesId` 记忆演化与账本留存、四范围知识与隔离沙箱真实工具 Skill 回测、CUA 护栏与定时任务角色继承及幂等主动汇报、经验草稿采纳为角色私有 `SKILL.md` 闭环 | 公共频道 0% 泄露；旧规则 0% 残留且账本跨 3 次压缩完整恢复；候选 `SKILL.md` 在隔离沙箱真实工具回测通过；新建定时任务准确继承创建角色并幂等送达授权私聊；经验采纳的角色私有技能仅所属角色私人会话可见                                 |
| **5. 实机会话只读脱敏提取** (`repro-extractor`)    | `dev-harness/repro-extractor.ts`       | 将真实使用中出现的异常 `DSH_HOME` / 会话转换为可安全分享与离线复现的诊断包                                                                                                                                                            | 全程只读打开存储与 SQLite（`readOnly: true`），绝不修改用户数据；自动调用 `scripts/check-secrets.mjs` 的 `maskSecrets` 并替换本机路径，生成 `repro-bundle.json` 与 `repro-report.md`                                                |
| **6. 可选真实模型在线评测** (`live-eval`)          | `dev-harness/live-eval-engine.ts`      | 真实模型下的自我认知、多会话冲突记忆原子替换与 Skill 引导沙箱工具执行（仅显式 `--live` 启用）                                                                                                                                         | 缺少 API Key 时诚实报错不假通过；启用时在 3 组结构化真实模型场景下验证工具调用、记忆替换与沙箱产物核对                                                                                                                              |

## 常用开发命令

所有运行产物均写入被 `.gitignore` 忽略的 `build-test/dev-harness/`，不会污染工作区或本机日常数据目录。

```powershell
# 运行全部 4 个验证引擎并生成 Markdown / JSON 报告（启用 --expose-gc 测量堆收敛）
npm run dev:verify

# 运行高密度 200 会话内存/句柄/SQLite/子进程浸泡压测
npm run dev:soak

# 可选：连接真实模型执行在线角色记忆与工具调用评测（需在环境变量配置 DEEPSEEK_API_KEY 或 DSH_LIVE_API_KEY）
npm run dev:eval:live

# 按需单独运行某几个引擎或输出 JSON
node --expose-gc scripts/run.mjs dev-verify --suite=soak,role-lifecycle --sessions=100

# 只读提取任意异常 DSH_HOME / 会话的脱敏诊断包（绝不修改源目录）
npm run dev:repro -- --dsh-home=<目标数据目录> --session=<会话ID>
```

## 关键工程保护约定

1. **隔离数据目录**：`DevHostRig` 在运行期将 `process.env.DSH_HOME` 指向 `build-test/dev-harness/` 下的临时目录，并在 `dispose()` 时恢复原值。
2. **Windows 句柄泄漏即刻暴露**：在 Windows 上，任何未关闭的 SQLite 连接、WAL/SHM 句柄或 `fs.watch` 目录监听器都会导致 `rmSync(dir, { recursive: true, force: false })` 立即抛出 `EBUSY`/`EPERM`。`soak` 引擎将此作为刚性门禁。
3. **原子落盘统一底座**：`dsh-px-memory` 与 `dsh-px-workspace` 的 JSON 状态写入统一复用 `packages/shared/atomic-fs.ts` 的 `writeAtomic`（含 Windows 瞬时错误退避重试与临时文件清理），避免各插件各自手写裸 `renameSync`。
4. **集成进常规测试套件**：[dev-harness.test.ts](../../test/integration/dev-harness.test.ts) 与 [dev-harness-boundary.test.ts](../../test/contracts/dev-harness-boundary.test.ts) 随 `npm run test` 和双平台 CI 自动执行。
