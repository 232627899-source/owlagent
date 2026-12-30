import { ref } from 'vue';
import { pickFolder } from '../api/kbtask';
import { localAccess } from './deviceAccess';

/** 应用内文件夹选择框（FolderPicker.vue）要的内容。 */
export interface FolderRequest { start: string; note: string; done: (path: string) => void }

/**
 * 选文件夹：先弹系统的选择窗口；弹不出来（没装对话框工具、没有桌面会话），或者人不在那台电脑前，
 * 就改用应用内的选择框。每个面板建一个，把 request 交给 FolderPicker。
 */
export function useFolderChoice(system = pickFolder, atHost = localAccess) {
  const request = ref<FolderRequest | null>(null);
  function inApp(start: string, note: string): Promise<string> {
    request.value?.done('');
    return new Promise(resolve => {
      request.value = { start, note, done: path => { request.value = null; resolve(path); } };
    });
  }
  /** 返回所选文件夹的完整路径，取消时为空。 */
  async function choose(start = ''): Promise<string> {
    if (!atHost) return inApp(start, '');
    let failure = '';
    try {
      const r = await system();
      if (r.path) return r.path;
      if (!r.error) return ''; // 用户在系统窗口里点了取消
      failure = r.error;
    } catch (e) {
      failure = (e as Error).message;
    }
    return inApp(start, '系统的选择窗口没能打开，可以在这里选。' + (failure ? `（${failure}）` : ''));
  }
  return { request, choose };
}
