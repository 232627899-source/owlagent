# OwlAgent · 安装与更新 / Install and update

> 这里介绍 GitHub 公开版。使用完整离线套件时，请按套件中的 01 至 04 目录及本地校验清单安装。两个渠道的脚本和文件名不同，需分别配套使用。
>
> This guide covers the GitHub release. For a full offline kit, use its own folders 01 through 04 and its local checksums. Keep the scripts and packages from each channel together.

[下载 QA24](https://github.com/232627899-source/owlagent/releases/tag/pkg-2027.01.02) · [English](#english) · [零词元配置](zero-token-models.md) · [许可 / License](../LICENSE)

本版本仅允许非商业学习、研究和个人使用。其他用途需事先取得书面授权。第三方软件按各自许可使用。

## 先选需要的文件

只运行程序时，按系统和处理器选择主包。核心运行环境已包含在内，无需先配置开发环境。首次登录时按提示修改密码。登录页和工作区都有地球图标，点开可选择简体中文、繁體中文或 English。
发布页中的 `SHA256SUMS` 列出了各附件的 SHA-256。`.build.json` 是程序检查版本时使用的构建记录，无需解压或双击。
一键配置开发环境请用 `OwlAgent-public-source.zip`，保留原名，不要解压。GitHub 自动生成的 Source code 压缩包不含脚本所需的校验清单。

| 平台和用途 | 发布附件 |
| --- | --- |
| Windows x64 本机 / Desktop | `OwlAgent-public-windows-x64.zip` |
| Windows x64 云服务器 / Server | `OwlAgent-public-windows-cloud-server-x64.zip` |
| Windows 本机升级 / Desktop upgrade | `OwlAgent-public-upgrade.zip` |
| Windows 云服务器升级 / Server upgrade | `OwlAgent-public-cloud-server-upgrade.zip` |
| Windows 可选组件 / Optional components | `OwlAgent-public-windows-dependencies.zip` |
| Mac，Apple 芯片 / Apple silicon | `OwlAgent-public-macos-arm64.tar.gz` |
| Mac，Intel 芯片 | `OwlAgent-public-macos-x64.tar.gz` |
| Mac，本机与服务器安装、升级及依赖入口 / Tools | `OwlAgent-public-macos-tools.zip` |
| Linux，AMD64 / x86-64 | `OwlAgent-public-linux-x64.tar.gz` |
| Linux，ARM64 / AArch64 | `OwlAgent-public-linux-arm64.tar.gz` |
| Linux，本机与服务器安装、升级、开发及依赖入口 / Tools | `OwlAgent-public-linux-tools.zip` |

在 Windows 用 PowerShell 的 `Get-FileHash .\文件名 -Algorithm SHA256` 核对下载。在 Mac 用 `shasum -a 256 文件名`，在 Linux 用 `sha256sum 文件名`。请先停止旧版，备份用户数据、配置、模型、证书和凭据。不要把这些材料上传到公开仓库。

## Windows

- **本机** 将完整 ZIP 解压到可写目录，打开 `OwlAgent` 文件夹，双击「启动 OwlAgent.cmd」。默认网址为 http://127.0.0.1:8787 。已启动时再次打开会复用当前实例。
- **服务器** 解压云服务器 ZIP，进入 `OwlAgent-cloud-server`，先读「云服务器部署说明.txt」。对外访问前请配置域名、证书和访问限制，使用「启动 OwlAgent-HTTPS反向代理.cmd」。明文 HTTP 只适用于可信的隔离网络。
- **升级** 将与原安装类型一致的升级包完整解压到独立目录，与原安装目录不能相互包含。双击「一键升级.cmd」，选择原程序目录。若提示程序占用或备份损坏，请先按提示处理，保留数据和旧程序。请勿用安装版升级包更新源码工作区。
- **可选组件** 先停止 OwlAgent，完整解压 `OwlAgent-public-windows-dependencies.zip`。将含 `app` 和 `runtime` 的程序目录拖到「一键安装依赖.cmd」上，或双击后选择目录。核对下载来源后按需安装。本地语音和离线对话需自备兼容的离线包。三维动画需要另备有权使用的运行时和素材。

## macOS

需要 macOS 14 或更高版本。按芯片选择主包，保留原始 tar.gz，解压 `OwlAgent-public-macos-tools.zip`。把主包放在脚本旁边或「下载」目录，双击「一键安装或升级本机版.command」或「一键安装或升级云服务器版.command」。也可直接解压主包，进入 `OwlAgent` 文件夹运行 `OwlAgent.command` 或 `OwlAgent-server.command`。本便携版未经过 Apple 公证。请核对下载来源和校验值，保留系统安全设置。

同一份主包同时支持这两种模式。本机数据位于 `~/.owlagent`，服务器数据位于 `~/.owlagent-server`。服务器仅监听本机 18787 端口，首次在本机修改密码后才能配置受信任的 HTTPS 反向代理。服务器窗口按 Ctrl+C 停止。本机模式在程序目录运行 `./OwlAgent.command stop`。

**升级** 先停止旧版，将同架构的新主包安装到独立目录。不要同时运行共用同一数据目录的两个版本。退回旧版前恢复匹配的备份。需要可选组件时，双击工具包里的「一键安装依赖.command」或程序目录内的 `Install-components.command`。

**验证** 本版经交叉组装、二进制架构和脚本流程检查，尚未在 macOS 系统中实测。在授权的 Mac 或 macOS 虚拟机中进入主包解压后的 `OwlAgent` 目录，先释放 18787 端口，再以普通用户运行 `./Verify-on-macOS.command`。源码也保留在 Mac 上编译原生应用和验收 DMG 的工具。

## Linux

适用于 glibc 2.28 或更高版本。解压 `OwlAgent-public-linux-tools.zip`，将匹配架构的 tar.gz 保持原名放在 01、02 脚本旁边。在该目录用普通账号运行 `bash "01 本机版与升级.sh" --check` 或 `bash "02 云服务器版与升级.sh" --check`。检查通过后，按用途选择入口。

- **本机** 用普通账号运行 `bash "01 本机版与升级.sh"`。安装到默认目录后，用 `~/OwlAgent/owlagent.sh start` 启动。
- **云服务器** 使用 systemd 的主机在核对脚本后运行 `sudo bash "02 云服务器版与升级.sh"`。新装后服务尚未启动。按 `/opt/owlagent/app/deploy/linux/云服务器部署说明.txt` 配置证书或反向代理，再运行 `sudo owlagentctl start`。
- **升级与回退** 使用原安装类型对应的菜单。升级时保留与系统架构匹配的主包，回退前请备份数据。
- **可选组件** 进入 `04 一键安装依赖`。本机默认目录用 `bash 一键安装依赖.sh "$HOME/OwlAgent" --list`，自选目录请替换路径。默认云服务器用 `bash 一键安装依赖.sh --server --list`，无需再填路径。去掉 `--list` 后按提示选择组件。

### 复核 Linux ARM64 负载

在配置好的源码目录运行以下三项原始计时测试。它们按实际经过的时间检查每个样本，包含进程等待 CPU 的时间。在仿真虚拟机中，同时观察宿主机和来宾系统。若宿主机把编译等密集作业和虚拟机安排到同一组核心，请先为虚拟机保留独立的 CPU 时间，再按相同命令复测。请分别记录两次结果。

```sh
node scripts/run-engine-tests.mjs tests.test_command_guard_shell_rules.TestLongInput.test_a_long_command_is_judged_within_a_second tests.test_command_guard_home.TestWindows.test_long_input_is_judged_quickly tests.test_command_guard_home.TestPowerShellInsideSh.test_shells_that_start_each_other_end_quickly
```

## 配置开发环境

先准备 Node.js、npm、Python 和虚拟环境支持。建议 Node.js 24 LTS 和标准版 CPython 3.14。把 `OwlAgent-public-source.zip` 放在解压出的配置脚本旁边。配置脚本会创建独立目录，保留已有目录。

- **Windows** 使用 Windows x64 版 Node.js 和 Python 3.14，并安装 npm 和 Python 启动器。解压 `OwlAgent-public-windows-development.zip`，将源码 ZIP 和 `OwlAgent-public-windows-development-deps.zip` 保持原名放在解压出的「一键配置开发环境.cmd」旁边，保留同目录的 `prepare-workspace.py`，双击 CMD。
- **Mac** 解压 `OwlAgent-public-macos-development.zip` 后运行“一键配置开发环境.command”。需要联网获取锁定依赖。可先用 `--check-source` 核对源码。
- **Linux** 进入工具包的 `03 一键配置开发环境` 目录，运行 `bash 一键配置开发环境.sh`。离线配置需标准版 CPython 3.14，把 `OwlAgent-public-linux-development-deps.zip` 放在脚本旁边，加 `--offline` 运行。可用 `--check --offline` 先检查离线包。

## English

Use the table above to select a build. Verify its SHA-256 against `SHA256SUMS`. Stop the old application and back up data, credentials, certificates and settings before updating. Core dependencies are included. If prompted, change your initial password. Use the globe icon on the sign-in screen or in the workspace to select **English**. Chat history, custom names and uploaded files keep their original text.

- **Windows x64** Extract the entire desktop ZIP to a writable folder. Open `OwlAgent` and run `启动 OwlAgent.cmd`. For a server, open `OwlAgent-cloud-server` from the separate cloud ZIP. Read `云服务器部署说明.txt` and configure HTTPS before remote access.
- **Windows updates** Extract the matching desktop or server upgrade ZIP to a separate folder outside the installation. Run `一键升级.cmd` and select the original program folder.
- **Windows optional components** Stop OwlAgent and extract all of `OwlAgent-public-windows-dependencies.zip`. Drag the installed folder containing `app` and `runtime` onto `一键安装依赖.cmd`. Local speech and offline chat require a compatible offline package. The 3D animation runtime and assets must be obtained separately.
- **macOS 14 and later** Choose arm64 for Apple silicon or x64 for Intel. Extract the main archive to a folder you own. Inside `OwlAgent`, run `OwlAgent.command` for desktop or `OwlAgent-server.command` for server. Use `Install-components.command` for optional components. Alternatively, extract `OwlAgent-public-macos-tools.zip`, keep the matching tar.gz beside the scripts and open `一键安装或升级本机版.command` for desktop or `一键安装或升级云服务器版.command` for server. For updates, stop the current version, back up your data and install the new version in a separate folder. This portable build has not been notarized or run on macOS. Use `Verify-on-macOS.command` in the main program folder on an authorized Mac or macOS VM.
- **Linux with glibc 2.28 or later** Extract `OwlAgent-public-linux-tools.zip`. Keep the matching tar.gz under its original name beside the menu scripts. As a regular user run `bash "01 本机版与升级.sh" --check` for desktop or `bash "02 云服务器版与升级.sh" --check` for a server. Each menu supports installation, upgrade and rollback.
- **Linux desktop** Run `bash "01 本机版与升级.sh"` as a regular user. For the default installation, run `~/OwlAgent/owlagent.sh start` to launch the app.
- **Linux systemd server** Review the script, then run `sudo bash "02 云服务器版与升级.sh"`. A new installation leaves the service stopped. Follow `/opt/owlagent/app/deploy/linux/云服务器部署说明.txt` to configure certificates or a reverse proxy before running `sudo owlagentctl start`.
- **Linux optional components** From folder 04, run `bash 一键安装依赖.sh "$HOME/OwlAgent" --list` for the default desktop installation or `bash 一键安装依赖.sh --server --list` for the default server. Omit `--list` to choose components.
- **Linux ARM64 timing** The three tests in the command above use elapsed time, including waits for CPU time. In emulation, record both host and guest load. If a build and a VM share busy host cores, give the VM dedicated CPU time and compare both runs with the same tests.
- **Development** Prepare Node.js 24 LTS, npm and Python with venv support. Put `OwlAgent-public-source.zip` beside the extracted setup script without unpacking or renaming it. GitHub's automatic source archives lack the required manifest.
  - **Windows** Use x64 Node.js, x64 Python 3.14 and the Python launcher. Extract `OwlAgent-public-windows-development.zip`. Put `OwlAgent-public-windows-development-deps.zip` beside `prepare-workspace.py` and run `一键配置开发环境.cmd`.
  - **Mac** Extract `OwlAgent-public-macos-development.zip` and run `一键配置开发环境.command`. Dependency installation needs internet access.
  - **Linux** Run `bash 一键配置开发环境.sh` from folder 03 of the tools ZIP. For offline setup, use standard CPython 3.14 and place `OwlAgent-public-linux-development-deps.zip` beside the script. Add `--offline` when running it.
- **Models** See the [ZeroToken setup guide and model matrix](zero-token-models.md#setup). Test your own account locally. Keep keys and private diagnostics out of public reports.

Use is limited to noncommercial study, research and personal use. Other uses require prior written permission. See the [license](../LICENSE) for contact details and terms.
