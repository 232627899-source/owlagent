// 每个挂载实例只管理进入页面时的账号。写入失败的变更暂存在当前页，恢复保存时与其他标签页的新内容合并。
import { ref, shallowRef, type Ref } from 'vue';
import { isEmptyDraft, MAX_DRAFTS, normalizeDraft, parseDraftMap, sameDraftPayload, setDraftIn, getDraftIn, type DraftPayload } from './drafts';

export function useDraftManagement(
  input: Ref<string>,
  attachments: Ref<Array<{ name: string; mime: string; kind: string; mediaUrl?: string; text?: string; durationSec?: number }>>,
  currentId: Ref<string>,
  getUsername: () => string,  // 注入用户名获取（可测·不直接依赖 auth store）
  isListedConv: (id: string) => boolean,  // 注入「这条是不是已在列表里的真对话」（查会话列表·全新空对话→false）
) {
  const owner = getUsername();
  const DRAFT_KEY = (): string => 'owlagent-draft:' + (owner || 'default');
  const NEWDRAFT_KEY = (): string => 'owlagent-newdraft:' + (owner || 'default');
  const draftMap = shallowRef<Record<string, DraftPayload>>({});
  // base 是本页开始编辑时看到的版本。暂存期间不能用本页输入替代这个参照。
  type Pending = { base: DraftPayload; draft: DraftPayload };
  const unsaved = new Map<string, Pending>();
  let unsavedNew: Pending | undefined;
  let stored: Record<string, DraftPayload> = {};
  // 记住本页真正打开或写过的内容。侧栏读到的更新不能当成本页编辑过的草稿。
  const opened = new Map<string, DraftPayload>();
  function remember(id: string, draft: DraftPayload) {
    opened.delete(id);
    opened.set(id, draft);
    if (opened.size > MAX_DRAFTS) opened.delete(opened.keys().next().value!);
  }
  let openedNew: DraftPayload = {};
  let readable = true;
  const draftSaveFailed = ref(false);

  function updateStatus() {
    draftSaveFailed.value = unsaved.size > 0 || !!unsavedNew;
  }

  function conflicts({ base, draft }: Pending, saved: DraftPayload) {
    return !sameDraftPayload(base, saved) && !sameDraftPayload(draft, saved);
  }

  function mergeDrafts() {
    let map = stored;
    for (const [id, { draft }] of unsaved) map = setDraftIn(map, id, draft);
    draftMap.value = map;
    updateStatus();
    return map;
  }

  /** 读取失败时保留内存版本，避免把未知的存储内容当成空表覆盖。 */
  function readDraftMap(): Record<string, DraftPayload> {
    if (owner !== getUsername()) return {};
    try {
      stored = parseDraftMap(localStorage.getItem(DRAFT_KEY()));
      readable = true;
    } catch {
      readable = false;
      return draftMap.value;
    }
    // 之前删除失败的旧稿不能遮住新写入的内容。
    for (const [id, pending] of unsaved) {
      if (isEmptyDraft(pending.draft) && conflicts(pending, getDraftIn(stored, id))) unsaved.delete(id);
    }
    return mergeDrafts();
  }

  /** 当前输入区快照（只存小字段·绝不存大文件 base64）。 */
  const currentDraftPayload = (): DraftPayload => {
    const atts = (attachments.value || [])
      .filter((a) => (a.kind === 'media' && a.mediaUrl) || (a.kind === 'text' && a.text))
      .map((a) => ({ name: a.name, mime: a.mime, kind: a.kind, mediaUrl: a.mediaUrl, text: a.text, durationSec: a.durationSec }));
    return { input: input.value, atts };
  };

  function writeDraftMap(next: Record<string, DraftPayload>): void {
    if (owner !== getUsername()) return;
    const previous = draftMap.value;
    for (const id of new Set([...Object.keys(previous), ...Object.keys(next)])) {
      if (previous[id] === next[id]) continue;
      const draft = getDraftIn(next, id);
      const openedHere = id === currentId.value ? opened.get(id) : undefined;
      const base = unsaved.get(id)?.base ?? openedHere ?? getDraftIn(stored, id);
      unsaved.set(id, { base, draft });
      if (id === currentId.value) remember(id, draft);
    }
    // 逐条合并。只保存无冲突的条目，另一页更新过的条目在本页继续单独编辑。
    let saving = stored;
    const applied: string[] = [];
    if (readable) {
      for (const [id, pending] of unsaved) {
        if (conflicts(pending, getDraftIn(stored, id))) {
          if (isEmptyDraft(pending.draft)) unsaved.delete(id);
          continue;
        }
        saving = setDraftIn(saving, id, pending.draft);
        applied.push(id);
      }
    }
    try {
      if (applied.length) {
        if (Object.keys(saving).length) localStorage.setItem(DRAFT_KEY(), JSON.stringify(saving));
        else localStorage.removeItem(DRAFT_KEY());
        stored = saving;
        for (const id of applied) unsaved.delete(id);
      }
    } catch { /* 存储已满，保留本次编辑和待删除的条目。 */ }
    mergeDrafts();
  }

  function readStoredNew(): DraftPayload | undefined {
    let raw: string | null;
    try { raw = localStorage.getItem(NEWDRAFT_KEY()); } catch { return undefined; }
    try { return raw ? normalizeDraft(JSON.parse(raw)) : {}; } catch { return {}; }
  }

  function readPendingNewDraft(): DraftPayload {
    if (owner !== getUsername()) return {};
    const saved = readStoredNew();
    if (unsavedNew && isEmptyDraft(unsavedNew.draft) && saved && conflicts(unsavedNew, saved)) {
      unsavedNew = undefined;
      updateStatus();
    }
    return unsavedNew?.draft ?? saved ?? {};
  }

  function writePendingNewDraft(d: DraftPayload): void {
    if (owner !== getUsername()) return;
    const saved = readStoredNew();
    const pending = { base: unsavedNew?.base ?? openedNew, draft: d };
    openedNew = isEmptyDraft(d) ? {} : d;
    if (!saved || conflicts(pending, saved)) {
      // 清空本页时只放弃本页的暂存，其他标签页刚存的版本保留。
      unsavedNew = saved && isEmptyDraft(d) ? undefined : pending;
      updateStatus();
      return;
    }
    try {
      if (isEmptyDraft(d)) localStorage.removeItem(NEWDRAFT_KEY());
      else localStorage.setItem(NEWDRAFT_KEY(), JSON.stringify({ input: d.input, atts: d.atts }));
      unsavedNew = undefined;
    } catch {
      unsavedNew = pending;
    }
    updateStatus();
  }

  function persistDraft(): void {
    const draft = currentDraftPayload();
    if (isEmptyDraft(draft)) return clearDraft();
    if (!isListedConv(currentId.value)) {
      writePendingNewDraft(draft);
      return;
    }
    const map = readDraftMap();
    writeDraftMap(setDraftIn(map, currentId.value, draft));
  }

  function clearDraft(): void {
    if (!isListedConv(currentId.value)) {
      writePendingNewDraft({});
      return;
    }
    const map = readDraftMap();
    const expected = opened.get(currentId.value) || {};
    if (!sameDraftPayload(getDraftIn(map, currentId.value), expected)) return;
    writeDraftMap(setDraftIn(map, currentId.value, {}));
  }

  function loadDraftInto(convId: string, fill: (d: DraftPayload) => void): void {
    const d = isListedConv(convId) ? getDraftIn(readDraftMap(), convId) : readPendingNewDraft();
    if (isListedConv(convId)) remember(convId, d);
    else openedNew = d;
    fill(d);
  }

  function retryDraftSave() {
    if (owner !== getUsername()) return 'failed';
    if (unsaved.size) writeDraftMap(readDraftMap());
    if (unsavedNew) writePendingNewDraft(unsavedNew.draft);
    if (!draftSaveFailed.value) return 'saved';
    if (readable) {
      for (const [id, pending] of unsaved) {
        if (conflicts(pending, getDraftIn(stored, id))) return 'conflict';
      }
    }
    const saved = unsavedNew && readStoredNew();
    return saved && unsavedNew && conflicts(unsavedNew, saved) ? 'conflict' : 'failed';
  }

  return { draftMap, draftSaveFailed, retryDraftSave, currentDraftPayload, readDraftMap, writeDraftMap, readPendingNewDraft, writePendingNewDraft, persistDraft, clearDraft, loadDraftInto, DRAFT_KEY, NEWDRAFT_KEY };
}
