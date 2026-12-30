# OwlAgent QA22 · 安装与更新 / Install and update

[下载 QA22](https://github.com/232627899-source/owlagent/releases/tag/pkg-2026.12.31) · [English](#english) · [许可 / License](../LICENSE)

本版本仅允许非商业学习、研究和个人使用。其他用途需事先取得书面授权。第三方软件按各自许可使用。

## 先选需要的文件

只运行程序时，选择你的系统和处理器。首次使用不需要安装开发环境。
发布页中的 `SHA256SUMS` 列出了各附件的 SHA-256。`.build.json` 是程序检查版本时使用的构建记录，无需解压或双击。
GitHub 自动生成的 Source code 压缩包不会带有离线配置脚本所需的校验清单。使用一键开发脚本时请选择 `OwlAgent-public-source.zip`。

| 平台和用途 | 发布附件 |
| --- | --- |
| Windows x64 本机 | `OwlAgent-public-windows-x64.zip` |
| Windows x64 云服务器 | `OwlAgent-public-windows-cloud-server-x64.zip` |
| Windows 本机升级 | `OwlAgent-public-upgrade.zip` |
| Windows 云服务器升级 | `OwlAgent-public-cloud-server-upgrade.zip` |
| Mac，Apple 芯片 | `OwlAgent-public-macos-arm64.tar.gz` |
| Mac，Intel 芯片 | `OwlAgent-public-macos-x64.tar.gz` |
| Mac，本机与服务器安装、升级及依赖入口 | `OwlAgent-public-macos-tools.zip` |
| Linux，AMD64 / x86-64 | `OwlAgent-public-linux-x64.tar.gz` |
| Linux，ARM64 / AArch64 | `OwlAgent-public-linux-arm64.tar.gz` |
| Linux，本机与服务器安装、升级、开发及依赖入口 | `OwlAgent-public-linux-tools.zip` |

在 Windows 用 PowerShell 的 `Get-FileHash .\文件名 -Algorithm SHA256` 核对下载。在 Mac 用 `shasum -a 256 文件名`，在 Linux 用 `sha256sum 文件名`。请先停止旧版，备份用户数据、配置、模型、证书和凭据。不要把这些材料上传到公开仓库。

## Windows

- **本机** 解压完整 ZIP，进入 OwlAgent 文件夹，双击“启动 OwlAgent.cmd”。默认本地网址为 http://127.0.0.1:8787 。已启动时再次打开会复用当前实例。
- **服务器** 解压云服务器包，先读“云服务器部署说明.txt”。对外访问请先配置域名、证书和访问限制，使用“启动 OwlAgent-HTTPS反向代理.cmd”。明文 HTTP 只适用于可信的隔离网络。
- **升级** 解压与现有安装类型一致的升级包，双击“一键升级.cmd”并选择原安装目录。若显示程序占用或备份损坏，请先处理提示，保留数据和旧程序。不要把安装版升级包用于源码目录。
- **可选组件** 解压 `OwlAgent-public-windows-dependencies.zip`，将已解压的程序目录拖到“一键安装依赖.cmd”上，或双击后选择目录。检查核心组件后按需选择安装项。联网下载需确认。自备模型和外部资源应来自有权使用的来源。

## macOS

需要 macOS 14 或更高版本。选对芯片，保留完整 tar.gz，解压 tools.zip。把主包放在脚本旁边或“下载”目录，双击本机或云服务器的安装入口。也可以解压主包后直接运行里面的 `OwlAgent.command` 或 `OwlAgent-server.command`。首次使用请核对下载来源和校验值。本便携版未经过 Apple 公证。请保留系统安全设置。

同一份主包同时支持这两种模式。本机数据位于 `~/.owlagent`，服务器数据位于 `~/.owlagent-server`。服务器仅监听本机 18787 端口，首次在本机修改密码后才能配置受信任的 HTTPS 反向代理。服务器窗口按 Ctrl+C 停止。本机模式在程序目录运行 `./OwlAgent.command stop`。

**升级** 先停止旧版，使用新版本对应的同架构主包与入口，安装到独立目录。同一数据目录不要同时运行两个版本。退回旧版前恢复匹配的备份。双击 `Install-components.command` 可选择本机或服务器依赖。

**验证** 本版经交叉组装、二进制架构和脚本流程检查，尚未在 macOS 系统中实测。在授权的 Mac 或 macOS 虚拟机中进入解压目录，先释放 18787 端口，再以普通用户运行 `./Verify-on-macOS.command`。源码也保留在 Mac 上编译原生应用和验收 DMG 的工具。

## Linux

适用于 glibc 2.28 或更高版本。解压 tools.zip，把对应处理器的 tar.gz 原封不动放到 01、02 两个脚本旁边。先运行 `bash "01 本机版与升级.sh" --check` 或 `bash "02 云服务器版与升级.sh" --check`，确认通过后去掉 `--check` 进入菜单。

同一份主包可在相应菜单中安装、升级，或按提示切回上一版。02 服务器模式适用于使用 systemd 的主机。安装可选组件时运行 `bash "一键安装依赖.sh" /所选程序目录 --list` 查看选项。使用仿真虚拟机时尽量给来宾预留处理器时间，避免同时在相同的宿主机核心上执行密集编译和测试。

### 复核 Linux ARM64 负载

在配置好的源码目录运行以下三项原始计时测试。它们按实际经过的时间检查每个样本，包含进程等待 CPU 的时间。在仿真虚拟机中，同时观察宿主机和来宾系统。若宿主机把编译等密集作业和虚拟机安排到同一组核心，请先为虚拟机保留独立的 CPU 时间，再按相同命令复测。请分别记录两次结果。

```sh
node scripts/run-engine-tests.mjs tests.test_command_guard_shell_rules.TestLongInput.test_a_long_command_is_judged_within_a_second tests.test_command_guard_home.TestWindows.test_long_input_is_judged_quickly tests.test_command_guard_home.TestPowerShellInsideSh.test_shells_that_start_each_other_end_quickly
```

## 配置开发环境

先准备 Node.js、npm、Python 和虚拟环境支持。建议 Node.js 24 LTS 和标准版 CPython 3.14。把带清单的源码 ZIP 放在对应脚本旁边。配置脚本会创建独立目录，保留已有目录。

- **Windows** 解压 `OwlAgent-public-windows-development.zip`，在同一目录放置 `OwlAgent-public-windows-development-deps.zip` 和源码 ZIP。使用 Windows x64 Python 3.14 及 Python 启动器，双击“一键配置开发环境.cmd”。
- **Mac** 解压 `OwlAgent-public-macos-development.zip` 后运行“一键配置开发环境.command”。需要联网获取锁定依赖。可先用 `--check-source` 核对源码。
- **Linux** 使用 tools.zip 的 03 目录，运行 `bash 一键配置开发环境.sh`。离线配置可下载 `OwlAgent-public-linux-development-deps.zip`，使用 CPython 3.14 并加 `--offline`。用 `--check` 可先做预检。

## English

Use the table above to select a build. Verify the SHA-256 against `SHA256SUMS` before running it. Stop the old application and back up data, credentials, certificates and settings before updating. Core dependencies are included in the runtime package. Choose English on the sign-in screen or from the workspace language selector. Chat history, custom names and uploaded files keep their original text.

- **Windows x64** Extract the desktop archive and run `启动 OwlAgent.cmd`. For a server, use the separate cloud package and configure HTTPS before remote access. The two upgrade ZIPs are specific to desktop and server. Extract the matching upgrade and run `一键升级.cmd`. To add optional dependencies, extract `OwlAgent-public-windows-dependencies.zip` and drag the extracted program folder onto `一键安装依赖.cmd`.
- **macOS 14 and later** Choose arm64 for Apple silicon or x64 for Intel. Extract the matching build to a folder you own. Use `OwlAgent.command` for desktop or `OwlAgent-server.command` for server. Use `Install-components.command` for optional dependencies. The separate tools ZIP includes side-by-side installers that verify the matching tar.gz. For updates, stop the current version, keep a backup and install the new version in a separate folder. This portable build is not notarized. Its native macOS run is pending. Use `Verify-on-macOS.command` on an authorized Mac or macOS VM.
- **Linux with glibc 2.28 or later** Extract the Linux tools ZIP. Put the original matching tar.gz next to the menu scripts. Use Bash to run menu 01 for desktop or 02 for a systemd server. Add `--check` for preflight. Both menus support initial installation, upgrade and rollback. Optional components are under 04.
- **Linux ARM64 timing** The three tests in the command above use elapsed time, including waits for CPU time. In emulation, record both host and guest load. If a build and a VM share busy host cores, give the VM dedicated CPU time and compare both runs with the same tests.
- **Development** Use `OwlAgent-public-source.zip` with the platform-specific development launcher. The ZIP includes its own file list. GitHub's automatically generated source archives have a different layout. Windows also needs the development-deps ZIP. On Linux, pass `--offline` with the matching development-deps ZIP and CPython 3.14. The Mac launcher installs project dependencies online. Use `--help` for command options.
- **Models** See the [ZeroToken setup guide and model matrix](zero-token-models.md#setup). Test your own account locally. Keep keys and private diagnostics out of public reports.

Use is limited to noncommercial study, research and personal use. Other uses require prior written permission. See the [license](../LICENSE) for contact details and terms.
