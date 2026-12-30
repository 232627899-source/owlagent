<script setup lang="ts">
// T53（2026-09-03）从 SkillsPanel.vue 拆出：「技能自动触发」设置分页（开关/匹配方式/灵敏度 + 试触发/自动调用记录/错例考题）。
// 模板与样式逐字节迁入；状态机在父级三台控制器（useSkillSelfCheck 等），经 inject 取用。
import { inject } from 'vue';
import { onEnter } from '../../utils/panelStack'; // 回车提交守卫（输入法上屏的回车不提交·与主输入框同一份）
import { SKILL_SETTINGS_PANE_CTX } from './ctx';
const {
  tab, atEnabled, atMinScore, atMethod, atBusy, AT_PRESETS, AT_METHODS, onToggleAuto, setSens, setMethod,
  tryOpen, tryText, tryBusy, tryDone, tryMatches, tryNearMisses, tryMutedHits, tryDisabledHits,
  tryThreshold, tryNote, tryError, toggleTry, runTry, muteFromTry, unmuteFromTry, enableFromTry, saveTryAsExam,
  auditOpen, auditBusy, auditEntries, toggleAudit, loadAudit, auditConfLabel, effect, auditOutcome,
  examOpen, examBusy, examRan, examCases, examPassN, examFailN, toggleExam, runExam, delExam,
  fmtTime,
} = inject(SKILL_SETTINGS_PANE_CTX)!;
</script>

<template>
        <div v-show="tab === 'settings'">
        <!-- 自动触发·可控（FR2「默认按角色开、灵敏度可调、可按角色关闭」）：总开关 + 工具按钮（试触发/记录/考题）。技能匹配方式与灵敏度各自单独成排在下方。 -->
        <div class="at-bar">
          <label class="at-toggle" title="开启后，你在对话输入框打字时会自动把与内容相关的技能浮出来推荐（并说明「为什么」）；关掉就不再自动推荐，仍可手动点选。按当前角色生效。">
            <input type="checkbox" :checked="atEnabled" :disabled="atBusy" @change="onToggleAuto" />
            <span>自动推荐相关技能</span>
          </label>
          <span v-if="!atEnabled" class="at-off-tip">已关闭：不再自动推荐，仍可手动点选技能</span>
          <span class="at-bar-sp"></span>
          <button type="button" class="mini" :class="{ on: tryOpen }" title="就地输入一句话，看它在「当前角色＋当前灵敏度」下会自动触发哪些技能、为什么命中——不必跑去对话里真发一条试。用的就是真注入同一套召回口径。" @click="toggleTry">
            试触发
          </button>
          <button type="button" class="mini" :class="{ on: auditOpen }" title="回看每一轮对话里系统自动帮你应用了哪些技能（含为什么、有多确定）——可解释、可观测、可审计" @click="toggleAudit">
            自动调用记录
          </button>
          <button type="button" class="mini" :class="{ on: examOpen }" title="把踩过的「乱命中的话」记成考题，每次改了技能/调了灵敏度，一键回归自检看有没有回潮（重蹈覆辙）——防乱命中专用。" @click="toggleExam">
            错例考题
          </button>
        </div>

        <!-- 技能匹配方式（第一排·先选「用什么方式匹配」）：关键词→向量大模型→对话大模型，准确度由低到高、速度由快到慢。三种都真的在跑，出厂默认对话大模型（最准·用户2026-07-08）。 -->
        <div v-if="atEnabled" class="at-method-bar">
          <span class="at-sens-lbl">技能匹配方式</span>
          <div class="at-seg">
            <button v-for="m in AT_METHODS" :key="m.v" type="button" class="at-chip" :class="{ on: atMethod === m.v }" :disabled="atBusy" :title="$ui(m.tip)" @click="setMethod(m.v)">{{ $ui(m.label) }}</button>
          </div>
          <span class="at-method-note">准确度由低到高、速度由快到慢</span>
        </div>

        <!-- 灵敏度（在「技能匹配方式」下方·三种方式都生效）：阈值越高越只认强相关。向量/对话大模型的相关度也折算到与关键词同一档刻度，故关键词/向量/对话大模型三种匹配方式都按这一档灵敏度过滤。 -->
        <div v-if="atEnabled" class="at-method-bar">
          <span class="at-sens-lbl">灵敏度</span>
          <div class="at-seg">
            <button v-for="p in AT_PRESETS" :key="p.v" type="button" class="at-chip" :class="{ on: atMinScore === p.v }" :disabled="atBusy" :title="p.tip" @click="setSens(p.v)">{{ p.label }}</button>
          </div>
          <span class="at-method-note">关键词 / 向量 / 对话大模型 三种方式都按这档过滤</span>
        </div>

        <!-- 试触发·就地自检（FR2 验收「不相关时不乱触发」可自助验证 / 开发文档 §五「为什么调用了它·输出置信度与一句话理由」）：
             就地输入一句话，看它在「当前角色 ＋ 当前灵敏度」下会自动触发哪些技能、各多确定、为什么命中，不必跑去对话里真发一条试。
             复用真注入（renderBlock）同一套召回口径，所以「这里命中谁」＝「对话里真会被自动应用谁」；改完灵敏度回来再试一次即可直观看效果。 -->
        <div v-if="tryOpen" class="tryfire">
          <div class="tryfire-h">试触发 · 看这句话会自动命中哪些技能</div>
          <!-- 诚实分支：自动推荐总开关关掉时，任何话都不会自动触发——别让试触发误显「不命中」让人以为是技能不灵 -->
          <div v-if="!atEnabled" class="tryfire-off">「自动推荐相关技能」当前已关闭——这种状态下任何话都不会自动触发技能（你仍可在对话的快捷菜单里手动点选）。想验证自动触发效果，请先在上方打开这个开关。</div>
          <template v-else>
            <p class="tryfire-tip">用的就是对话里真正注入时的同一套召回口径，还会带上你当前选的灵敏度——所以「这里命中谁」＝「对话里真会被自动应用谁」。改完灵敏度回来再试一次，就能直观看到效果。只算不发、不会真发消息。</p>
            <div class="tryfire-row">
              <input v-model="tryText" class="tryfire-in" type="text" maxlength="500" placeholder="输入一句话，看它会自动触发哪些技能…" @keydown.enter="onEnter($event, runTry)" />
              <button type="button" class="mini ok" :disabled="tryBusy || !tryText.trim()" @click="runTry">{{ tryBusy ? '试触发中…' : '试触发' }}</button>
            </div>
            <!-- 就地否决后的一句话回执（被否决技能已从下方结果消失）：眼见为实 -->
            <div v-if="tryNote" class="tryfire-note">{{ tryNote }}</div>
            <!-- 诚实失败分支：召回请求本身没跑成功（网络/权限/服务端）时，明说「没测成、请重试」，绝不退化成下面那条绿色「✓ 不命中」假装成功 -->
            <div v-if="tryError" class="tryfire-err">试触发没跑成功（{{ tryError }}）——可能是网络或权限问题，请重试。这不代表「不命中」，只是这次没测成。</div>
            <!-- 一个都没命中：诚实区分「彻底不相关」与「有技能差一点就触发」——后者不再死在"不命中"，引导去下方诊断（FR2 描述即触发的可调试性）。!tryError 守门：请求失败时不显这条绿色成功态 -->
            <div v-if="tryDone && !tryError && !tryMatches.length && !tryNearMisses.length && !tryMutedHits.length && !tryDisabledHits.length" class="tryfire-none">这句话不会自动触发任何技能 ✓（当前不会乱触发——确实不命中）</div>
            <div v-else-if="tryDone && !tryMatches.length && tryNearMisses.length" class="tryfire-none">没有技能达到触发线、这轮不会自动触发 ✓——不过下面有 {{ tryNearMisses.length }} 个「差一点就触发」，需要它的话调低灵敏度或补个触发词就会用上。</div>
            <template v-else-if="tryMatches.length">
              <div class="tryfire-h2">会自动触发 {{ tryMatches.length }} 个技能（按当前灵敏度）——发现乱命中的，点右侧「否决」即可当场拦掉</div>
              <ul class="tryfire-list">
                <li v-for="m in tryMatches" :key="m.id" class="tryfire-item">
                  <span class="audit-chip" :class="'conf-' + (m.confidence || 'medium')" :title="(auditConfLabel(m.confidence) ? '置信度：' + auditConfLabel(m.confidence) + '。' : '') + (m.reason ? '为什么命中：' + m.reason : m.name)">
                    <span v-if="auditConfLabel(m.confidence)" class="audit-conf">{{ auditConfLabel(m.confidence) }}</span>{{ m.name }}
                  </span>
                  <span v-if="m.reason" class="tryfire-why">{{ m.reason }}</span>
                  <button type="button" class="tryfire-mute" :disabled="tryBusy" :title="'否决「' + m.name + '」的自动触发：以后不会再自动用上它（仍可在快捷菜单手动点选；到技能卡可撤销）。点完立即重试给你看它消失。'" @click="muteFromTry(m)">否决</button>
                </li>
              </ul>
            </template>
            <!-- 「被你设为『不自动推荐』、所以这轮没用上」（修『试触发里命中技能凭空消失』的盲区）：被一键否决的技能既不进命中、
                 也不进差一点，会在试触发里凭空消失、毫无解释（用户的『试触发形同虚设』正源于此）。如实摆出来，并给「恢复自动推荐」的去处。 -->
            <div v-if="tryDone && tryMutedHits.length" class="tryfire-muted">
              <div class="tryfire-h2 muted">被你设为「不自动推荐」、所以这轮没用上 · {{ tryMutedHits.length }} 个（本来就匹配，点「恢复自动推荐」即可启用）</div>
              <ul class="tryfire-list">
                <li v-for="m in tryMutedHits" :key="m.id" class="tryfire-item muted">
                  <span class="audit-chip" :class="'conf-' + (m.confidence || 'medium')" :title="(m.reason ? '为什么相关：' + m.reason + '。' : '') + (m.score >= tryThreshold ? '相关度 ' + m.score + '（已过触发线，本会自动用上）' : '相关度 ' + m.score + '，需 ≥ ' + tryThreshold)">{{ m.name }}</span>
                  <span class="tryfire-gap muted">{{ m.score >= tryThreshold ? '本会自动用上' : '相关度 ' + m.score + ' / 需 ≥ ' + tryThreshold }}</span>
                  <span v-if="m.reason" class="tryfire-why">{{ m.reason }}</span>
                  <button type="button" class="tryfire-unmute" :disabled="tryBusy" :title="'恢复「' + m.name + '」的自动推荐：以后它会按相关度自动触发。点完立即重试给你看它回到命中列表。'" @click="unmuteFromTry(m)">恢复自动推荐</button>
                </li>
              </ul>
              <p class="tryfire-muted-tip">这些技能本就匹配这句话，只因被设成「不自动推荐」才没用上——这也是「试触发里有的技能像凭空消失」的原因。需要它自动出现，点上面的「恢复自动推荐」即可（仍可随时在技能卡再设回）。</p>
            </div>
            <!-- 「与这句话相关、却被你『停用』、所以这轮没触发」（补『试触发里命中技能凭空消失』的另一半盲区）：停用技能连命中/差一点/被否决
                 都进不去（那三条只看已启用），同样会在试触发里凭空消失、毫无解释。如实摆出来，并给「启用」的去处——与「被否决」并列、同一闭环。 -->
            <div v-if="tryDone && tryDisabledHits.length" class="tryfire-muted disabled">
              <div class="tryfire-h2 muted">已『停用』、所以这轮没触发 · {{ tryDisabledHits.length }} 个（本来就匹配，点「启用」即可恢复使用）</div>
              <ul class="tryfire-list">
                <li v-for="m in tryDisabledHits" :key="m.id" class="tryfire-item muted">
                  <span class="audit-chip" :class="'conf-' + (m.confidence || 'medium')" :title="(m.reason ? '为什么相关：' + m.reason + '。' : '') + (m.score >= tryThreshold ? '相关度 ' + m.score + '（启用后已过触发线、本会自动用上）' : '相关度 ' + m.score + '，需 ≥ ' + tryThreshold)">{{ m.name }}</span>
                  <span class="tryfire-gap muted">{{ m.score >= tryThreshold ? '启用后本会自动用上' : '相关度 ' + m.score + ' / 需 ≥ ' + tryThreshold }}</span>
                  <span v-if="m.reason" class="tryfire-why">{{ m.reason }}</span>
                  <button type="button" class="tryfire-unmute" :disabled="tryBusy" :title="'启用「' + m.name + '」：以后它会按相关度自动触发、也能在快捷菜单点选。点完立即重试给你看它回到命中列表。'" @click="enableFromTry(m)">启用</button>
                </li>
              </ul>
              <p class="tryfire-muted-tip">这些技能本就匹配这句话，只因被「停用」才没触发——停用的技能哪都不出现（连手动点选也没有）。需要它，点上面的「启用」即可恢复（仍可随时在技能卡再「停用」）。</p>
            </div>
            <!-- 「差一点就触发」诊断（只读·纯诊断·绝不注入）：确有相关度、却没过当轮灵敏度阈值，这轮不会自动触发的技能。
                 与命中列表可并存（有的命中、有的差一点）。专治"看到不命中却不知道差在哪、怎么调"——把命根子的"为什么没召回"讲清楚。 -->
            <div v-if="tryDone && tryNearMisses.length" class="tryfire-near">
              <div class="tryfire-h2 near">差一点就触发 · {{ tryNearMisses.length }} 个（相关度没到触发线 {{ tryThreshold }}，这轮不会自动用上）</div>
              <ul class="tryfire-list">
                <li v-for="m in tryNearMisses" :key="m.id" class="tryfire-item near">
                  <span class="audit-chip conf-low" :title="(m.reason ? '为什么相关：' + m.reason + '。' : '') + '相关度 ' + m.score + '，需 ≥ ' + tryThreshold + ' 才会自动触发'">{{ m.name }}</span>
                  <span class="tryfire-gap">相关度 {{ m.score }} / 需 ≥ {{ tryThreshold }}</span>
                  <span v-if="m.reason" class="tryfire-why">{{ m.reason }}</span>
                </li>
              </ul>
              <p class="tryfire-near-tip">这些只是诊断、这轮不会自动触发。想让它触发：把灵敏度调低一档，或给它补一个更贴近的触发词 / 示例问法。</p>
            </div>
            <!-- 把这句话存为「错例考题」（FR5/US3 防再犯）：试过之后——无论现在是否乱触发——都可把它记成考题，以后一键回归自检守住它不回潮。 -->
            <div v-if="tryDone && tryText.trim()" class="tryfire-save">
              <button type="button" class="mini" :disabled="tryBusy" title="把这句话存进「错例考题」库：断言它不该自动触发任何技能。以后每次改了技能/调了灵敏度，到下方「错例考题」点一次「回归自检」，就能确认它没有回潮乱触发。" @click="saveTryAsExam">
                {{ tryMatches.length ? '这句不该乱触发？存为错例考题' : '把这句话存为错例考题（守它不回潮）' }}
              </button>
            </div>
          </template>
        </div>

        <!-- 自动调用记录（FR2 line192 / NFR 可解释·可观测·可审计）：每一轮自动应用了哪些技能（时间 + 当轮问题前 80 字 + 技能名/置信度/理由）。 -->
        <div v-if="auditOpen" class="audit">
          <div class="audit-h">
            <span>自动调用记录 · 最近自动应用的技能</span>
            <span class="audit-count">{{ auditEntries.length }}</span>
            <span class="bk-tb-sp"></span>
            <button class="mini" :disabled="auditBusy" title="重新拉取最新记录" @click="loadAudit">{{ auditBusy ? '刷新中…' : '刷新' }}</button>
          </div>
          <p class="audit-tip">每次对话里系统<strong>自动</strong>帮你应用了哪些技能都会留一条（与对话里那条「本轮自动应用了技能」小标识、与真正注入给模型的完全同一批）。只记技能名/置信度/理由与问题前 80 字，绝不记技能指令正文。最多保留最近 100 条。</p>
          <div v-if="auditBusy && !auditEntries.length" class="empty sm">加载中…</div>
          <div v-else-if="!auditEntries.length" class="empty sm">还没有自动调用记录——在对话里发一条命中你某个技能的话试试。</div>
          <!-- 技能成效账（2026-09-21）：记录 × 那条回复的 👍/👎 → 每个技能用了几次 / 赞 / 踩；一句人话说明覆盖面 -->
          <div v-if="effect" class="audit-effect" data-testid="skill-effect">
            <p class="audit-tip">{{ effect.note }}</p>
            <div v-if="effect.skills.length" class="audit-effect-rows">
              <span v-for="r in effect.skills.slice(0, 12)" :key="r.name" class="audit-chip effect-chip" :title="r.downReasons.length ? '被踩时写的原因：' + r.downReasons.join('；') : ''">
                {{ r.name }} · 用了 {{ r.applied }} 次<template v-if="r.up || r.down"> · 👍 {{ r.up }} · 👎 {{ r.down }}</template>
              </span>
            </div>
          </div>
          <ul v-if="auditEntries.length" class="audit-list">
            <li v-for="(e, i) in auditEntries" :key="e.at + '_' + i" class="audit-item">
              <div class="audit-meta">
                <span class="audit-time">{{ fmtTime(e.at) }}</span>
                <span v-if="e.query" class="audit-q" :title="e.query">“{{ e.query }}”</span>
                <span v-if="auditOutcome(i) === 'up'" class="audit-outcome up" title="你给这条回复点了赞">👍</span>
                <span v-else-if="auditOutcome(i) === 'down'" class="audit-outcome down" title="你给这条回复点了踩">👎</span>
              </div>
              <div class="audit-skills">
                <span v-for="(s, j) in e.skills" :key="j" class="audit-chip" :class="'conf-' + (s.confidence || 'medium')" :title="(auditConfLabel(s.confidence) ? '置信度：' + auditConfLabel(s.confidence) + '。' : '') + (s.reason ? '为什么触发了它：' + s.reason : s.name)">
                  <span v-if="auditConfLabel(s.confidence)" class="audit-conf">{{ auditConfLabel(s.confidence) }}</span>{{ s.name }}
                </span>
              </div>
            </li>
          </ul>
        </div>

        <!-- 错例考题·一键回归自检（FR5/US3 line149「错例存成考题防再犯」/ 开发文档 §五 line365「不该用乱用」/ line221「受控考题回归验证」）：
             把踩过的"乱命中的话"记成考题，一键在当前召回口径下逐句重跑、看有没有回潮。判定复用后端 autoTriggered 同一口径（考题"过没过"＝"对话里会不会真乱触发"）。 -->
        <div v-if="examOpen" class="exam">
          <div class="exam-h">
            <span>错例考题 · 防乱命中回潮</span>
            <span class="exam-count">{{ examCases.length }}</span>
            <span class="bk-tb-sp"></span>
            <button class="mini ok" :disabled="examBusy || !examCases.length" title="在当前技能/灵敏度下逐句重跑全部考题，看有没有回潮乱触发" @click="runExam">
              {{ examBusy ? '自检中…' : '回归自检' }}
            </button>
          </div>
          <p class="exam-tip">把踩过的「乱命中的话」（比如纠正英文拼写「是reducer，不是reduer」）记成考题。每次改了技能、加了新技能、调了灵敏度，点一次「回归自检」，就能一键确认这些话仍然不会被乱触发——回潮了立刻看得见。判定用的就是对话里真注入的同一套召回口径。到上方「试触发」试完一句话即可「存为错例考题」。</p>
          <div v-if="examBusy && !examCases.length" class="empty sm">加载中…</div>
          <div v-else-if="!examCases.length" class="empty sm">还没有错例考题——到上方「试触发」试一句容易乱命中的话，再点「存为错例考题」。</div>
          <template v-else>
            <div v-if="examRan" class="exam-summary" :class="examFailN ? 'bad' : 'good'">
              {{ examFailN ? `⚠ ${examFailN} 道回潮了——下面标红的话现在又会被乱触发，请检查相关技能/灵敏度` : `✓ 全部 ${examPassN} 道通过——这些话当前都不会被乱触发` }}
            </div>
            <ul class="exam-list">
              <li v-for="c in examCases" :key="c.id" class="exam-item" :class="examRan ? (c.pass ? 'pass' : 'fail') : ''">
                <span class="exam-text" :title="c.text">{{ c.text }}</span>
                <span v-if="examRan && c.pass" class="exam-res ok">✓ 不触发</span>
                <span v-else-if="examRan && !c.pass" class="exam-res bad" :title="'现在会误触发：' + c.hitSkillNames.join('、')">✗ 会误触发：{{ c.hitSkillNames.join('、') }}</span>
                <button type="button" class="exam-del" :disabled="examBusy" title="删除这道考题" @click="delExam(c.id)">删除</button>
              </li>
            </ul>
          </template>
        </div>

        </div>
</template>

<style scoped>
.empty.sm { padding: 12px 0; font-size: var(--font-caption); }
.mini:disabled { opacity: .5; cursor: default; }
.bk-tb-sp { flex: 1 1 auto; }

/* 三行设置各占一张卡片，开关和分段选择跟别的面板同一个样子。 */
.at-bar, .at-method-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 10px; padding: 12px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
:is(.at-bar, .at-method-bar, .tryfire, .audit, .exam):last-child { margin-bottom: 0; }
.at-toggle { display: flex; align-items: center; gap: 10px; color: var(--fg); font-size: var(--font-control); font-weight: 600; cursor: pointer; }
.at-toggle input {
  appearance: none; flex: none; width: 42px; height: 24px; margin: 0; padding: 2px; border-radius: 999px;
  background: var(--switch-off); cursor: inherit; transition: background .18s;
}
.at-toggle input::before {
  content: ''; display: block; width: 20px; height: 20px; border-radius: 50%; background: #fff;
  box-shadow: 0 1px 3px #0000003d; transition: transform .18s;
}
.at-toggle input:checked { background: var(--switch-on); }
.at-toggle input:checked::before { transform: translateX(18px); }
.at-toggle input:disabled { opacity: .5; }
/* Windows 高对比度模式会抹掉底色，换回系统自带的勾选框，才看得见开关是开是关。 */
@media (forced-colors: active) {
  .at-toggle input { appearance: auto; }
  .at-toggle input::before { content: none; }
}
.at-bar-sp { flex: 1 1 auto; }
.at-off-tip, .at-method-note { color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.at-sens-lbl { min-width: 6em; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.at-seg { display: flex; flex-wrap: wrap; gap: 2px; max-width: 100%; padding: 2px; border-radius: 10px; background: var(--chip-bg); }
.at-chip {
  min-height: 28px; padding: 4px 16px; border: 0; border-radius: 8px; color: var(--fg); background: none;
  font-size: var(--font-caption); font-weight: 500; cursor: pointer; transition: background .15s;
}
.at-chip.on { background: var(--segment-on); box-shadow: var(--segment-shadow); font-weight: 600; }
.at-chip:disabled { opacity: .6; cursor: default; }

/* 试触发、自动调用记录、错例考题：三块各一张卡片，里面用细线分行。 */
.tryfire, .audit, .exam { margin-bottom: 12px; padding: 14px 16px; border-radius: var(--ui-radius); background: var(--tile-bg); }
.tryfire-h, .audit-h, .exam-h { color: var(--fg); font-size: var(--font-control); font-weight: 600; }
.audit-h, .exam-h { display: flex; align-items: center; gap: 8px; }
.audit-count, .exam-count { padding: 1px 9px; border-radius: 999px; color: var(--fg-dim); background: var(--chip-bg); font-size: 12px; font-weight: 500; }
.tryfire-tip, .audit-tip, .exam-tip, .tryfire-near-tip, .tryfire-muted-tip { margin: 6px 0 12px; color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.tryfire-near-tip, .tryfire-muted-tip { margin: 8px 0 0; }
.tryfire-list, .audit-list, .exam-list { max-height: 320px; margin: 0; padding: 0; overflow-y: auto; list-style: none; }
:is(.tryfire-list, .audit-list, .exam-list) > li { padding: 9px 0; }
:is(.tryfire-list, .audit-list, .exam-list) > li + li { border-top: 1px solid var(--line-soft); }

.audit-meta { display: flex; align-items: baseline; gap: 10px; margin-bottom: 6px; }
.audit-time { flex: none; color: var(--fg-dim); font-size: 12px; }
.audit-q { min-width: 0; overflow: hidden; color: var(--fg); font-size: var(--font-caption); text-overflow: ellipsis; white-space: nowrap; }
.audit-skills, .audit-effect-rows { display: flex; flex-wrap: wrap; gap: 6px; }
.audit-effect { margin: 2px 0 10px; }
.audit-outcome { flex: none; font-size: 12px; }
.audit-chip {
  display: inline-flex; align-items: center; padding: 1px 10px; border-radius: 999px; color: var(--fg); background: var(--chip-bg);
  font-size: 12px; font-weight: 500; line-height: 1.7; cursor: default;
}
.effect-chip { max-width: 100%; border-radius: 12px; overflow-wrap: anywhere; }
.audit-conf { margin-right: 6px; padding-right: 6px; border-right: 1px solid color-mix(in srgb, currentColor 35%, transparent); font-weight: 600; }
/* 把握越大颜色越实，没把握的只留灰底。 */
.audit-chip.conf-high { color: #fff; background: var(--primary-fill); }
.audit-chip.conf-medium { color: var(--action-ink); background: color-mix(in srgb, var(--primary-fill) 12%, transparent); }
.audit-chip:is(.conf-low, .conf-pinned) { color: var(--fg-dim); }

.tryfire-row { display: flex; align-items: center; gap: 8px; }
.tryfire-in { flex: 1 1 auto; min-width: 0; text-overflow: ellipsis; }
.tryfire-none, .tryfire-err, .tryfire-off, .tryfire-note, .exam-summary { margin-top: 10px; padding: 9px 14px; border-radius: var(--control-radius); font-size: var(--font-caption); line-height: 1.6; }
.tryfire-none, .exam-summary.good { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
/* 红的是「没测成」，黄的是「开关关着」，绿的才是「真的不命中」，三种不能混。 */
.tryfire-err, .exam-summary.bad { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
.tryfire-off { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.tryfire-note { color: var(--fg); background: color-mix(in srgb, var(--primary-fill) 10%, transparent); }
.exam-summary { margin: 0 0 8px; }
.tryfire-h2 { margin: 14px 0 2px; color: var(--fg); font-size: var(--font-caption); font-weight: 600; }
.tryfire-h2.near { color: var(--warn); }
.tryfire-h2.muted { color: var(--ok); }
.tryfire-item { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.tryfire-why { color: var(--fg-dim); font-size: 12px; line-height: 1.6; }
.tryfire-gap { color: var(--warn); font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }
.tryfire-gap.muted { color: var(--ok); }
.tryfire-near, .tryfire-muted { margin-top: 14px; border-top: 1px solid var(--line-soft); }
.tryfire-save { margin-top: 12px; }
.tryfire-mute, .tryfire-unmute, .exam-del {
  flex: none; min-height: 28px; margin-left: auto; padding: 3px 12px; border: 0; border-radius: var(--button-radius);
  font-size: 12px; font-weight: 500; cursor: pointer;
}
.tryfire-mute, .exam-del { color: var(--danger); background: color-mix(in srgb, var(--danger) 9%, transparent); }
:is(.tryfire-mute, .exam-del):hover:not(:disabled) { color: color-mix(in srgb, var(--danger) 82%, var(--fg)); background: color-mix(in srgb, var(--danger) 15%, transparent); }
.tryfire-unmute { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, transparent); }
.tryfire-unmute:hover:not(:disabled) { color: color-mix(in srgb, var(--ok) 82%, var(--fg)); background: color-mix(in srgb, var(--ok) 17%, transparent); }
:is(.tryfire-mute, .tryfire-unmute, .exam-del):disabled { opacity: .5; cursor: default; }

.exam-item { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.exam-item.fail .exam-text { color: var(--danger); }
.exam-text { flex: 1 1 200px; min-width: 0; color: var(--fg); font-size: var(--font-caption); line-height: 1.6; overflow-wrap: anywhere; }
.exam-res { min-width: 0; font-size: 12px; font-weight: 600; line-height: 1.6; overflow-wrap: anywhere; }
.exam-res.ok { color: var(--ok); }
.exam-res.bad { color: var(--danger); }
/* 窄屏上三个按钮整排换到开关下面，不拆成一个在上、两个在下。 */
@media (max-width: 560px) {
  .at-bar { row-gap: 4px; }
  .at-bar-sp { flex-basis: 100%; }
}
@media (max-width: 350px) {
  .at-chip { padding-inline: 8px; }
}
@media (hover: none) {
  .at-toggle, .at-chip, .tryfire-mute, .tryfire-unmute, .exam-del { min-height: 40px; }
}
</style>
