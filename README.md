# OwlAgent

[中文版](#使用前必读) · [English](#english) · [更新记录](CHANGELOG.md) · [Changelog](CHANGELOG.en.md) · [下载与更新](https://github.com/232627899-source/owlagent/releases) · [License](./LICENSE)

OwlAgent 是一款自托管 AI 助手，支持 Windows、macOS 和 Linux。你可以在工作区里对话、处理文件、整理知识库、切换模型、编写代码和运行定时任务。

## 使用前必读

本版采用 [OwlAgent 非商业使用许可 1.0](./LICENSE)。仅限非商业学习、研究和个人使用。商用及其他用途请先发邮件到 [gggtakqqq@foxmail.com](mailto:gggtakqqq@foxmail.com) 取得书面授权。第三方组件及已发布旧版本按各自许可执行。

本仓库提供可查阅和修改的源代码，采用限制用途的许可。平台条款明确允许的查看、派生仓库等操作按平台条款执行。公开访问本身不授予商用、对外部署或自由再分发的权利。

## 开始使用

[选择安装包、升级和一键配置开发环境](docs/install.md) · [Download and installation guide](docs/install.md#english)

1. 在[发布页](https://github.com/232627899-source/owlagent/releases)选择对应系统和 CPU 架构。先看该版说明，核对下载文件的 SHA-256。升级前备份数据，并保留可回退的版本。
2. 初次使用时优先在本机启动。设置自己的密码，在工作区菜单切换界面语言，然后选择本地模型或在线服务商。安装包、升级范围和系统要求见对应版本说明。
3. 打开模型配置，填写服务商提供的接口地址和密钥。测试连接后，按密钥真正返回的型号选择用途。使用零词元时可查阅[配置文档](https://zzq.si/docs)与[模型列表说明](https://zzq.si/docs/api-reference/models)。应用中的零词元注册入口是推荐链接。查看 [164 个型号的配置与适配表](docs/zero-token-models.md)。
4. 先用非敏感的测试文件，避免把私密目录直接开放给工具。模型回答、自动化操作和生成的文件都需要自行复核。

## 从源码运行

建议使用 Node.js 24 LTS、npm 和 Python 3.14，并确保系统能从命令行运行它们。先在仓库根目录安装锁定的依赖。首次安装需要网络。

```sh
npm ci
node scripts/run-engine-tests.mjs --venv-only
npm run build
npm start
```

默认本机访问地址为 http://127.0.0.1:8787 。开发时可分别运行 `npm run dev:backend` 和 `npm run dev:frontend`。测试入口包括 `npm run test:frontend`、`npm run test:backend` 和 `npm run test:engine`。部分测试需要浏览器、特定操作系统或额外运行组件。

环境要求：Node.js 22.19.0 及以上，Python 3.10 及以上（官方验证版本 3.14）。可复核的测试版本组合见 [版本矩阵](docs/verify.example.yml)。

#### 验证（改完代码怎么自证）

- **门禁清单** 在安装开发依赖并构建后，执行 `npm run test:inventory`、`node scripts/source-gates.mjs` 和 `npm run verify`。检查涉及品牌词、MarkdownIt 渲染、realtime-registry.ts、zh-TW 和 prefers-reduced-motion 等兼容性约束。
- **CI 在线日期** 公开版初次发布时未启用自动 CI。仓库保留手动复核用的版本矩阵。
- 提交验证结果时可用“后端 N/N · 引擎 M/M · 前端 K/K”逐项记录，另列跳过和未运行的项目。

## 更新记录

[逐日更新与安装包版本对照](CHANGELOG.md)从 2026 年 6 月 10 日开始，收录了 QA22 之前的 61 条发布记录，其中 7 条为预发布。可按月份浏览，或搜索完整版本标签。

### 2026-12-31 · QA22

首个公开源码快照，对应发布标签 [`pkg-2026.12.31`](https://github.com/232627899-source/owlagent/releases/tag/pkg-2026.12.31)。下载前可对照发布页的提交号、SHA-256 文件和应用设置中的构建信息。

- **中英文界面** 在设置中选择语言，保留对话、文件名和模型标识。
- **零词元模型目录** 核对公开型号，并按密钥实际可用的模型配置用途。
- **跨平台启动与升级** 改善 Linux ARM64 负载下的响应，避免旧配置混用发布源。
- **诊断报告** 默认只提供运行摘要，附加日志需要另行选择。

## 数据、权限与更新

- **安全先行** 公开模式的文件访问受权限和路径限制。普通用户只能读取本人工作区及获准目录。前后端均拒绝直接访问数据根里的敏感库。

- 工作区数据写入运行 OwlAgent 的设备。选择在线模型、搜索、外部通道、联网插件或语音服务时，输入和相关附件可能发送给你所选的服务。先检查服务商条款和数据范围。
- 浏览器、命令执行、文件工具和自动化可能访问本机资源。按需授权，先在独立工作区试用。远程访问前设置独立的登录凭据与 HTTPS，并限制可访问的来源。
- 备份可能含有账号、聊天和密钥。请保护备份文件和口令。使用 `node scripts/support-bundle.mjs --help` 查看诊断报告选项。分享任何报告前请自行复核，切勿在公开问题中粘贴令牌、私钥、个人路径或业务数据。
- 公开版采用独立的学习示例和通用文档模板，不包含个人资料、定制业务数据库、专有视频模板与私有三维素材。部分创作功能需要另外安装依赖并提供有权使用的素材。
- 中英文切换改变应用界面。聊天正文、用户添加的名称、原始资料和外部服务返回的内容保留原语言。示例内容可以在自己的工作区修改。

## English

[Browse the changelog by month or version](CHANGELOG.en.md). It begins on June 10, 2026 and covers 54 releases and 7 prereleases before QA22.

OwlAgent is a self-hosted AI assistant for Windows, macOS and Linux. It supports conversations, files, knowledge bases, multiple model providers, coding tools and scheduled tasks. Use the language selector to switch between Chinese and English. The setting is remembered on this device. Your messages, custom names, files and third-party responses stay in their original language.

**Permission is limited to noncommercial study, noncommercial research and noncommercial personal use.** All other uses, including commercial use, business deployment, hosting for others and redistribution, require prior written authorization. Contact [gggtakqqq@foxmail.com](mailto:gggtakqqq@foxmail.com) with your use case. See the full [license](./LICENSE), including the exceptions for platform rights, third-party components and earlier grants.

Download a build for your system and CPU from [Releases](https://github.com/232627899-source/owlagent/releases). Check its SHA-256 and back up data before upgrading. To build locally, use Node.js 24 LTS, npm and Python 3.14 and run the commands above from the repository root. Open http://127.0.0.1:8787, set your password and configure a local model or a provider. The ZeroToken sign-up option in the app is a referral link. See the [ZeroToken configuration guide and model matrix](docs/zero-token-models.md#setup).

Data lives on the host running OwlAgent. External models, tools and channels may receive your inputs and attachments. Limit permissions, protect backups and review diagnostics before sharing. The public distribution contains neutral examples. Proprietary templates, private media and personal workspaces are excluded.

Third-party assets retain their [own notices and licenses](./THIRD_PARTY_ASSETS.md). Consult each release for supported packages, platform-specific checks and known limitations.
