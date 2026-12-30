import { ui } from '../i18n/ui';
import { computed, onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue';
import { apiGet, apiPost, type ApiError } from '../api/client';
import { sizeText } from '../utils/backupfmt';
import { copyText } from '../utils/clipboard';

interface Check {
  ok: boolean; latestTag?: string; publishedAt?: string; newer?: boolean; pick?: string;
  assets?: { name: string; size: number }[]; reason?: string; status?: number; error?: string;
}
/** launcher：Windows 解压出来的「一键升级」；command：Linux 装上这一版要运行的命令，在容器里运行时没有。 */
interface Download { state: string; tag?: string; asset?: string; received: number; total: number; file?: string; dir?: string; launcher?: string; command?: string; error?: string }
/** platform：运行 OwlAgent 的那台机器的系统，不是浏览器所在的。 */
interface Status {
  deployment?: string; platform?: string; channel?: 'public'; repo?: string; automatic?: boolean;
  hasToken: boolean; last: Check | null; download: Download;
}
const idle = (): Download => ({ state: 'idle', received: 0, total: 0 });
const running = ['downloading', 'verifying', 'extracting'];

function validDownload(d: Download | undefined) {
  return !!d && [...running, 'idle', 'done', 'error'].includes(d.state)
    && Number.isSafeInteger(d.received) && d.received >= 0
    && Number.isSafeInteger(d.total) && d.total >= 0 && (!d.total || d.received <= d.total)
    && [d.file, d.dir, d.launcher, d.command, d.error].every(v => v == null || typeof v === 'string')
    && (d.state !== 'done' || (!!(d.dir?.trim() || d.file?.trim()) && (!d.total || d.received === d.total)));
}
function validCheck(c: Check | undefined) {
  if (!c || typeof c.ok !== 'boolean') return false;
  if (!c.ok) return c.error == null || typeof c.error === 'string';
  return typeof c.latestTag === 'string' && !!c.latestTag.trim() && typeof c.newer === 'boolean'
    && (c.pick == null || typeof c.pick === 'string') && (c.publishedAt == null || typeof c.publishedAt === 'string');
}
/** 旧版服务可能同时返回这次检查结果和上次的下载记录。过时的命令不能留在新版本旁。 */
export function downloadForRelease(d: Download, last: Check | null): Download {
  if (d.state !== 'done' || !last) return d;
  if (!last.ok || !last.newer || !last.pick || (d.tag && d.tag !== last.latestTag)
      || (d.asset && d.asset !== last.pick)) return idle();
  return d;
}

export function releaseSummary(check: Check, platform?: string): string {
  if (!check.ok) {
    if (check.reason === 'network') return ui('无法连接 GitHub 发布页，请检查网络或代理设置后重试。');
    if (check.reason === 'http') {
      if (check.status === 403 || check.status === 429) return ui('GitHub 暂时限制了访问，请稍后重试或打开发布页。');
      if (check.status === 404) return ui('尚未找到公开发布版本，请稍后重试。');
      if (check.status) return ui('GitHub 发布页返回 HTTP {0}，请稍后重试。', [check.status]);
    }
    if (check.reason === 'changed') return ui('自动检查设置已更改，请重新检查更新。');
    return check.error || ui('检查更新未完成，请重试。');
  }
  if (platform === 'darwin') return ui('发布版本 {0}。请下载与芯片匹配的 macOS 便携包，按说明手动升级。', [check.latestTag]);
  if (!check.pick) return ui('发布页 {0} 暂无适用于这台设备的升级包，请稍后重新检查。', [check.latestTag]);
  if (!check.newer) return ui('已是最新（发布页 {0}）', [check.latestTag]);
  const day = check.publishedAt?.slice(0, 10);
  return day ? ui('有新版本 {0}（发布于 {1}）', [check.latestTag, day]) : ui('有新版本 {0}', [check.latestTag]);
}

type Install = Pick<Download, 'file' | 'dir' | 'launcher' | 'command'>;

/** Windows 解压目录内还可能有一层文件夹。指向启动器所在目录，方便直接粘贴到资源管理器。 */
function installPath(d: Install, platform?: string): string {
  if (platform && platform !== 'win32') return d.file || d.dir || '';
  const launcher = d.launcher || '';
  const end = Math.max(launcher.lastIndexOf('\\'), launcher.lastIndexOf('/'));
  if (end === 2 && launcher[1] === ':') return launcher.slice(0, 3);
  return end > 0 ? launcher.slice(0, end) : d.dir || d.file || '';
}

/** 下载完怎么装，每个系统各说各的办法。 */
export function installGuide(d: Install, platform?: string): string {
  if (d.command) return ui('已下载。请在终端运行：{0}', [d.command]);
  const path = installPath(d, platform);
  if (platform === 'darwin') return ui('已下载到 {0}。请先点菜单栏图标选「退出」，再打开它，把 OwlAgent 拖进「应用程序」替换旧版。数据会保留。', [path]);
  if (platform === 'linux') return ui('已下载到 {0}。OwlAgent 在容器里运行，请用新安装包重新做镜像，再启动容器。数据目录不用动。', [path]);
  if (platform && platform !== 'win32') return ui('已下载到 {0}。', [path]);
  return d.launcher ? ui('已下载至 {0}，双击「{1}」即可升级。', [path, '一键升级.cmd'])
    : ui('已下载至 {0}，解压后双击「{1}」。', [path, '一键升级.cmd']);
}

export function useSystemUpdate(visible: Readonly<Ref<boolean>>) {
  const upd = ref<Status>({ hasToken: false, last: null, download: idle() });
  const publicUpdates = computed(() => upd.value.channel === 'public');
  const releaseUrl = computed(() => publicUpdates.value && upd.value.repo ? `https://github.com/${upd.value.repo}/releases` : '');
  const updMsg = ref('');
  const updateLoaded = ref(false);
  const updateUnavailable = ref(false);
  const updateAction = ref<'check' | 'automatic' | 'download'>();
  const updDownloading = computed(() => running.includes(upd.value.download.state));
  const pendingRead = shallowRef<AbortController>();
  const reading = computed(() => !!pendingRead.value);
  const missed = ref(0);
  // POST 的回包丢失不代表服务没收到请求。只重读状态，绝不自动重发下载请求。
  const confirming = ref(0);
  const tracking = computed(() => updDownloading.value || confirming.value > 0);
  const updBusy = computed(() => reading.value || !!updateAction.value || tracking.value);
  const updSize = computed(() => {
    if (!publicUpdates.value || upd.value.platform === 'darwin') return '';
    const check = upd.value.last;
    if (!check?.ok || !check.newer || !check.pick || !Array.isArray(check.assets)) return '';
    const bytes = check.assets.find(item => item?.name === check.pick)?.size;
    return bytes && bytes > 0 && Number.isSafeInteger(bytes) ? sizeText(bytes) : '';
  });
  const updPercent = computed(() => {
    const d = upd.value.download;
    return d.state === 'downloading' && d.total ? Math.floor(d.received / d.total * 100) : undefined;
  });
  const updDownloadLabel = computed(() => {
    if (updateAction.value === 'download') return ui('正在准备…');
    if (confirming.value) return ui('正在确认…');
    if (upd.value.download.state === 'verifying') return ui('正在核对…');
    if (upd.value.download.state === 'extracting') return ui('正在解压…');
    if (updDownloading.value) return ui('正在下载…');
    return upd.value.download.state === 'done' ? ui('重新获取升级包') : ui('下载升级包');
  });
  const updDownloadText = computed(() => {
    const d = upd.value.download;
    if (confirming.value) return ui('正在向服务确认下载进度，请勿重复提交。');
    if (d.state === 'downloading') {
      const amount = sizeText(d.received) + (d.total ? ' / ' + sizeText(d.total) : '');
      return (missed.value ? ui('上次进度') + ' ' : ui('正在下载') + ' ') + (d.total ? updPercent.value + '% · ' : '') + amount;
    }
    if (d.state === 'verifying') return missed.value ? ui('上次同步时正在核对升级包。') : ui('正在核对升级包大小和内容…');
    if (d.state === 'extracting') return missed.value ? ui('上次同步时正在解压升级包。') : ui('正在解压升级包…');
    if (d.state === 'done') return installGuide(d, upd.value.platform);
    if (d.state !== 'error') return '';
    // 版本检查失败时，服务会把同一条原因同时写在检查结果和下载记录中。
    if (d.error && !upd.value.last?.ok && d.error === upd.value.last?.error) return '';
    if (/^(fetch failed|failed to fetch|terminated|socket hang up|ECONNRESET|ETIMEDOUT)$/i.test(d.error || '')) {
      return ui('下载连接中断，请检查运行 OwlAgent 的设备能否访问发布页，再点「下载升级包」。');
    }
    return d.error || ui('下载未完成，请重试。');
  });
  const updCopy = computed(() => {
    const d = upd.value.download;
    if (d.state !== 'done' || updateUnavailable.value || updBusy.value) return;
    return d.command ? { name: ui('命令'), text: d.command } : { name: ui('路径'), text: installPath(d, upd.value.platform) };
  });
  async function copyUpdate() {
    const item = updCopy.value;
    if (!item || !visible.value || disposed) return;
    const ok = await copyText(item.text);
    if (item === updCopy.value && visible.value && !disposed) {
      updMsg.value = ok ? ui('{0}已复制。', [item.name]) : ui('没能复制，请手动选中{0}复制。', [item.name]);
    }
  }

  // 上一轮返回后再计时。离开分类或隐藏标签页时停表，回来后立即同步进度。
  let timer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let disposed = false;
  function schedule() {
    clearTimeout(timer);
    if (!disposed && visible.value && !updateUnavailable.value && tracking.value) {
      timer = setTimeout(loadUpdate, missed.value ? 3000 : 1500);
    }
  }
  function stopReading() {
    clearTimeout(timer);
    pendingRead.value?.abort();
    pendingRead.value = undefined;
  }
  async function loadUpdate() {
    if (disposed || !visible.value || reading.value || updateAction.value) return;
    clearTimeout(timer);
    const request = new AbortController();
    pendingRead.value = request;
    // 状态接口只读本机记录。网络挂起时允许尽快重试，不影响后台下载本身。
    const timeout = setTimeout(() => request.abort(), 12_000);
    try {
      const r = await apiGet<Status & { ok: boolean }>('/api/system/update/status', { signal: request.signal });
      if (pendingRead.value !== request) return;
      if (!r?.ok || typeof r.hasToken !== 'boolean') throw new Error();
      if (r.channel == null) {
        // 旧服务会直接使用已保存的令牌。只能提示手动升级，不触发它的检查或下载。
        upd.value = { deployment: r.deployment, platform: r.platform, hasToken: false, last: null, download: idle() };
        confirming.value = 0;
      } else {
        if (r.channel !== 'public' || r.hasToken || typeof r.automatic !== 'boolean' || typeof r.repo !== 'string'
            || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(r.repo)
            || !validDownload(r.download) || (r.last != null && !validCheck(r.last))) throw new Error();
        upd.value = { deployment: r.deployment, platform: r.platform, channel: r.channel, repo: r.repo,
          automatic: r.automatic, hasToken: false, last: r.last,
          download: r.platform === 'darwin' ? idle() : downloadForRelease(r.download, r.last) };
      }
      if (confirming.value) {
        if (upd.value.download.state !== 'idle') confirming.value = 0;
        else if (--confirming.value === 0) updMsg.value = ui('暂未查到下载任务，请检查网络后重试。');
      }
      updateUnavailable.value = false;
      missed.value = 0;
    } catch {
      if (pendingRead.value === request) {
        // 下载在服务端继续，短暂断网时保留上次进度，连续失败再提供手动重试。
        updateUnavailable.value = !tracking.value || ++missed.value >= 3;
      }
    } finally {
      clearTimeout(timeout);
      if (pendingRead.value === request) {
        pendingRead.value = undefined;
        updateLoaded.value = true;
        schedule();
      }
    }
  }
  watch(visible, on => {
    generation++;
    stopReading();
    if (on) {
      missed.value = 0;
      updMsg.value = '';
      if (upd.value.download.state === 'done') upd.value.download = idle();
      void loadUpdate();
    }
  }, { immediate: true });
  function reconnect() {
    if (missed.value || updateUnavailable.value) void loadUpdate();
  }
  window.addEventListener('online', reconnect);
  onBeforeUnmount(() => {
    disposed = true;
    stopReading();
    window.removeEventListener('online', reconnect);
  });

  async function run(action: NonNullable<typeof updateAction.value>, request: (current: () => boolean) => Promise<void>) {
    if (!visible.value || disposed || updBusy.value || updateUnavailable.value) return;
    const started = generation;
    const current = () => !disposed && started === generation && visible.value;
    let sync = false;
    updMsg.value = '';
    if (action === 'check' || action === 'download') upd.value.download = idle();
    updateAction.value = action;
    try { await request(current); }
    catch (error) {
      const status = (error as ApiError)?.status;
      const message = (error as Error)?.message || ui('请重试。');
      const rejected = status >= 400 && status < 500 && status !== 408;
      if (action === 'download' && !rejected && !disposed) {
        confirming.value = 3;
      } else if (current()) {
        if (action === 'check') upd.value.last = { ok: false, error: ui('未收到检查结果，{0}', [message]) };
        else if (action === 'download') updMsg.value = ui('下载请求被拒绝，{0}', [message]);
        else {
          sync = !rejected;
          updMsg.value = ui('自动检查设置未确认，{0}', [message]);
        }
      }
    } finally {
      updateAction.value = undefined;
      if (visible.value && (sync || started !== generation || confirming.value || (action === 'download' && upd.value.download.state === 'error'))) {
        void loadUpdate();
      } else schedule();
    }
  }
  function checkUpdate() {
    if (!publicUpdates.value) return;
    return run('check', async current => {
      const r = await apiPost<{ ok: boolean; result: Check }>('/api/system/update/check', {});
      if (!current()) return;
      if (!r?.ok || !validCheck(r.result)) throw new Error(ui('未收到有效的版本信息。'));
      upd.value.last = r.result;
    });
  }
  function downloadUpdate() {
    if (!publicUpdates.value || upd.value.platform === 'darwin' || !upd.value.last?.ok || !upd.value.last.newer || !upd.value.last.pick) return;
    return run('download', async current => {
      const r = await apiPost<{ ok: boolean; download: Download }>('/api/system/update/download', {});
      if (!current()) return;
      if (!validDownload(r?.download) || (!r.ok && r.download.state !== 'error')
          || downloadForRelease(r.download, upd.value.last).state === 'idle') throw new Error(ui('未收到有效的下载状态。'));
      upd.value.download = r.download;
    });
  }
  function setAutomatic() {
    if (!publicUpdates.value || !visible.value || disposed || updBusy.value || updateUnavailable.value) return;
    const enabled = !upd.value.automatic;
    if (enabled && !window.confirm(ui('允许 OwlAgent 每天匿名访问一次 GitHub 发布页吗？不会自动下载或安装。'))) return;
    return run('automatic', async current => {
      const r = await apiPost<{ ok: boolean; automatic: boolean }>('/api/system/update/automatic', { enabled });
      if (!current()) return;
      if (!r?.ok || r.automatic !== enabled) throw new Error(ui('服务未确认更改，请重试。'));
      upd.value.automatic = enabled;
      updMsg.value = enabled ? ui('已开启每日自动检查。') : ui('已关闭每日自动检查。');
    });
  }
  return { upd, publicUpdates, releaseUrl, updMsg, updateLoaded, updateUnavailable, updateAction, updBusy, updReading: reading, updMissed: missed,
    updSize, updDownloadText, updDownloadLabel, updPercent, updCopy, copyUpdate, loadUpdate, checkUpdate, downloadUpdate, setAutomatic };
}
