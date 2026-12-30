#Requires -Version 5.1
<#
离线配置 OwlAgent。请先关闭主程序，把配置包完整解压。
-Target 指向含 app 的安装目录。-Modules 填 all 或用英文逗号连接模块编号。
只校验并安装选中的组件。仅更新可核对的旧版语音、三维动画和离线对话脚本，其余已存在的文件会保留，安装中断后可以重试补齐。
-ProgressFile 指定一个尚不存在的独立日志路径。每行是百分比和中文状态。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Target,
    [Parameter(Mandatory=$true)][string[]]$Modules,
    [switch]$NonInteractive,
    [string]$ProgressFile
)
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

public sealed class OwlOfflineInstaller : IDisposable {
    // 用扩展路径处理解压后的长文件名。对每一级目录单独检查，拒绝目录联接和符号链接。
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFileAttributes(string path);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateDirectory(string path, IntPtr security);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool MoveFile(string from, string to);
    // File.Replace on .NET Framework rejects extended Windows paths.
    // Use the same native path handling as CreateFile and MoveFile.
    [DllImport("kernel32.dll", EntryPoint="ReplaceFileW", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool ReplaceKnownFile(string destination, string source, string backup, uint flags, IntPtr exclude, IntPtr reserved);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool DeleteFile(string path);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
                                            uint mode, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)]
    static extern uint GetDriveType(string root);

    const string Extended = @"\\?\";
    const uint Missing = 0xffffffff;
    readonly List<ZipArchive> archives = new List<ZipArchive>();
    readonly List<ZipArchiveEntry> jobs = new List<ZipArchiveEntry>();
    readonly Dictionary<string, bool> plan = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
    readonly byte[] buffer = new byte[262144];
    string target, source;
    StreamWriter log;
    int last, skipped;
    long pending;
    static void Require(bool test, string error) {
        if (!test) throw new IOException(error);
    }
    static string Local(string path) {
        Require(!String.IsNullOrWhiteSpace(path) && !path.StartsWith(@"\") && !path.StartsWith("/"),
                "请选择本机磁盘上的目录。");
        string full = Path.GetFullPath(path);
        string root = Path.GetPathRoot(full);
        Require(root.Length == 3 && GetDriveType(root) != 4 && full.IndexOf(':', 2) < 0,
                "请选择本机磁盘上的目录。");
        return full.TrimEnd('\\');
    }
    static uint Attr(string path) {
        uint a = GetFileAttributes(Extended + path);
        if (a == Missing) {
            int err = Marshal.GetLastWin32Error();
            if (err != 2 && err != 3) throw new Win32Exception(err, "无法检查路径 " + path);
        } else Require((a & 0x400) == 0, "发现链接，已停止安装 " + path);
        return a;
    }
    static void Folders(string dir, bool create, bool required) {
        int end = 2;
        while (end < dir.Length) {
            end = dir.IndexOf('\\', end + 1);
            if (end < 0) end = dir.Length;
            string path = dir.Substring(0, end);
            uint a = Attr(path);
            if (a == Missing && create) {
                if (!CreateDirectory(Extended + path, IntPtr.Zero)) {
                    int err = Marshal.GetLastWin32Error();
                    if (err != 183) throw new Win32Exception(err, "无法新建目录 " + path);
                }
                a = Attr(path);
            }
            if (a == Missing && !required) return;
            Require(a != Missing && (a & 16) != 0, "目录不存在或同名文件占用 " + path);
        }
    }
    static string Parent(string path) {
        return path.Substring(0, path.LastIndexOf('\\'));
    }
    static FileStream Open(string path, bool write) {
        // 输入文件只读锁定到全部安装结束。输出一律 CREATE_NEW，绝不截断已有文件。
        SafeFileHandle h = CreateFile(Extended + path, write ? 0x40000000u : 0x80000000u,
                                     1, IntPtr.Zero, write ? 1u : 3u, 0x00200000, IntPtr.Zero);
        if (h.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "无法打开文件 " + path);
        return new FileStream(h, write ? FileAccess.Write : FileAccess.Read, 65536);
    }
    public void Report(int percent, string message) {
        last = Math.Max(last, percent);
        string line = last + " " + message.Replace('\r',' ').Replace('\n',' ');
        if (log != null) log.WriteLine(line);
        Console.WriteLine(line);
    }
    public void Init(string here, string dest, string progress) {
        source = Local(here);
        target = Local(dest);
        if (!String.IsNullOrWhiteSpace(progress)) {
            string path = Local(progress);
            Require(!path.StartsWith(target + @"\", StringComparison.OrdinalIgnoreCase), "进度日志须放在安装目录外。");
            Folders(Parent(path), false, true);
            log = new StreamWriter(Open(path, true), new UTF8Encoding(false));
            log.AutoFlush = true;
        }
        Report(0, "正在检查安装目录");
        Require(target.Length > 2, "请选择 OwlAgent 安装目录。");
        if (target.EndsWith(@"\payload", StringComparison.OrdinalIgnoreCase)) {
            string folder = Parent(target);
            Require(Attr(folder + @"\_upgrade.ps1") == Missing || Attr(folder + @"\payload-manifest.txt") == Missing,
                    "这是升级包中的程序文件。请先完成升级，再选择正在使用的安装目录。");
        }
        Folders(target + @"\app", false, true);
        Folders(source + @"\modules", false, true);
    }
    // 图形和命令行入口使用同一套校验，避免向无关的 app 目录写入文件。
    string TargetFile(string relative) {
        string path = target + @"\" + relative;
        Folders(Parent(path), false, false);
        uint a = Attr(path);
        Require(a != Missing && (a & 16) == 0, "主程序不完整，请选择完整解压后的 OwlAgent 根目录。");
        return path;
    }
    public string Compatibility() {
        TargetFile(@"runtime\node\node.exe");
        TargetFile(@"app\apps\backend\dist\index.js");
        bool found = false;
        using (var r = new StreamReader(Open(TargetFile(@"runtime\python\python314._pth"), false), Encoding.UTF8)) {
            string line;
            while ((line = r.ReadLine()) != null) {
                if (String.Equals(line.Trim().Replace('/', '\\').TrimEnd('\\'),
                        @"..\..\app\本地多模态\engines\python314-plugins", StringComparison.OrdinalIgnoreCase)) {
                    found = true;
                    break;
                }
            }
        }
        Require(found, "主程序缺少组件加载路径，请先升级 OwlAgent。");
        using (var r = new StreamReader(Open(TargetFile(@"app\scripts\components-v2.json"), false), Encoding.UTF8))
            return r.ReadToEnd();
    }
    public string Manifest() {
        string path = source + @"\components.json";
        Require(Attr(path) != Missing, "缺少 components.json，请重新解压配置包。");
        using (var r = new StreamReader(Open(path, false), Encoding.UTF8)) return r.ReadToEnd();
    }
    static void CheckName(string part) {
        Require(part.Length > 0 && part.Length <= 255 && !part.EndsWith(".") && !part.EndsWith(" ") &&
                part.IndexOfAny(Path.GetInvalidFileNameChars()) < 0, "组件中存在非法文件名 " + part);
        string stem = part.Split('.')[0].TrimEnd().ToUpperInvariant();
        Require(stem != "CON" && stem != "PRN" && stem != "AUX" && stem != "NUL" &&
                !(stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) &&
                    "0123456789¹²³".IndexOf(stem[3]) >= 0), "组件含保留文件名 " + part);
    }
    static readonly HashSet<string> RuntimeFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        ".exe", ".dll", ".pyd", ".node", ".onnx", ".gguf", ".bin", ".sf2"
    };
    // 语音、三维动画和离线对话脚本不含用户数据。只替换内容完全匹配的旧版，未知版本或本地改动原样保留。
    // 每个文件把历次发布过的摘要都列上（用逗号隔开）：只记一个的话，隔了两个版本升级的用户会被当成「有本地修改」拦下。
    static readonly Dictionary<string,string> Previous = new Dictionary<string,string>(StringComparer.Ordinal) {
        { "启动离线对话.cmd", "6E5F1800792F797BD5B328D24EC6495EB90437FB60766C15D2035C18774905E5" },
        { "app/本地多模态/engines/asr-python/Lib/site-packages/espeakng_loader/__init__.py", "3F15F0C4AAE3F7BA6E5DB81408F259985E515F7D0BE77406096A19D229C0548B" },
        { "app/本地多模态/engines/tts_server.py", "1F542302A7D21DB9233BDD88A3E1A201CAEA8A4B87851FC5DB860A2FB57C374E,9CB247C3DB99729EAF5A442638B913B8AC40115B0E7F12BD9B88B01AC0651089" },
        { "app/本地多模态/engines/asr_gpu_server.py", "BACE84853E630F46076129DAFC73A587F821AD742B53DCC3E633BA92DB0A2F6E,F15E5D34251B8A6564B69F169B658D0ABE22264B9F3D390287C28E79748A20F5" },
        { "app/本地多模态/engines/下载语音合成模型.cmd", "AABAA9AE90C3E14E05599623C47B267E8CAE93792270C01C4A9D0249B8DA77BC,613FC0F8AEEDE4132A2FD02D944AA5A23ADA032D889E8ABDF53377FD449610A8" },
    };
    readonly HashSet<ZipArchiveEntry> updates = new HashSet<ZipArchiveEntry>();
    static string Digest(Stream stream) {
        using (var hash = SHA256.Create()) return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
    }
    static bool UpdateKnownScript(string file, ZipArchiveEntry item) {
        string previous;
        if (!Previous.TryGetValue(item.FullName, out previous)) return false;
        using (var existing = Open(file, false))
        using (var packed = item.Open()) {
            string actual = Digest(existing);
            if (actual == Digest(packed)) return false;
            Require(Array.IndexOf(previous.Split(','), actual) >= 0, "组件脚本有本地修改，已保留。请先备份并移走此文件后重试：" + file);
            return true;
        }
    }
    static void CheckExisting(string file, ZipArchiveEntry item) {
        if (item.Length == 0) return;
        bool runtime = RuntimeFormats.Contains(Path.GetExtension(item.FullName));
        using (var existing = Open(file, false)) {
            bool valid = existing.Length > 0;
            if (runtime && valid) {
                valid = existing.Length == item.Length;
                if (valid) {
                    using (var hash = SHA256.Create())
                    using (var packed = item.Open()) {
                        valid = Convert.ToBase64String(hash.ComputeHash(existing)) ==
                                Convert.ToBase64String(hash.ComputeHash(packed));
                    }
                }
            }
            Require(valid, "已有文件损坏或版本不一致，已保留原文件。请先退出 OwlAgent，备份并移走此文件后点重试：" + file);
        }
    }
    public void Check(string id, string label, string sha, long bytes, int files, int progress) {
        Report(progress, "正在校验 " + label);
        string path = source + @"\modules\" + id + ".zip";
        Require(Attr(path) != Missing, "缺少 " + id + ".zip，请重新解压配置包。");
        FileStream input = Open(path, false);
        ZipArchive zip;
        try {
            using (SHA256 hash = SHA256.Create()) {
                string actual = BitConverter.ToString(hash.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
                Require(actual == sha, label + " 校验失败，请重新解压配置包。");
            }
            input.Position = 0;
            zip = new ZipArchive(input, ZipArchiveMode.Read, false, Encoding.UTF8);
            archives.Add(zip);
        } catch { input.Dispose(); throw; }
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long length = 0;
        foreach (ZipArchiveEntry item in zip.Entries) {
            string name = item.FullName;
            if (name.EndsWith("/", StringComparison.Ordinal) && item.Length == 0) continue;
            Require(name.StartsWith("app/本地多模态/engines/", StringComparison.Ordinal) ||
                    name.StartsWith("app/本地多模态/models/", StringComparison.Ordinal) ||
                    (id == "office" && (name.StartsWith("app/vendor/libreoffice/", StringComparison.Ordinal) ||
                        name.StartsWith("app/vendor/poppler/", StringComparison.Ordinal) ||
                        name.StartsWith("app/vendor/pdf-reader/node_modules/pdfjs-dist/", StringComparison.Ordinal) ||
                        name.StartsWith("app/vendor/pdf-reader/node_modules/@napi-rs/canvas/", StringComparison.Ordinal) ||
                        name.StartsWith("app/vendor/pdf-reader/node_modules/@napi-rs/canvas-win32-x64-msvc/", StringComparison.Ordinal) ||
                        name.StartsWith("app/vendor/licenses/", StringComparison.Ordinal) || name == "app/vendor/manifest.json")) ||
                    (id == "promo" && name.StartsWith("app/engine/owlagent_engine/plugins/showcase_promo/fonts/", StringComparison.Ordinal)) ||
                    (id == "chat" && name == "启动离线对话.cmd"), "组件文件超出允许范围 " + name);
            foreach (string part in name.Split('/')) CheckName(part);
            Require(seen.Add(name), "组件内有重复路径 " + name);
            length = checked(length + item.Length);
            string file = target + @"\" + name.Replace('/', '\\');
            string dir = Parent(file);
            bool isDir;
            if (plan.TryGetValue(file, out isDir)) {
                Require(!isDir, "目录与文件冲突 " + name);
                skipped++;
                continue;
            }
            for (string d = dir; d.Length > target.Length; d = Parent(d)) {
                if (plan.TryGetValue(d, out isDir)) {
                    Require(isDir, "目录与文件冲突 " + name);
                    break;
                }
                plan.Add(d, true);
            }
            plan.Add(file, false);
            Folders(dir, false, false);
            uint a = Attr(file);
            if (a != Missing) {
                Require((a & 16) == 0, "同名目录占用文件位置 " + file);
                if (UpdateKnownScript(file, item)) updates.Add(item);
                else {
                    CheckExisting(file, item);
                    skipped++;
                    continue;
                }
            }
            jobs.Add(item);
            pending = checked(pending + item.Length);
        }
        Require(files > 0 && files == seen.Count && length == bytes, label + " 文件数或大小不符，请重新解压配置包。");
    }
    public void Install() {
        Require(new DriveInfo(target.Substring(0, 3)).AvailableFreeSpace >= pending,
                "空间不足，请至少留出 " + Math.Ceiling(pending / 1048576.0) + "MiB。");
        Report(25, "校验完成，正在补齐 " + jobs.Count + " 个文件");
        long done = 0;
        int added = 0;
        foreach (ZipArchiveEntry item in jobs) {
            string file = target + @"\" + item.FullName.Replace('/', '\\');
            string dir = Parent(file);
            Folders(dir, true, true);
            string temp = dir + @"\.owl-" + Guid.NewGuid().ToString("N") + ".part";
            bool owned = false;
            try {
                using (Stream src = item.Open())
                using (Stream dst = Open(temp, true)) {
                    owned = true;
                    long copied = 0;
                    int n;
                    while ((n = src.Read(buffer, 0, buffer.Length)) > 0) {
                        copied += n;
                        Require(copied <= item.Length, "组件解压长度异常 " + item.FullName);
                        dst.Write(buffer, 0, n);
                        done += n;
                        int current = 25 + (int)(74.0 * done / Math.Max(1L, pending));
                        if (current > last) Report(current, "正在安装 " + (added + 1) + "/" + jobs.Count);
                    }
                    Require(copied == item.Length, "文件未完整解压 " + item.FullName);
                }
                if (updates.Contains(item)) {
                    Attr(file);
                    Require(UpdateKnownScript(file, item), "校验期间文件已变化，请重试。");
                    if (!ReplaceKnownFile(Extended + file, Extended + temp, null, 0, IntPtr.Zero, IntPtr.Zero))
                        throw new Win32Exception(Marshal.GetLastWin32Error(), "无法更新，请关闭程序后重试 " + file);
                } else if (!MoveFile(Extended + temp, Extended + file))
                    throw new Win32Exception(Marshal.GetLastWin32Error(), "无法写入，请关闭程序后重试 " + file);
                owned = false;
                added++;
            } finally {
                if (owned) DeleteFile(Extended + temp);
            }
        }
        Report(100, "配置完成。新增 " + (added - updates.Count) + " 个文件，更新 " + updates.Count + " 个文件，已存在或共用的 " + skipped + " 个文件已保留。请重新启动 OwlAgent。");
    }
    public void Dispose() {
        foreach (var zip in archives) zip.Dispose();
        if (log != null) log.Dispose();
    }
}
'@
$installer = $null
$exitCode = 0
try {
    Add-Type -TypeDefinition $source -ReferencedAssemblies 'System.dll','System.Core.dll','System.IO.Compression.dll'
    $installer = New-Object OwlOfflineInstaller
    $installer.Init($PSScriptRoot, $Target, $ProgressFile)
    $compatibility = $installer.Compatibility()
    try { $targetSpec = ConvertFrom-Json -InputObject $compatibility -ErrorAction Stop }
    catch { throw '无法读取主程序的组件清单，请重新解压或升级 OwlAgent。' }
    if ($compatibility.TrimStart() -notlike '{*' -or ($targetSpec.version -isnot [int] -and $targetSpec.version -isnot [long]) -or $targetSpec.version -ne 2 -or
        $targetSpec.modules -isnot [array] -or !$targetSpec.modules.Count) {
        throw '配置包与主程序版本不兼容，请使用同一批发布的主程序和配置包。'
    }
    $manifest = $installer.Manifest() | ConvertFrom-Json
    $allowed = @('browser','office','media','voice','animation','promo','chat')
    $ids = @(($Modules -join ',').Split(',') | ForEach-Object { $_.Trim().ToLowerInvariant() } | Select-Object -Unique)
    if ($ids.Count -eq 1 -and $ids[0] -eq 'all') { $ids = $allowed }
    if ('media' -notin $ids -and ($ids -contains 'voice' -or $ids -contains 'animation' -or $ids -contains 'promo')) {
        $ids = @('media') + $ids
    }
    if (!$ids.Count) { throw '请至少选择一个组件。' }
    foreach ($id in $ids) {
        if ($id -notin $allowed) { throw "无法识别的组件编号 $id" }
        if ($id -cnotin $targetSpec.modules) { throw "主程序不支持所选组件 $id，请先升级 OwlAgent。" }
    }
    $i = 0
    foreach ($id in $ids) {
        $entry = @($manifest | Where-Object { $_.id -ceq $id })
        if ($entry.Count -ne 1) { throw "组件清单缺失或重复 $id" }
        $m = $entry[0]
        $installer.Check($id, [string]$m.name, [string]$m.sha256, [long]$m.bytes, [int]$m.files, [int](24 * $i / $ids.Count))
        $i++
    }
    $installer.Install()
} catch {
    $message = '错误：' + $_.Exception.GetBaseException().Message
    if ($installer) { $installer.Report(0, $message) } else { Write-Host $message }
    $exitCode = 1
} finally {
    if ($installer) { $installer.Dispose() }
}
exit $exitCode
