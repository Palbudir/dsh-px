# 基座、社区包升级与发版标准操作规程（SOP）

本规程将 DSH 基座升级、社区包派生升级、协议代际提升、全量验收与离线签名发版固化为可重复的工程步骤。正式发布策略与不变量同时受 [RELEASING.md](../RELEASING.md) 与 [PACKAGING.md](../PACKAGING.md) 约束。

## 1. 升级 DSH 基座运行时（例如 `0.2.1-rc.3` → `0.2.2-rc.5`）

1. **拉取锁定提交并在隔离目录执行官方构建**：
   - 将目标 tag 浅克隆到忽略目录 `build-test/upstream-<ver>`，核对精确 40 位提交 SHA。
   - 使用上游锁定 pnpm 版本执行 `pnpm install --frozen-lockfile` 与 `pnpm run build:official`。
2. **核对并更新全部 5 处宿主锁**：
   - [native-desktop.json](../../config/native-desktop.json)：更新 `commit`、`version` 以及刚编译出的 `compiledMainSha256`、`compiledHostSha256`、`builderFactorySha256`、`preloadSha256`。
   - [release.yml](../../.github/workflows/release.yml)：同步更新 `UPSTREAM_COMMIT`（CI 会严格比对两者一致）。
   - [native-pack.json](../../config/native-pack.json)：同步 `hostVersion`、`upstreamCommit`、`@deepseek-ai/cordis`、全部 `@deepseek-ai/dsh-*` 与 `react` peer 版本。
   - [upstream-contracts.mjs](../../scripts/upstream-contracts.mjs)：更新 `hosts` 与全部 25 个上游 npm 包的 SHA-512 SRI，运行 `projectTarball` 确认所有 `.d.ts` 与代码切片完整存在。
   - 根 [package.json](../../package.json) 与各 `packages/*/package.json`：更新 `@deepseek-ai/*` 版本并重新生成 `package-lock.json`（确认 `npm audit` 为 0 漏洞）。
3. **逐一审计上游补丁与图标复现**：
   - 核对 `src/patches/native-*.ts` 与 `scripts/prepare-native-desktop.mjs` 的每个 SHA-256 与锚点；优先退役已被上游原生修复的补丁。
   - 检查 `scripts/native-runtime-dependencies.mjs`（确认运行包 `zod` 满足安全基线）与 `src/shared/native-desktop-runtime.ts`（`DESKTOP_PNPM_ENTRY`）。
   - 使用上游安装好的 `sharp` 运行 `$env:DSH_PX_SHARP_DIR = '<upstream>/apps/desktop/node_modules/sharp'; npm run icon`，确保 `git diff -- build` 为空或提交更新后的托盘图标。

## 2. 升级社区原包与受管派生包

| 类别                                      | 更新位置                                                                                                                                                                                            | 必做核验                                                                                                                     |
| :---------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------- |
| 原样社区包（`dsh-context`、`dsh-mnemon`） | [community-plugins.json](../../config/community-plugins.json) · 根与 `dsh-px-memory` `package.json`                                                                                                 | 校验 npm SHA-512 SRI、`peerDependencies` 与新宿主兼容、验证 `px-knowledge-v2` 默认配置与子包（`documents`/`skills`）版本对齐 |
| 侧栏内置包（`dsh-better-sidebar`）        | [sidebar-auth-compatibility.ts](../../src/patches/sidebar-auth-compatibility.ts) · [native-pack.json](../../config/native-pack.json)                                                                | 逐项检查 6 类旧补丁哪些已被上游吸收、更新 `sourceSha256`/`patchedSha256` 并用 `node --check` 验语法                          |
| IM 兼容派生（`@xmanrui/dsh-im`）          | [im-community.json](../../config/im-community.json) · [im-compatibility.ts](../../src/patches/im-compatibility.ts)                                                                                  | 核对 8 个文件 SHA-256、更新压缩版 `lib/index.js` 标识符映射并运行 `verify-im-community`                                      |
| QQ 兼容派生（`dsh-onebot-qq`）            | [qq-community.json](../../config/qq-community.json) · [qq-compatibility.ts](../../src/patches/qq-compatibility.ts) · [qq-compatibility-registry.ts](../../src/patches/qq-compatibility-registry.ts) | 核对全部受补丁文件与新增依赖（如 `silk-wasm`）、确认文件上传限制与模型守卫有效并运行 `verify-qq-community`                   |

> 同步更新 [BASE-AND-PATCHES.md](BASE-AND-PATCHES.md)、[PLUGINS-MAP.md](PLUGINS-MAP.md)、[PLUGINS.md](../PLUGINS.md) 与 [NOTICE.md](../../NOTICE.md)。

## 3. 协议代际提升与无损迁移检查

当上游宿主跨小版本、Cordis 跨代、组合包成员变化或覆盖层合约变更，要求用户**先升级 Desktop 再使用同代际 Pack** 时：

1. 在 [products.json](../../config/products.json) 递增 `protocolGeneration` 与目标版本号，同步所有 `packages/*/package.json` 与 `package-lock.json`。
2. 在 [native-composition.ts](../../src/main/native-composition.ts) 与 [native-composition-patch.ts](../../src/main/native-composition-patch.ts) 确认旧代际配置（如 `0.9` 停用 `dsh-px-qq` 与旧 `dsh-px-channel-settings`）能幂等迁移且不丢用户设置。
3. 编写 `docs/releases/<version>.md` 并在 [RELEASING.md](../RELEASING.md) 的 `--upgrade-from` 示例中补齐新代际编号。

## 4. 发版前门禁与实机验收清单

```powershell
npm run format
npm run typecheck
npm run test
npm run check:repo
npm run check:roadmap
# 需设置指向 OpenJDK 25 的 JAVA_HOME
node scripts/release-quality.mjs
```

1. **隔离实机验证**：使用独立 `DSH_HOME` 与 `DSH_PX_USER_DATA_DIR`，分别验证 `dsh web`（浏览器端）与 Electron Desktop 窗口（含旧版升级保留与重启恢复），确认控制台与插件日志 0 报错。
2. **独立审查**：候选提交稳定后，由独立 DeepSeek Flash reviewer 对 PR 增量做一次审查，记录精确 SHA 与范围，清零全部确认的 P0/P1/P2 问题。
3. **CI 与可信发布**：PR 通过 `verify.yml`（Windows + Ubuntu）后合入受保护主分支 → 手动触发 `release.yml`（精确 SHA 构建 `pack-v<ver>` 与 `desktop-v<ver>`，Desktop job 自动执行 `installer-acceptance.ps1`）→ 下载制品并用 `scripts/verify-release.mjs` 复核 → 创建 Draft Pre-Release 核对远端摘要后公开（`--prerelease --latest=false`，保持 GitHub `Latest` 仍为 `v0.1.0-beta.re.0.11`）。
4. **离线 Ed25519 更新清单签名**：在干净主分支检出上使用仓库外私钥运行 `node scripts/run.mjs sign-release-manifest sign` 生成 `desktop-preview.json`（含 `--upgrade-from 2..当前代际`）与 `pack-preview.json`，通过独立 worktree 推送至 `origin/updates` 分支，最后做一次真实通道升级与 `scripts/inspect-desktop.ps1` 复核。
