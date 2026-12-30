/**
 * 管理面板小件原语（2026-08-25 多面板同款归一·同一逻辑只留一处）：
 * 文件大小三档格式化（fmtBytes·原先 ImportExportPanel 与 SkillsPanel 逐字节双头）、
 * 表单对话框取消（closeFormDialog·原先 Channels/Jobs/Mcp/Plugins 四面板逐字节四头）、
 * 选择模式退出与勾选切换（exitSelectMode/toggleSelect·原先 ImportExportPanel 与 SkillsPanel 逐字节双头）、
 * 删除确认骨架（createDelWithConfirm·原先 Channels/Jobs/Mcp/Plugins/Profiles 五面板同款五头·模糊扫描 0.80 互似抓到）。
 * 全部 3~6 行的同款小件，各面板曾各写一份——连同名 refs（showForm/editId/selectMode/selected）都长得一样。
 */
import type { Ref } from 'vue';

/** 文件大小三档人话：<1KB 给 B、<1MB 给 KB（一位小数）、其余 MB（一位小数）。 */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 表单对话框「取消」：收场＝关表单 + 清编辑 id（新增态与编辑态同一条退路）。 */
export function closeFormDialog(showForm: Ref<boolean>, editId: Ref<string | null>): void {
  showForm.value = false;
  editId.value = null;
}

/** 退出选择模式：关开关 + 清空勾选。 */
export function exitSelectMode(selectMode: Ref<boolean>, selected: Set<string>): void {
  selectMode.value = false;
  selected.clear();
}

/** 勾选/取消勾选一条（响应式 Set 原地改即可触发更新）。 */
export function toggleSelect(selected: Set<string>, id: string): void {
  if (selected.has(id)) selected.delete(id);
  else selected.add(id);
}

/** 删除确认骨架：busy 闸 → 跑删除（run 管调 API+应用结果）→ 成功清确认态 → 失败错误上屏 → 收尾放闸。
 *  五个管理面板的 del 曾是同款五份（仅 run 里调哪个 API/结果怎么应用不同·2026-08-25 归一）。 */
export function createDelWithConfirm(
  busy: Ref<boolean>,
  error: Ref<string>,
  confirmDel: Ref<string | null>,
  run: (id: string) => Promise<void>,
) {
  return async function del(id: string): Promise<void> {
    busy.value = true;
    try {
      await run(id);
      confirmDel.value = null;
    } catch (e) {
      error.value = (e as Error).message;
    }
    busy.value = false;
  };
}
