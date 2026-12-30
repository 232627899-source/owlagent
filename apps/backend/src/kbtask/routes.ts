import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { requireAuth, requirePermission, getAuth } from '../auth/middleware.js';
import { isPublicMode } from '../config/paths.js';
import { browseRoots } from '../core/platform/browse-roots.js';
import { pickFolder } from '../core/platform/pick-folder.js';
import { decodeToolOutput } from '../core/platform/run-tool.js';
import { resourceOwner } from '../runtime/resource-owner.js';
import type { KbTaskManager } from './executor.js';
import type { KbTaskInput } from './store.js';

interface BrowseEntry {
  name: string;
  path: string;
}
interface BrowseResult {
  path: string;
  parent: string | null;
  dirs: BrowseEntry[];
  error?: string;
}

/** 系统选文件夹时，PowerShell 用这对哨兵把真正的路径夹起来输出（见 /pick-folder）。 */
export const PICK_START = '<<<OWLAGENTPICK>>>';
export const PICK_END = '<<<OWLAGENTEND>>>';

/**
 * 从选文件夹子进程的 stdout 里**只取两哨兵之间的真路径**。
 * 选文件夹会把第三方外壳扩展/输入法的 DLL 加载进本进程，它们可能往同一个 stdout 打日志
 * （曾见到 "INFO AnalyticsTracker::initialize dataDir=C:\\…" 串进返回值，把保存路径污染成乱码），
 * 故夹层之外的任何噪声一律丢弃；没拿到夹层（子进程异常没输出哨兵）就当没选、返回空串。
 */
export function extractPickedPath(raw: string): string {
  const i = raw.indexOf(PICK_START);
  if (i < 0) return '';
  const j = raw.indexOf(PICK_END, i + PICK_START.length);
  if (j < 0) return '';
  return raw.slice(i + PICK_START.length, j).trim();
}

/** 脚本自己接住了错误、把原因写到标准错误时用的退出码。 */
const PICK_FAILED = 3;

/**
 * 选文件夹子进程结束后回给前端的结果。一对哨兵都打出来了，才是真的弹过窗口：中间有路径＝选了，是空的＝用户取消。
 * 没有哨兵＝窗口没弹成（公司策略限制了 PowerShell、被安全软件拦了），一定要带上原因：前端见到原因才会改用应用内选择框，
 * 不带就会当成用户取消，点了像没反应。哨兵齐了就不看退出码：外壳扩展可能在收尾时把进程弄崩，而路径已经拿到了。
 */
export function pickedResult(stdout: string, stderr: Uint8Array, code: number | null): { path: string; error?: string } {
  const at = stdout.indexOf(PICK_START);
  if (at >= 0 && stdout.indexOf(PICK_END, at) >= 0) return { path: extractPickedPath(stdout) };
  const lines = decodeToolOutput(stderr).split('\n').map((l) => l.trim()).filter(Boolean);
  // 我们自己写的原因在最后一行；脚本没接住的，PowerShell 打出来的第一行才是原因，后面是出错位置
  const why = code === PICK_FAILED ? lines.at(-1) : lines[0];
  return { path: '', error: `打不开系统选择框：${why || `退出码 ${code ?? '未知'}`}` };
}

/**
 * 列出某目录下的**子文件夹**（给绝对路径，供前端"选择文件夹"用）。只列目录名、不读文件内容——本机操作、低敏。
 * 空 path → 起点（桌面、主目录、各盘，见 core/platform/browse-roots.ts）。在盘符根 / 根目录再上一级回到起点（parent 置空）。
 */
function browseDirs(dir: string): BrowseResult {
  if (!dir) return { path: '', parent: null, dirs: browseRoots() };
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    const p = path.dirname(dir);
    return { path: dir, parent: p === dir ? '' : p, dirs: [], error: '打不开这个目录（可能没权限或不存在）' };
  }
  const dirs: BrowseEntry[] = [];
  for (const e of ents) {
    let isDir = false;
    try {
      isDir = e.isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) continue;
    if (e.name.startsWith('$') || e.name === 'System Volume Information') continue; // 系统垃圾目录名跳过
    dirs.push({ name: e.name, path: path.join(dir, e.name) });
    if (dirs.length >= 1000) break; // 上限：目录极多时不卡
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? '' : parent, dirs };
}

/**
 * 「本机文件夹批量整理→知识库」长任务路由（权限 memory，与知识库同口径）：
 *  POST /            新建并开跑（folder + kbTitle 必填；focus/targetWords/tags/concurrency 可选）
 *  GET  /            列出我的任务
 *  GET  /:id         查某任务进度（前端轮询）
 *  POST /:id/cancel  中止
 *  POST /:id/resume  从断点续跑
 *  DELETE /:id       删除记录
 */
export function createKbTaskRouter(mgr: KbTaskManager): Router {
  const r = Router();
  const perm = requirePermission('memory');

  r.get('/', requireAuth, perm, (_req, res) => {
    const a = getAuth(res)!;
    res.json({ tasks: mgr.list(a.username) });
  });

  // 选择文件夹：列盘符/子目录（必须在 /:id 之前注册，否则会被当成 id=browse）。
  //   仅本地/桌面模式：浏览的是**用户本机**磁盘（他自己的电脑，选个文件夹来建知识库）。
  //   公开/云端模式下用户并不在服务器本机，浏览服务器磁盘既无意义、又会把服务器整棵目录树暴露给
  //   任何登录用户（只需 memory 权限就能 `?path=C:\` 逐层枚举）——违背 08 篇「绝不外泄服务端文件系统」。
  //   故公开模式一律**不碰 fs**、直接婉拒（返回同形空结果 + 提示），本地模式行为分毫不变（零回归）。
  r.get('/browse', requireAuth, perm, (req, res) => {
    if (isPublicMode()) {
      res.json({ path: '', parent: '', dirs: [], error: '云端模式不支持浏览服务器文件夹' });
      return;
    }
    const raw = typeof req.query.path === 'string' ? req.query.path : '';
    res.json(browseDirs(raw.trim()));
  });

  // 系统「选择文件夹」对话框（用户：像对话里加文件那样用系统原生窗口选）：后端就在本机，弹一个 Windows 标准
  // 选文件夹窗、选完回传**绝对路径**（浏览器拿不到本机绝对路径，故走后端弹系统框）。超时/取消都安全收尾。
  // macOS / Linux 用各自系统自带的选择窗口（core/platform/pick-folder.ts），下面这一大段只在 Windows 走。
  r.get('/pick-folder', requireAuth, perm, async (_req, res) => {
    // 公开/云端模式：服务器上弹系统选择框既无意义（用户不在服务器前）、又是本机专属能力 → 直接婉拒，绝不 spawn。
    if (isPublicMode()) {
      res.json({ path: '', error: '云端模式不支持系统选择框' });
      return;
    }
    if (process.platform !== 'win32') {
      res.json(await pickFolder({ home: os.homedir() }));
      return;
    }
    // 现代「打开/选择文件夹」对话框（与文件打开框同款 IFileOpenDialog）＋**强制置前**（创建 TopMost 隐形父窗口，
    // 用 AttachThreadInput+SetForegroundWindow 抢前台，破掉"后端是后台进程、窗口被浏览器盖住"的问题——用户明确要求显示在最前）。
    const cs = [
      'using System;',
      'using System.Runtime.InteropServices;',
      'using System.Windows.Forms;',
      'using System.Drawing;',
      'namespace MFP {',
      '  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] public class FileOpenDialog {}',
      '  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
      '  public interface IFileOpenDialog {',
      '    [PreserveSig] int Show(IntPtr parent);',
      '    void SetFileTypes(); void SetFileTypeIndex(); void GetFileTypeIndex(); void Advise(); void Unadvise();',
      '    void SetOptions(uint fos); void GetOptions(out uint fos);',
      '    void SetDefaultFolder(); void SetFolder(); void GetFolder(); void GetCurrentSelection();',
      '    void SetFileName(); void GetFileName(); void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string t);',
      '    void SetOkButtonLabel(); void SetFileNameLabel(); void GetResult(out IShellItem ppsi);',
      '    void AddPlace(); void SetDefaultExtension(); void Close(); void SetClientGuid(); void ClearClientData(); void SetFilter();',
      '    void GetResults(); void GetSelectedItems();',
      '  }',
      '  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
      '  public interface IShellItem {',
      '    void BindToHandler(); void GetParent(); void GetDisplayName(uint sigdn, out IntPtr ppszName); void GetAttributes(); void Compare();',
      '  }',
      '  public static class Picker {',
      '    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();',
      '    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
      '    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool f);',
      '    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);',
      '    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();',
      '    static void Fg(IntPtr h){ uint pid; IntPtr fg=GetForegroundWindow(); uint ft=GetWindowThreadProcessId(fg,out pid); uint me=GetCurrentThreadId(); AttachThreadInput(me,ft,true); SetForegroundWindow(h); AttachThreadInput(me,ft,false); }',
      '    public static string Pick() {',
      '      using (var owner = new Form()) {',
      '        owner.TopMost=true; owner.ShowInTaskbar=false; owner.StartPosition=FormStartPosition.Manual;',
      '        owner.Location=new Point(-3000,-3000); owner.Size=new Size(1,1); owner.Show(); Fg(owner.Handle); Application.DoEvents();',
      '        IFileOpenDialog d=(IFileOpenDialog)(new FileOpenDialog());',
      '        uint o; d.GetOptions(out o); d.SetOptions(o|0x20|0x40);',
      '        int hr=d.Show(owner.Handle); owner.Close();',
      '        if(hr==unchecked((int)0x800704C7)) return "";', // 用户点了取消。别的都是没弹成，不能也当成取消
      '        Marshal.ThrowExceptionForHR(hr);',
      '        IShellItem item; d.GetResult(out item);',
      '        IntPtr p; item.GetDisplayName(0x80058000, out p);',
      '        string path=Marshal.PtrToStringAuto(p); Marshal.FreeCoTaskMem(p);',
      '        return path==null?"":path;',
      '      }',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const script = [
      "$ErrorActionPreference='Stop'",
      "$cs = @'",
      cs,
      "'@",
      'try {',
      'Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition $cs',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
      '$p = [MFP.Picker]::Pick()',
      `} catch { [Console]::Error.WriteLine(($_.Exception.GetBaseException().Message -replace '\\s+',' ')); exit ${PICK_FAILED} }`,
      // 选文件夹会把第三方外壳扩展/输入法的 DLL 加载进本进程，它们可能往同一个 stdout 打日志
      // （如曾见到的 "INFO AnalyticsTracker::initialize dataDir=C:\\…"），把返回的路径污染掉。
      // 故用一对哨兵把真正的路径夹起来，后端只取夹层之间的内容（见 extractPickedPath），夹层外的任何噪声一律丢弃。
      `[Console]::Out.Write("${PICK_START}")`,
      'if($p){[Console]::Out.Write($p)}',
      `[Console]::Out.Write("${PICK_END}")`,
    ].join('\n');
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    let done = false;
    let out = '';
    const err: Buffer[] = [];
    let child: ReturnType<typeof spawn>;
    try {
      // -OutputFormat Text：不写它，5.1 用 -EncodedCommand 时会把报错打成一大段 XML
      child = spawn('powershell.exe', ['-STA', '-NoProfile', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true });
    } catch (e) {
      res.json({ path: '', error: '打不开系统选择框：' + (e as Error).message });
      return;
    }
    const finish = (payload: { path: string; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      res.json(payload);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({ path: '', error: '选择超时（没选文件夹），可重试或直接粘贴路径' });
    }, 180000);
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (c: string) => {
      out += c;
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (err.length < 200) err.push(c); // 只用来说明原因，外壳扩展刷日志时不无限攒
    });
    child.on('close', (code) => finish(pickedResult(out, Buffer.concat(err), code)));
    child.on('error', (e) => finish({ path: '', error: '打不开系统选择框：' + e.message }));
  });

  r.get('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.get(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ task: t });
  });

  r.post('/', requireAuth, perm, (req, res) => {
    // 公开/云端模式：本任务会 spawn 引擎去**读调用方给的服务器文件夹**（folder）、抽取内容建成可检索知识库——
    //   用户不在服务器前，任意登录用户都能借此把服务器上任意文件夹的内容读进知识库、再搜索/读回（越权读取并外泄服务端文件内容）。
    //   与 /browse、/pick-folder 及 materials/kbcompile 同源同类，这是本机桌面版专属功能：云端一律婉拒、绝不 spawn 引擎、绝不读盘。
    //   本地模式行为分毫不变（08 篇「绝不外泄服务端文件系统」）。
    if (isPublicMode()) {
      res.status(403).json({ error: '云端模式不支持整理服务器上的文件夹（这是本机桌面版功能）' });
      return;
    }
    const a = getAuth(res)!;
    const t = mgr.start(a.username, a.workspaceKey, (req.body ?? {}) as KbTaskInput);
    if (!t) {
      res.status(400).json({ error: '缺少文件夹路径或知识库名，或正在进行的任务数已达上限' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/cancel', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // ★T106·RWR-S01：先过统一属主闸再触达资源（统一拒绝恒 404「资源不存在」，不区分不存在/不是你的）。
    const own = resourceOwner.require({
      subject: a.username,
      action: 'stop',
      resourceType: 'kbtask',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const t = mgr.cancel(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.post('/:id/resume', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    const t = mgr.resume(a.username, req.params.id);
    if (!t) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true, task: t });
  });

  r.delete('/:id', requireAuth, perm, (req, res) => {
    const a = getAuth(res)!;
    // ★T106·RWR-S01：删除前先过统一属主闸——绝不让「杀进程 + 删断点分段」跑在拒绝之前。
    const own = resourceOwner.require({
      subject: a.username,
      action: 'delete',
      resourceType: 'kbtask',
      resourceId: req.params.id,
      owner: mgr.ownerOf(req.params.id),
    });
    if (!own.ok) {
      res.status(own.status).json({ error: own.error });
      return;
    }
    const ok = mgr.remove(a.username, req.params.id);
    if (!ok) {
      res.status(404).json({ error: '任务不存在' });
      return;
    }
    res.json({ ok: true });
  });

  return r;
}
