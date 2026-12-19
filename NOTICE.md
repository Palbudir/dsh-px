# 第三方声明与素材署名

## 应用图标

`build/icon.png` 由 `node scripts/run.mjs build-icon` 在构建时生成，源码位于
`scripts/build-icon.ts`。素材下载后按 SHA-256 校验再缩放，不纳入源码仓库。

| 项         | 内容                                                                                                                       |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| 素材来源   | [GarfieldZhung/DeepSeek-Whale-Girl](https://github.com/GarfieldZhung/DeepSeek-Whale-Girl) 的 `assets/whale/whale-maid.png` |
| 该仓库许可 | MIT                                                                                                                        |
| 素材摘要   | `20b8c0d6b580e23c88de1f01f68a1326c568edc7951f5f45ae98da3cae3c8ee6`                                                         |

上游的许可声明见 [LICENSE](https://github.com/GarfieldZhung/DeepSeek-Whale-Girl/blob/main/LICENSE)。
本项目不对素材主张原创权利；素材来源或授权问题可通过仓库 Issue 反馈。

## 为什么没有使用官方 favicon

DeepSeek Harness 自己的 `website/public/favicon.svg` 与 wordmark 是**官方品牌素材**，
其《[品牌素材使用规范](https://github.com/deepseek-ai/deepseek-harness/blob/master/BRAND_GUIDELINES.zh.md)》
明确写道：

- "请避免直接使用完整的 **"DeepSeek Harness"** 商标"；
- "避免在宣传或展示时，以容易引起误解的方式使用官方品牌素材，以免让用户产生
  **官方背书、合作或授权**等不实印象"。

所以本项目：

1. **不复用**官方 logo 路径数据；
2. 项目名使用规范建议的缩写 **"DSH"**（`dsh-px`）；
3. 在 README 顶部明确声明**非官方**、与深度求索公司无从属关系；
4. 采用社区二创的鲸鱼娘形象，而不是官方商标素材。

## 随附的第三方软件

DSH-PX Desktop 由锁定提交的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 官方 Desktop 源码构建（MIT，`Copyright (c) 2026 DeepSeek`），包含其随附的 Electron、Node.js 与 `@deepseek-ai/*` 依赖及各自许可。PX 以覆盖层修改应用身份、品牌、更新源与首次配置，不修改官方原始文件；安装界面的文字与位图由 PX 包装脚本替换，安装与卸载逻辑沿用官方实现。

DSH-PX Desktop 0.14 起基于 DSH 0.3.0-rc.4 构建，其官方运行包已全量采用最新依赖（含 Zod 4.6.7、React 19 与官方 `@deepseek-ai/dsh-cua` / `@deepseek-ai/dsh-im-bundle` / `@deepseek-ai/dsh-feishu`），不再需要向宿主嵌套覆盖 Zod；旧版 0.8–0.10 针对 Zod 4.4.3 的运行包兼容覆盖逻辑仅在遇到旧版嵌套依赖时按需触发，实际状态记录在运行包的 `px-dependency-overrides.json` 和文件摘要清单中。官方源码与已发布的社区原包不做改写。

DSH-PX Pack 随附 [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) 0.35.1（MIT，`Copyright (c) 2026 dsh-external`）。该版适配 DSH 0.3.0 `connection.admit()` 认证与传输地址，PX 仅对固定摘要的客户端文件保留相对图片/本地文件链接及 HTML 沙箱预览兼容补丁，来源与范围见 [插件合约](docs/PLUGINS.md)。

“电脑操作”功能包自 0.14 起复用官方 DSH 0.3 原生桌面驱动（`@deepseek-ai/dsh-cua` + `@deepseek-ai/dsh-cua-windows`），不再依赖或分发第三方 `@trycua/cua-driver`。其三模式浏览器扩展声明以下精确版本的运行时依赖，由 DSH 插件管理器从 npm 安装：

- [@playwright/mcp](https://github.com/microsoft/playwright-mcp) 0.0.86（Apache-2.0）及其依赖的 Playwright。浏览器使用本机已安装的 Microsoft Edge。

“接管我的 Edge”模式使用微软发布的 Playwright Extension，由用户自行从扩展商店安装，PX 不分发该扩展。

Pack 以独立成员声明官方渠道包 [@deepseek-ai/dsh-im-bundle](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.4（MIT）与 [@deepseek-ai/dsh-feishu](https://github.com/deepseek-ai/deepseek-harness) 0.3.0-rc.4（MIT），以及社区插件 [dsh-context](https://github.com/bowenliang123/dsh-context) 0.97.0（Apache-2.0）与 [dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon) 0.5.72（MIT）。上述原包核对固定 SRI 后保持原样；旧社区 `@xmanrui/dsh-im` 已在 0.14 退役并自动迁移至官方 IM 包。上游名称、作者、许可证、配置页和原有 SDK 保留，依赖仍由 DSH 原生插件管理器安装。

QQ 双模式中的个人 QQ 账号通道另外分发 [dsh-onebot-qq](https://github.com/mario841859784/dsh-onebot) 0.12.1 的 PX 兼容派生版本 0.12.1-px.1（BSD-3-Clause），其语音解码运行依赖 `silk-wasm` 3.7.1（MIT）。原始归档 SRI、源码提交与逐文件修改记录见 [QQ 来源清单](config/qq-community.json)及包内 `dshPx` 元数据；上游 LICENSE 保留。兼容层另附 PX 的 MIT 许可。QQ 文本格式化内联 Marked 16.4.2（MIT），完整许可保存在该派生包的 `LICENSE.marked`。官方 QQ Bot 通道由 `@deepseek-ai/dsh-im-bundle` 内置的 `@deepseek-ai/dsh-im-connector-qq` 提供；个人 QQ 所需的 QQ 客户端与 NapCat 由用户另行安装，不随 Pack 分发。

PX 知识通过公开 Source 合约复用 `dsh-mnemon-source-documents` 0.6.13；经验候选、草稿、回测记录与采纳复用 `dsh-mnemon-source-skills` 0.6.3（均为同项目，MIT）。这些包、Mnemon 合约及 YAML 2.9.1（ISC）作为角色功能包的固定运行依赖安装。经验结果校验内联使用 Zod 4.6.7（MIT），完整许可随功能包保存在 `licenses/zod.txt`。

0.6 受管组合一次性采用 PX 四范围知识与 General 策略，原项目档案改为手动来源；保留用户自行安装的 Mnemon 配置及后续设置。经验整理由用户主动发起，不默认启用外部 Provider、自动历史提炼或闲时复盘，不分发 Mnemon CLI。IM 渠道需要用户另行配置自己的机器人。

分发二进制前请逐一核对各上游许可要求。

## Markdown 引用解析

工作区组件内联使用 Marked 16.4.2（MIT）解析格式化消息的可引用正文。其许可和版权声明随组件保存在 `licenses/marked.txt`。
