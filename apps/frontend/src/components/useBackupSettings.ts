import { ui } from '../i18n/ui';
import { computed, ref, type Ref } from 'vue';
import {
  getBackupStatus, listBackupFiles, saveBackupSettings, runBackupNow, keepNewestBackupOnly,
  deleteBackupFiles, repairBackupFile, setBackupPassphrase, clearBackupPassphrase,
  type BackupFile, type BackupStatus,
} from '../api/admin';
import { backupTotal, badgeClass, daysAgoOf, deleteConfirmText, isOverdue, lastBackupText, sizeText } from '../utils/backupfmt';
import { serviceHost } from '../utils/deviceAccess';

type BackupAction = 'load' | 'schedule' | 'directory' | 'run' | 'password' | 'files';
type ScheduleField = 'hour' | 'minute' | 'keep' | 'overdueDays';

export function useBackupSettings(isAdmin: Readonly<Ref<boolean>>, hostInSentence: Readonly<Ref<string>>) {
  const bk = ref<BackupStatus | null>(null);
  const bkFiles = ref<BackupFile[]>([]);
  const backupIssue = ref('');
  const action = ref<BackupAction>();
  const bkBusy = computed(() => !!action.value);
  const feedback = ref<{ area: BackupAction; text: string; failed: boolean }>();
  const bkPass1 = ref('');
  const bkPass2 = ref('');
  const dirDraft = ref<string | null>(null);
  const bkDir = computed({
    get: () => dirDraft.value ?? bk.value?.targetDir ?? '',
    set: (value: string) => {
      dirDraft.value = value === bk.value?.targetDir ? null : value;
      if (feedback.value?.area === 'directory') feedback.value = undefined;
    },
  });
  const dirDirty = computed(() => dirDraft.value !== null);
  function resetDir() { bkDir.value = bk.value?.targetDir ?? ''; }

  const days = computed(() => bk.value ? daysAgoOf(bk.value.lastPackedAt) : null);
  const enabled = computed(() => !!bk.value?.enabled);
  const bkOverdue = computed(() => isOverdue(days.value, bk.value?.overdueDays, enabled.value));
  const bkBadge = computed(() => badgeClass(days.value, bk.value?.overdueDays, enabled.value));
  const bkText = computed(() => lastBackupText(days.value, enabled.value));
  const bkTotal = computed(() => backupTotal(bkFiles.value));

  // 先核对状态，再核对文件列表所属目录。两个请求之间可能有其他窗口更改配置。
  async function refresh() {
    try {
      const status = await getBackupStatus();
      if (typeof status?.enabled !== 'boolean' || !status.targetDir?.trim()) throw new Error();
      bk.value = status;
      if (dirDraft.value === status.targetDir) dirDraft.value = null;
    } catch {
      bk.value = null;
      bkFiles.value = [];
      backupIssue.value = ui('暂时无法读取备份设置。');
      return;
    }
    try {
      const { dir, files } = await listBackupFiles();
      if (!Array.isArray(files) || files.some(f => typeof f?.name !== 'string' || !Number.isFinite(f.size))) throw new Error();
      if (dir !== bk.value.targetDir) {
        bkFiles.value = [];
        backupIssue.value = ui('备份目录已更改，请重新读取文件列表。');
        return;
      }
      bkFiles.value = files;
      backupIssue.value = '';
    } catch {
      bkFiles.value = [];
      backupIssue.value = ui('暂时无法读取备份文件列表。');
    }
  }

  async function loadBackup() {
    if (!isAdmin.value || bkBusy.value) return;
    action.value = 'load';
    try { await refresh(); } finally { action.value = undefined; }
  }

  // 同一时间只提交一个变更，连同回读一起完成。成功提示只在接口明确确认后显示。
  async function submit(area: BackupAction, write: (dir: string) => Promise<string>) {
    if (!isAdmin.value || !bk.value || bkBusy.value) return;
    if (dirDirty.value && (area === 'run' || area === 'files')) return;
    action.value = area;
    feedback.value = undefined;
    try {
      const text = await write(bk.value.targetDir);
      feedback.value = { area, text, failed: false };
    } catch (err) {
      feedback.value = { area, text: (err as Error)?.message || ui('操作未完成，请重试。'), failed: true };
    } finally {
      try { await refresh(); } finally { action.value = undefined; }
    }
  }

  function saveSchedule(field: ScheduleField | 'enabled' | 'single', element: EventTarget | null) {
    if (!(element instanceof HTMLInputElement) || !bk.value) return;
    const isToggle = field === 'enabled' || field === 'single';
    const value = isToggle ? element.checked : element.valueAsNumber;
    const valid = isToggle || (element.validity.valid && Number.isInteger(value));
    // 恢复上次确认值，防止网络失败后原生复选框仍显示为开启。
    if (isToggle) element.checked = !!bk.value[field];
    else element.value = String(bk.value[field]);
    if (!valid) {
      feedback.value = { area: 'schedule', text: ui('请输入 {0} 到 {1} 之间的整数。', [element.min, element.max]), failed: true };
      return;
    }
    if (field === 'single' && value) {
      if (dirDirty.value || backupIssue.value) return;
      if (!window.confirm(ui('开启“仅留最新一份”后，将立即清理{0}以下目录中本实例的旧备份和代码快照，每类只保留最新一份。“立即备份”生成的也会清理，“一键备份”下载的文件不受影响。\n\n{1}\n\n删除后无法恢复。确定开启吗？', [hostInSentence.value, bk.value.targetDir]))) return;
    }
    return submit('schedule', async dir => {
      const saved = await saveBackupSettings({ [field]: value }, dir);
      if (!saved.ok || saved.settings?.[field] !== value || saved.settings.targetDir !== dir) {
        throw new Error(field === 'single' && value ? ui('未确认开启“仅留最新一份”，未发起清理。') : ui('未确认保存，请核对备份设置。'));
      }
      if (field === 'enabled') return value ? ui('已开启每天备份。') : ui('已关闭每天备份。');
      if (field === 'hour' || field === 'minute') return ui('已保存备份时间。');
      if (field === 'keep') return ui('已保存保留份数。');
      if (field === 'overdueDays') return ui('已保存提醒天数。');
      if (!value) return ui('已关闭“仅留最新一份”。');
      const confirmed = await getBackupStatus();
      if (confirmed.single !== true || confirmed.targetDir !== dir) {
        throw new Error(ui('备份设置已变更，未发起清理。请核对目录和保留策略。'));
      }
      const result = await keepNewestBackupOnly(dir);
      if (!result.ok || !Array.isArray(result.deleted)) throw new Error(ui('已开启保留策略，未能确认清理结果。'));
      return result.deleted.length ? ui('已清理 {0} 个旧备份，释放 {1}。', [result.deleted.length, sizeText(result.freedBytes)]) : result.note || ui('已开启“仅留最新一份”。');
    });
  }

  function saveDir() {
    const targetDir = bkDir.value.trim();
    if (!targetDir || !dirDirty.value) return;
    return submit('directory', async dir => {
      const saved = await saveBackupSettings({ targetDir }, dir);
      if (!saved.ok || !saved.settings?.targetDir || (saved.settings.targetDir !== targetDir && !saved.note)) {
        throw new Error(ui('未能确认保存目录，请核对生效位置。'));
      }
      if (bkDir.value.trim() === targetDir) dirDraft.value = null;
      return saved.note || ui('备份目录已保存。');
    });
  }

  function runNow() {
    return submit('run', async dir => {
      const result = await runBackupNow(dir);
      if (!result.ok || !result.file || result.skipped) throw new Error(result.error || ui('未生成新备份，请检查运行状态。'));
      const message = ui('已备份到 {0}（{1} 个文件，{2}）', [result.file, result.fileCount ?? 0, sizeText(result.bytes ?? 0)]);
        return result.rotated?.length ? ui('{0}，已按保留策略清理 {1} 份旧备份。', [message, result.rotated.length]) : ui('{0}。', [message]);
    });
  }

  function savePassphrase() {
    if (!bkPass1.value || bkPass1.value !== bkPass2.value) {
      feedback.value = { area: 'password', text: ui('两次输入的口令不一致。'), failed: true };
      return;
    }
    return submit('password', async () => {
      const saved = await setBackupPassphrase(bkPass1.value);
      if (!saved.ok || saved.keyProtection !== 'sealed') throw new Error(ui('未能确认口令是否生效。'));
      bkPass1.value = '';
      bkPass2.value = '';
      return ui('备份密钥已加密。请记住口令，忘记后无法恢复这些密钥。');
    });
  }

  function removePassphrase() {
    if (!window.confirm(ui('清除口令后，新备份将包含明文解密密钥。拿到备份文件的人可以解密模型和通道密钥。确定清除吗？'))) return;
    return submit('password', async () => {
      const saved = await clearBackupPassphrase();
      if (!saved.ok || saved.keyProtection !== 'plain') throw new Error(ui('未能确认是否清除口令。'));
      return ui('口令已清除。新备份将包含明文解密密钥。');
    });
  }

  function repairFile(file: BackupFile) {
    return submit('files', async dir => {
      const result = await repairBackupFile(file.name, dir);
      if (!result.ok) throw new Error(result.note || ui('修复失败，请重试。'));
      return file.name + ' ' + (result.note || ui('已处理。'));
    });
  }

  function deleteFile(file: BackupFile) {
    if (!bk.value || dirDirty.value || !window.confirm(deleteConfirmText(file, bkFiles.value) + '\n\n' + ui(serviceHost) + ' · ' + bk.value.targetDir)) return;
    return submit('files', async dir => {
      const result = await deleteBackupFiles([file.name], dir);
      if (!result.ok || !result.deleted?.some(item => item.name === file.name)) {
        throw new Error(result.rejected?.[0]?.reason || ui('未能确认删除结果。'));
      }
      return ui('已删除 {0}，释放 {1}。', [file.name, sizeText(result.freedBytes)]);
    });
  }

  return {
    bk, bkFiles, bkDir, bkBusy, dirDirty, action, feedback, backupIssue, bkBadge, bkText, bkOverdue, bkTotal,
    bkPass1, bkPass2, loadBackup, saveSchedule, saveDir, resetDir, runNow, savePassphrase, removePassphrase,
    repairFile, deleteFile,
  };
}
