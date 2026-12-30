<script setup lang="ts">
import { ui as uiText } from '../i18n/ui';
/**
 * ★保留理由（T64 定案·2026-09-05·另见 docs/decisions.md §3.2）：
 * 本组件当前在**运行期**无引用——2026-08-21 极简改造把作曲区 ⚡ 位改成「极简模式」开关，
 * 技能快捷选用挪进了技能面板（SkillsPanel @use → selectSkill），已选态经 .skill-strip 芯片条保持可见可取消。
 * 之所以**保留不删**：①下面 500 余行里的一键否决(veto)、多技能连选 ✓、召回可解释理由、整类批量选用
 *   四套交互是技能面板的参考实现，删掉即凭空砍掉一份可用实现（铁律 0：不弱化既有能力）；
 * ②现有 4 条门禁正读**本文件源码**做断言（regression-chat.test.ts 一条、regression-misc.test.ts 三条，
 *   其中一条是反向断言「作曲区不再渲染 SkillQuickMenu」），删文件会让其中 3 条直接读不到文件而红。
 * 重开条件：技能面板补齐等价交互并经真机点验后再评估删除，届时同步改上述 4 条门禁。
 */
import { ref, computed } from 'vue';
import { listSkills, recallSkills, recordSkillUse, setSkillAutoMuted, type Skill, type SkillRecallMatch } from '../api/skills';

/**
 * 技能快捷菜单（模块6 的"一键触发"）：输入框旁的 ⚡ 按钮，点开列出**已启用**技能，
 * 点一条＝**选用该技能**（由父组件 selectSkill 处理：输入框只留用户内容、发送时才连同技能指令一起发）。
 *
 * ★多个技能配合（需求文档 FR2 line157「要不要多个技能配合」）：菜单点选后**不关闭**，可连点几条一起选用；
 *   已选条目末尾标「✓」、再点即取消(toggle)；父组件用 :selected 传进"当前已选 id 集合"。发送时多个技能指令按序合并到本轮内容前。
 *
 * ★召回式注入可见化（需求文档 FR2 / 开发文档 §五）：父组件把"当前输入草稿" draft 传进来；打开菜单时若草稿非空，
 *   就向后端 /api/skills/recall 问"与当前输入相关的技能"，把命中的浮一组到最上面（带可解释理由"为什么触发了它"），
 *   让"自动触发"看得见、可点选——这与对话发送时后端按相关度优先注入技能是同一套口径。
 */
const props = defineProps<{ draft?: string; selected?: string[] }>();
const emit = defineEmits<{
  (e: 'use', skill: Skill): void;
  /** 整类批量选用/取消（用户 2026-07-03「点技能分类批量选择该类下所有技能」）：on=true 选上缺的、false 取消已选的，父组件一次更新、只弹一次提示。 */
  (e: 'use-many', skills: Skill[], on: boolean): void;
  (e: 'manage'): void;
}>();

/** 该技能是否已被选用（FR2「多个技能配合」）：由父组件把"当前已选技能 id 集合"传进来，命中即在条目上标「已选 ✓」。 */
function isSel(id: string): boolean {
  return (props.selected || []).includes(id);
}

/**
 * 按技能分类分组（用户 2026-07-03「按技能分类展开、默认不展开；点分类整类选、点开分类逐个选」）：
 * 保持后端返回的原始顺序，按「首次出现」定分类先后；没填分类的归到「未分类」。分组只影响下面「全部启用技能」这张列表，
 * 上面的「与当前输入相关」召回区仍按相关度平铺、不分组。
 */
const groups = computed(() => {
  const order: string[] = [];
  const map = new Map<string, Skill[]>();
  for (const s of skills.value) {
    const cat = (s.category || '').trim() || uiText('未分类');
    if (!map.has(cat)) {
      map.set(cat, []);
      order.push(cat);
    }
    map.get(cat)!.push(s);
  }
  return order.map((cat) => ({ cat, skills: map.get(cat)! }));
});

/** 展开中的分类名集合（默认空＝全部收起，符合「默认不展开」）。 */
const expandedCats = ref<string[]>([]);
function isExpanded(cat: string): boolean {
  return expandedCats.value.includes(cat);
}
/** 点 ▸ ＝展开/收起该分类，露出其下技能逐个多选。与「整类选用」分开两个点击区，互不误触。 */
function toggleExpand(cat: string): void {
  expandedCats.value = isExpanded(cat) ? expandedCats.value.filter((c) => c !== cat) : [...expandedCats.value, cat];
}

/** 一个分类当前的选中态：none＝一个没选、all＝全选了、some＝选了一部分（用于三态标识与「整类点击」的取/选方向）。 */
function catState(g: { cat: string; skills: Skill[] }): 'none' | 'some' | 'all' {
  const total = g.skills.length;
  if (!total) return 'none';
  const n = g.skills.filter((s) => isSel(s.id)).length;
  return n === 0 ? 'none' : n === total ? 'all' : 'some';
}
function catSelCount(g: { cat: string; skills: Skill[] }): number {
  return g.skills.filter((s) => isSel(s.id)).length;
}
/**
 * 点分类名＝整类批量选用/取消（用户明确要「点技能分类批量选择该类下所有技能」）：
 * 还没全选 → 把整类补全选上；已全选 → 整类一起取消。用量统计只给「这次新选上的」各计一次（诚实、不虚高）。
 */
function toggleCategory(g: { cat: string; skills: Skill[] }): void {
  const on = catState(g) !== 'all';
  if (on) {
    for (const s of g.skills) if (!isSel(s.id)) void recordSkillUse(s.id).catch(() => {});
  }
  emit('use-many', g.skills, on);
}

const open = ref(false);
const loading = ref(false);
const skills = ref<Skill[]>([]);
/** 与当前输入相关（召回命中）：技能本体 + 可解释理由 + 置信度分档（与对话发送时注入口径一致）。 */
const related = ref<Array<{ skill: Skill; reason: string; confidence?: SkillRecallMatch['confidence'] }>>([]);
const btn = ref<HTMLButtonElement | null>(null);
const popStyle = ref<Record<string, string>>({});

/** 置信度分档→中文短标（与 ChatHome 一致）：让"自动触发"既看得见、也知道系统有多确定。 */
function confLabel(c?: string): string {
  return c === 'high' ? uiText('高度相关') : c === 'medium' ? uiText('相关') : c === 'pinned' ? uiText('常驻') : c === 'low' ? uiText('弱相关') : '';
}

async function toggle() {
  if (open.value) {
    open.value = false;
    return;
  }
  const el = btn.value;
  if (el) {
    const r = el.getBoundingClientRect();
    const W = 260;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - W - 8));
    popStyle.value = {
      left: `${Math.round(left)}px`,
      bottom: `${Math.round(window.innerHeight - r.top + 8)}px`,
      width: `${W}px`,
    };
  }
  open.value = true;
  loading.value = true;
  related.value = [];
  try {
    const all = (await listSkills()).skills.filter((s) => s.enabled);
    skills.value = all;
    // 召回：有草稿就问后端"与当前输入相关的技能"，命中项浮到最上面（可解释理由）。空草稿/无命中→不显示相关区。
    const draft = (props.draft || '').trim();
    if (draft) {
      try {
        const byId = new Map(all.map((s) => [s.id, s] as const));
        const matches = (await recallSkills(draft)).matches;
        related.value = matches.flatMap((m) => {
          const skill = byId.get(m.id);
          return skill ? [{ skill, reason: m.reason, confidence: m.confidence }] : [];
        });
      } catch {
        related.value = []; // 召回失败静默：仍能用下面的全部技能列表
      }
    }
  } catch {
    skills.value = []; // 权限关/未登录等 → 静默空，仍可点"管理技能"
  }
  loading.value = false;
}
function pick(s: Skill) {
  // FR2「多个技能配合」：点一条＝选用/取消该技能（父组件按 id toggle）。
  // 只在「选用」（之前未选）时计一次用量；再次点（取消选用）不计，避免 useCount 虚高（诚实用量）。
  const wasSel = isSel(s.id);
  emit('use', s);
  if (!wasSel) void recordSkillUse(s.id).catch(() => {}); // 用量统计 +1（与技能面板"使用"一致；快捷菜单是最常用的触发路径）
  // 不再关闭菜单：保持打开，方便连选多个技能一起配合；点空白处或再按 ⚡ 关闭。
}
/**
 * 一键否决（FR2 line187）：点召回项上的 ✕ ＝"不再自动推荐这个技能"。本地即时移除（反馈即时）、后端落盘；
 * 否决只挡"自动"（仍在下面"全部启用技能"里可手动点选），可在技能面板一键撤销。菜单不关，方便连续否决多个。
 */
async function veto(s: Skill) {
  related.value = related.value.filter((x) => x.skill.id !== s.id);
  try {
    await setSkillAutoMuted(s.id, true);
  } catch {
    /* 失败静默：未真正落盘时，下次打开召回会按后端真实状态自动复现，不致数据错乱 */
  }
}
function manage() {
  emit('manage');
  open.value = false;
}
function close() {
  open.value = false;
}
</script>

<template>
  <button ref="btn" class="sqm-btn" type="button" aria-label="选用技能" title="技能 · 点选启用（可多选几个一起用，发送时连同你的内容一起发给 AI）" @click="toggle">
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M13 2 4 14h6l-1 8 9-12h-6z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  </button>
  <teleport to="body">
    <template v-if="open">
      <div class="sqm-back" @click="close"></div>
      <div class="sqm-pop" :style="popStyle">
        <div v-if="loading" class="sqm-empty">加载中…</div>
        <template v-else>
          <!-- ★召回区：与当前输入相关的技能（自动触发可见化）。空草稿/无命中时不显示。 -->
          <template v-if="related.length">
            <div class="sqm-h sqm-h-hot">⚡ 与当前输入相关</div>
            <ul class="sqm-list">
              <li v-for="r in related" :key="'r-' + r.skill.id">
                <div class="sqm-hot-row">
                  <button class="sqm-item sqm-item-hot" :class="{ 'sqm-on': isSel(r.skill.id) }" type="button" :title="r.reason || r.skill.description || r.skill.name" @click="pick(r.skill)">
                    <span v-if="confLabel(r.confidence)" class="sqm-conf" :class="'conf-' + (r.confidence || 'medium')">{{ confLabel(r.confidence) }}</span>
                    <span class="sqm-name">{{ r.skill.name }}</span>
                    <span v-if="isSel(r.skill.id)" class="sqm-check" title="已选用（点此取消）">✓</span>
                  </button>
                  <button class="sqm-veto" type="button" aria-label="不再推荐" title="不再自动推荐这个技能（仍可手动点选；可在技能面板撤销）" @click.stop="veto(r.skill)">✕</button>
                </div>
                <div v-if="r.reason" class="sqm-reason">{{ r.reason }}</div>
              </li>
            </ul>
            <div class="sqm-divider"></div>
          </template>
          <div class="sqm-h">{{ related.length ? '全部启用技能（可多选）' : '技能 · 点选启用（可多选一起用）' }}</div>
          <!-- 按技能分类分组、默认收起（用户 2026-07-03）：点分类名整类一起选用/取消；点 ▸ 展开逐个多选。每条技能后不再挂分类名。 -->
          <template v-if="skills.length">
            <div class="sqm-hint">点分类名＝整类一起选用／取消；点 ▸ 展开、逐个选</div>
            <ul class="sqm-list">
              <li v-for="g in groups" :key="'g-' + g.cat" class="sqm-group">
                <div class="sqm-cat-head" :class="{ 'sqm-cat-all': catState(g) === 'all', 'sqm-cat-some': catState(g) === 'some' }">
                  <button
                    class="sqm-chev"
                    type="button"
                    :aria-label="'逐个选择' + g.cat" :title="isExpanded(g.cat) ? '收起' : '展开：逐个选这一类里的技能'"
                    :aria-expanded="isExpanded(g.cat)"
                    @click.stop="toggleExpand(g.cat)"
                  >
                    <span class="sqm-chev-i" :class="{ 'is-open': isExpanded(g.cat) }">▸</span>
                  </button>
                  <button
                    class="sqm-cat-btn"
                    type="button"
                    :title="catState(g) === 'all' ? '点此取消这一类的全部技能' : '点此把这一类技能全部一起选用'"
                    @click="toggleCategory(g)"
                  >
                    <span class="sqm-cat-name">{{ g.cat }}</span>
                    <span class="sqm-cat-count">{{ catSelCount(g) }}/{{ g.skills.length }}</span>
                    <span class="sqm-cat-mark" :class="'mark-' + catState(g)" aria-hidden="true">
                      <template v-if="catState(g) === 'all'">✓</template>
                      <template v-else-if="catState(g) === 'some'">–</template>
                    </span>
                  </button>
                </div>
                <ul v-if="isExpanded(g.cat)" class="sqm-sublist">
                  <li v-for="s in g.skills" :key="s.id">
                    <button class="sqm-item sqm-subitem" :class="{ 'sqm-on': isSel(s.id) }" type="button" :title="s.description || s.name" @click="pick(s)">
                      <span class="sqm-name">{{ s.name }}</span>
                      <span v-if="isSel(s.id)" class="sqm-check" title="已选用（点此取消）">✓</span>
                    </button>
                  </li>
                </ul>
              </li>
            </ul>
          </template>
          <div v-else class="sqm-empty">还没有启用的技能</div>
        </template>
        <button class="sqm-manage" type="button" @click="manage">＋ 管理技能…</button>
      </div>
    </template>
  </teleport>
</template>

<style scoped>
.sqm-btn {
  flex-shrink: 0;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  border: 0;
  background: transparent;
  color: var(--fg-dim);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}
.sqm-btn:hover {
  color: var(--fg);
  background: var(--chip-bg);
}
.sqm-back {
  position: fixed;
  inset: 0;
  z-index: 60;
}
.sqm-pop {
  position: fixed;
  z-index: 61;
  max-height: 50vh;
  overflow-y: auto;
  padding: 6px;
  border-radius: var(--menu-radius);
  /* 菜单常浮在对话里的深色图片上方：底色要够实，字才看得清，又留一点透（用户 2026-06-28）。 */
  background: var(--material);
  -webkit-backdrop-filter: var(--material-blur);
  backdrop-filter: var(--material-blur);
  box-shadow: var(--menu-shadow);
}
.sqm-h {
  font-size: 12px;
  font-weight: 600;
  color: var(--fg-dim);
  padding: 5px 10px 6px;
}
.sqm-h-hot {
  color: var(--action-ink);
}
/* 分组交互一句话提示（点分类整类选 / 点 ▸ 展开逐个选），压在分组列表上方、低调不喧宾夺主。 */
.sqm-hint {
  font-size: 12px;
  color: var(--fg-dim);
  padding: 0 10px 6px;
  line-height: 1.4;
}
.sqm-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
}
.sqm-item {
  width: 100%;
  min-height: 32px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 10px;
  border: none;
  background: transparent;
  border-radius: 7px;
  color: var(--fg);
  font-size: 13.5px;
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}
/* 已选用（FR2 多个技能配合）：选中条目浅蓝底 + 末尾 ✓，便于"连选几个一起用"时一眼看出已选了哪些。 */
.sqm-item.sqm-on {
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
}
.sqm-check {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 600;
  color: var(--action-ink);
}
/* 指到哪行哪行变蓝底白字，行里的标签、勾、计数一起变白。 */
.sqm-pop :is(.sqm-item, .sqm-cat-btn):is(:hover, :focus-visible) {
  background: var(--primary-fill);
  outline: 2px solid transparent; /* 高对比度模式会抹掉蓝底，由它画出停在哪一行 */
  outline-offset: -2px;
}
.sqm-pop :is(.sqm-item, .sqm-cat-btn):is(:hover, :focus-visible),
.sqm-pop :is(.sqm-item, .sqm-cat-btn):is(:hover, :focus-visible) :is(.sqm-check, .sqm-conf, .sqm-cat-count) { color: #fff; }
.sqm-pop .sqm-item:is(:hover, :focus-visible) .sqm-conf { background: var(--primary-hover); }
.sqm-hot-row {
  display: flex;
  align-items: stretch;
  gap: 2px;
}
.sqm-hot-row .sqm-item {
  flex: 1 1 auto;
  min-width: 0;
}
.sqm-veto {
  flex: 0 0 auto;
  width: 28px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  border-radius: 7px;
  cursor: pointer;
  font-size: 12px;
  line-height: 1;
}
.sqm-veto:hover {
  background: color-mix(in srgb, var(--danger) 10%, transparent);
  color: var(--danger);
}
.sqm-reason {
  font-size: 12px;
  color: var(--fg-dim);
  padding: 0 10px 2px 10px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sqm-divider {
  height: 1px;
  margin: 5px 10px;
  background: var(--line-soft);
}
.sqm-conf {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 500;
  padding: 1px 7px;
  border-radius: 999px;
  color: var(--action-ink);
  background: var(--chip-bg);
}
.sqm-conf.conf-high {
  background: color-mix(in srgb, var(--primary-fill) 13%, transparent);
}
.sqm-conf.conf-pinned,
.sqm-conf.conf-low {
  color: var(--fg-dim);
}
.sqm-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 已选用的行是浅蓝底，标签垫成实底，字才看得清。 */
.sqm-on .sqm-conf { background: var(--dialog-surface); }
/* —— 技能分类分组（用户 2026-07-03）：分类头一行分两个点击区（▸ 展开逐个选 / 分类名整类选），下面是可收放的技能子列表 —— */
.sqm-group {
  display: flex;
  flex-direction: column;
}
.sqm-cat-head {
  display: flex;
  align-items: stretch;
  gap: 2px;
  border-radius: 7px;
}
/* 整类全选了 → 分类头浅高亮，一眼看出这一类都在用；选了一部分则不加底色，靠右侧「–」标识提示。 */
.sqm-cat-head.sqm-cat-all {
  background: color-mix(in srgb, var(--primary-fill) 12%, transparent);
}
.sqm-chev {
  flex: 0 0 auto;
  width: 28px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--fg-dim);
  border-radius: 7px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}
.sqm-chev:hover {
  background: var(--chip-bg);
  color: var(--fg);
}
.sqm-chev-i {
  display: inline-block;
  font-size: 12px;
  line-height: 1;
  transition: transform 0.18s ease;
}
.sqm-chev-i.is-open {
  transform: rotate(90deg);
}
.sqm-cat-btn {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 32px;
  padding: 5px 10px;
  border: none;
  background: transparent;
  border-radius: 7px;
  color: var(--fg);
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  text-align: left;
}
.sqm-cat-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sqm-cat-count {
  flex: 0 0 auto;
  font-size: 12px;
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  color: var(--fg-dim);
}
.sqm-cat-mark {
  flex: 0 0 auto;
  width: 18px;
  height: 18px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  border: 1.5px solid color-mix(in srgb, var(--fg) 30%, transparent);
  color: transparent;
}
.sqm-cat-mark.mark-all {
  border-color: transparent;
  background: var(--primary-fill);
  color: #fff;
}
.sqm-cat-mark.mark-some {
  border-color: var(--accent);
  color: var(--accent);
}
.sqm-cat-btn:is(:hover, :focus-visible) .sqm-cat-mark { border-color: #fff; }
.sqm-cat-btn:is(:hover, :focus-visible) .mark-some { color: #fff; }
/* 展开后的技能子列表：左侧缩进对齐分类名、逐条可多选。 */
.sqm-sublist {
  list-style: none;
  margin: 2px 0;
  padding: 0 0 0 22px;
  display: flex;
  flex-direction: column;
}
.sqm-subitem {
  font-size: 13px;
}
.sqm-empty {
  color: var(--fg-dim);
  font-size: 13px;
  text-align: center;
  padding: 14px 0;
}
.sqm-manage {
  width: 100%;
  min-height: 32px;
  margin-top: 6px;
  padding: 5px 10px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--action-ink);
  font-size: 13px;
  font-family: inherit;
  cursor: pointer;
}
.sqm-manage:is(:hover, :focus-visible) {
  color: #fff;
  background: var(--primary-fill);
  outline: 2px solid transparent; /* 高对比度模式会抹掉蓝底，由它画出停在哪一行 */
  outline-offset: -2px;
}
@media (hover: none) {
  .sqm-item, .sqm-cat-btn, .sqm-manage { min-height: 44px; }
  .sqm-veto, .sqm-chev { width: 40px; }
}
</style>
