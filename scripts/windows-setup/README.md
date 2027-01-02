# OwlAgent QA24 Windows 依赖安装

适用于 Windows x64 的本机版和云服务器版。只需解压完整主程序和此目录，不必另装 Node.js、Python 或开发工具。

1. 退出正在使用的 OwlAgent。双击 **一键安装依赖.cmd**。源码目录里的同一入口名为 `Install-Dependencies.cmd`。
2. 安装器会在本目录和相邻的 01、02 目录寻找主程序。找到多个版本时请选择编号。也可把含 `app` 和 `runtime` 的解压目录拖到入口图标上。只有 ZIP 时请先解压。
3. 等待核心自检完成。按 Enter 可直接退出，不联网、不写入主程序。要添加功能，输入编号，例如 `1,2`。确认来源后再安装，完成后重新启动 OwlAgent。

| 编号 | 组件 | 安装方式 |
| --- | --- | --- |
| 1 | 浏览器自动化 | 从 [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) 获取与项目适配的浏览器。已有兼容 Chrome 或 Edge 时通常可跳过 |
| 2 | 音视频处理 | 从 [FFmpeg 项目列出的 Windows 构建](https://ffmpeg.org/download.html) 获取 FFmpeg 和 FFprobe |
| 3 | 文档转换和 PDF 工具 | 从 [LibreOffice](https://www.libreoffice.org/download/) 和 [Poppler Windows 构建](https://github.com/oschwartz10612/poppler-windows/releases) 获取转换、文字提取和渲染工具 |
| 4 | 离线对话 | 仅导入你已有且获准使用的兼容离线模块 |
| 5 | 本地语音合成与识别 | 仅导入你已有且获准使用的兼容离线模块 |

**可选组件按需获取。** 安装器不附带第三方程序、模型或历史样片。各组件适用其自身许可。三维动画与宣传片还需另外取得适用的运行时与素材，本入口不安装这些内容。

## 选择来源

- **联网下载**需要输入 Y 确认。安装器只下载选中的组件，不索要账号或令牌。所有来源、版本、大小、SHA-256 摘要和目标目录见 `setup/sources.json`。LibreOffice 通过系统 Windows Installer 的 `/a` 选项解包到程序目录。
- **本地原包目录**适合下载较慢或网络受限的环境。按清单的 `urls` 和 `name` 下载并保存原文件。第 3 项需要 MSI 和 ZIP 两个文件。选择本地目录后不会转为联网下载。
- **已有兼容离线包**可选择之前保存的整个依赖 ZIP，或其解压后的 `modules` 目录。只读取所选模块，并核对固定的模块摘要。无需运行原安装器。旧模块中的缓存不会安装。

核心检查覆盖随包 Node.js、Python、原生推理和图像组件，以及文档编辑依赖的关键文件。核验通过的组件会跳过。已有文件不完整、版本不同或安装目录含链接时，安装器会停止写入该组件。请保留原文件备份，选择短且可写的本机路径，必要时重新解压对应完整版本。安装过程中断后可重新运行。已完成的组件会保留。

## 无界面自检和部署

在入口所在目录打开 PowerShell。将示例目录替换为实际位置。

```powershell
.\setup\Install.ps1 -Target 'D:\Apps\OwlAgent' -CheckOnly -Json
.\setup\Install.ps1 -Target 'D:\Apps\OwlAgent' -Modules 'browser,media' -From 'D:\Downloads\Originals' -NonInteractive
.\setup\Install.ps1 -Target 'D:\Apps\OwlAgent-cloud-server' -Modules 'office' -AllowDownload -NonInteractive
.\setup\Install.ps1 -Target 'D:\Apps\OwlAgent' -Modules 'voice,chat' -LegacyPath 'D:\Downloads\modules' -NonInteractive
```

`-Json` 输出脱敏状态。`-Language en` 切换英文。退出码 0 表示操作成功或用户主动退出。仅检查时，可选项缺失会列在 `components`，不影响核心自检。非零退出码表示所选操作未完成。

## Windows setup in English

Extract the desktop or cloud server package and the entire setup folder, then close OwlAgent. Double-click the CMD file or drag the extracted program folder onto it. Select a target when prompted. Press Enter after the core check for a read-only, offline check. For optional features, enter component numbers and select a source. Downloads require explicit confirmation. Restart OwlAgent after installation.

Use 1 for browser automation, 2 for media tools and 3 for Office conversion and PDF tools. Use 4 for offline chat and 5 for speech if you have a compatible, authorized offline package. The legacy option reads only verified modules from your own ZIP or `modules` folder. Animation and promotional video resources are separate. The installer does not redistribute these assets or include third-party runtimes.

If access to an upstream host is restricted, use the exact file names and URLs in `setup/sources.json` and select the local archive folder. A local selection never falls back to the network. Keep existing components backed up. The installer will stop instead of replacing an unrecognized installation. The commands above also support unattended use.

