# -*- coding: utf-8 -*-
"""
mediaassets —— 编程任务·素材自动落盘与台账族（2026-08-27 从 mediatools.py 等价拆出）：
项目根定位（_project_root·cwd/env 双兜底）、多主体拼图自动切分（_split_multi_sprite·连通域聚类按行切 sprite）、
抠图（_maybe_cutout_sprite·主体白底→透明·PIL 纯离线）、素材台账（_assets_manifest/_asset_ledger_record/_asset_ledger_map·
文件名→生成提示词·看语义不看编号）、按 kind 分类落子夹（_asset_class_subdir·立绘/背景/音频/视频/3D）、
自动存盘（_auto_save_assets_to_project·编程任务生成的图/音/视频自动写进项目素材夹并记入改动清单）。
纯 PIL + stdlib；mediatools 顶部原样再导出全部名（tools.py 与测试的 tools.XXX 直引零改动）。
"""
import base64
import io
import os
import time
from collections import Counter
from pathlib import Path


def _plausible_project_root(p):
    """推出来的「项目根」太宽就不认（2026-09-23）：磁盘根、用户主目录、系统临时目录本身——当成项目根会把整棵大树的代码
    扫一遍（测试里量到过 9GB 内存），往那里落素材也不对。不认 → 当不知道（不乱猜、不落盘）。"""
    import os as _os
    import tempfile as _tf

    try:
        rp = _os.path.normcase(_os.path.realpath(p))
    except Exception:  # noqa: BLE001
        return True
    if _os.path.dirname(rp) == rp:
        return False
    for bad in (_os.path.expanduser("~"), _tf.gettempdir()):
        try:
            if rp == _os.path.normcase(_os.path.realpath(bad)):
                return False
        except Exception:  # noqa: BLE001
            pass
    return True


def _project_root():
    """当前编程任务的项目根（结构性素材落盘的落点）：优先取「本轮改动文件的最长公共父目录」，
    其次「探查过的路径的最长公共父目录」（二十六轮·用户 2026-08-02「这里没有项目进展.md」——它一直在读/搜/列
    目录、一个文件没改，根就认不出、档案写不出；**探查过哪里本身就是最强的项目根信号**），
    再其次 run_command 记住的目录（_t._LAST_CWD）；都不知道 → ""（不乱猜、不落盘）。"""
    from . import tools as _t  # 惰性引入：顶层引入会与 mediatools→tools 成环（直 import mediatools 必炸·2026-08-27 评审抓出）
    parents = []
    for f in _t._FILES_CHANGED_TURN:
        p = (f.get("path") or "").strip()
        if p:
            import os as _os

            parents.append(_os.path.dirname(p.replace("/", _os.sep)))
    if parents:
        import os as _os

        try:
            common = _os.path.commonpath(parents)
            if common and _os.path.isdir(common) and _plausible_project_root(common):
                return common
        except Exception:  # noqa: BLE001
            pass
    hints = [h for h in _t._EXPLORE_HINTS if h]
    if hints:
        import os as _os

        try:
            common = _os.path.commonpath(hints)
            # 只探查过 assets 子夹时，项目根是它的父目录（素材夹不是项目本体）
            if common and _os.path.basename(common) == "assets" and _os.path.isdir(_os.path.dirname(common)):
                common = _os.path.dirname(common)
            if common and _os.path.isdir(common) and _plausible_project_root(common):
                return common
        except Exception:  # noqa: BLE001
            pass
    if _t._LAST_CWD:
        import os as _os

        if _os.path.isdir(_t._LAST_CWD) and _plausible_project_root(_t._LAST_CWD):
            return _t._LAST_CWD
    return ""


# 素材编号缓存：(素材子夹绝对路径, kind, 扩展名) -> 上次用掉的号。
# 用户 2026-09-05 真机坑：它原来是**一个进程级单计数**（{"n": 0}），换进程（一次性 cli chat、
# chat-serve worker 重启、worker-pool 换 worker）就归零，于是第二次落盘直接把磁盘上已有的
# image-01.png **静默覆盖**，台账还多出同名两行——「绝不丢数据」红线。
# 现在改成「按子夹惰性缓存 + 缓存未命中就扫盘取最大号 + 落盘前 exists 逐个递增」，
# 跨进程、计数归零、甚至用户手工放进去的文件，一律不会被覆盖。
# ★ 别名铁规矩：tools.py / mediatools.py 用 `from ... import _ASSET_SEQ` 搬的是**同一个对象**，
#   只能就地 .clear() / [key] = n，**绝不许整体重新赋值**（一赋值三个命名空间当场脱钩）。
_ASSET_SEQ = {}


def _next_asset_seq(sdir, kind, ext):
    """给 <sdir>/{kind}-NN{ext} 取下一个**不冲突**的编号。
    缓存未命中就扫这个子夹取现有最大号，再从 max+1 起 while exists 逐个递增——
    素材落盘只增不覆写：换进程也好、别人手工放了 image-07.png 也好，都只会接着往后排。"""
    import re as _re
    key = (_os_abspath(sdir), str(kind), str(ext))
    n = _ASSET_SEQ.get(key)
    if n is None:
        n = 0
        pat = _re.compile(r"^" + _re.escape(str(kind)) + r"-(\d+)" + _re.escape(str(ext)) + r"$", _re.I)
        try:
            for name in os.listdir(sdir):
                m = pat.match(name)
                if m:
                    try:
                        n = max(n, int(m.group(1)))
                    except ValueError:
                        pass
        except OSError:
            n = 0  # 夹子还不存在/读不动：从 0 起，下面的 exists 循环照样兜住
    n += 1
    while os.path.exists(os.path.join(sdir, f"{kind}-{n:02d}{ext}")):
        n += 1
    _ASSET_SEQ[key] = n  # 就地写，绝不整体重新赋值（别名铁规矩）
    return n


def _os_abspath(p):
    """子夹路径归一（同一个夹子的不同写法要落到同一个缓存键）。"""
    try:
        return os.path.normcase(os.path.abspath(p))
    except Exception:  # noqa: BLE001
        return str(p)


def _split_multi_sprite(b64, min_share=0.04):
    """三十三轮·多主体拼图检测与切分（用户 2026-08-03 真机「一张图里有好几个战机，被当成一个战机接入，
    游戏里一架战机显示成几架」）：在透明通道上做连通域分析（降采样提速、8 邻接、相近连通域合并防把
    一架飞机的分离部件切碎）——≥2 个显著主体（各占 ≥4% 有效像素）即判拼图，逐主体按全尺寸裁出（带边距）。
    返回 [(b64, 序号)]；单主体/无透明信息 → []（不拆）。PIL 实现、失败安全返回 []。"""
    try:
        import base64 as _b
        import io as _io

        from PIL import Image

        im = Image.open(_io.BytesIO(_b.b64decode(b64))).convert("RGBA")
        w, h = im.size
        if min(w, h) < 24:
            return []
        scale = max(1, max(w, h) // 160)
        sw, sh = max(1, w // scale), max(1, h // scale)
        small = im.resize((sw, sh))
        px = small.load()
        mask = [[1 if px[x, y][3] > 24 else 0 for x in range(sw)] for y in range(sh)]
        total = sum(sum(r) for r in mask)
        if not total:
            return []
        seen = [[False] * sw for _ in range(sh)]
        clusters = []
        for y in range(sh):
            for x in range(sw):
                if not mask[y][x] or seen[y][x]:
                    continue
                stack = [(x, y)]
                seen[y][x] = True
                xs, ys, cnt = [], [], 0
                while stack:
                    cx, cy = stack.pop()
                    xs.append(cx)
                    ys.append(cy)
                    cnt += 1
                    for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1), (1, 1), (1, -1), (-1, 1), (-1, -1)):
                        nx, ny = cx + dx, cy + dy
                        if 0 <= nx < sw and 0 <= ny < sh and mask[ny][nx] and not seen[ny][nx]:
                            seen[ny][nx] = True
                            stack.append((nx, ny))
                clusters.append([cnt, min(xs), min(ys), max(xs), max(ys)])
        big = [c for c in clusters if c[0] >= max(6, total * min_share)]
        if len(big) < 2:
            return []
        # 相邻连通域合并（间隙 ≤1 个小格＝基本贴着的才算一体：一架飞机的机翼/尾焰分离部件不被切碎；
        # 间隙 ≥2 格的绝不并——真机坑：网格拼图各架间隙 3~5 格、且行/列方向包围盒交叠，
        # 阈值放到 6 会沿网格链式合并、整版拼图又糊回「一个主体」（用户 2026-08-03 sprite-01/02 误诊单主体）。
        merged = True
        while merged:
            merged = False
            for i in range(len(big)):
                for j in range(i + 1, len(big)):
                    a, b2 = big[i], big[j]
                    gap_x = max(a[1], b2[1]) - min(a[3], b2[3])
                    gap_y = max(a[2], b2[2]) - min(a[4], b2[4])
                    if max(gap_x, 0) <= 1 and max(gap_y, 0) <= 1:
                        a[0] += b2[0]
                        a[1], a[2] = min(a[1], b2[1]), min(a[2], b2[2])
                        a[3], a[4] = max(a[3], b2[3]), max(a[4], b2[4])
                        big.pop(j)
                        merged = True
                        break
                if merged:
                    break
        if len(big) < 2:
            return []
        big.sort(key=lambda c: -c[0])
        out = []
        pad = 4
        for i, (_c, x0, y0, x1, y1) in enumerate(big[:9], 1):
            X0 = max(0, x0 * scale - pad)
            Y0 = max(0, y0 * scale - pad)
            X1 = min(w, (x1 + 1) * scale + pad)
            Y1 = min(h, (y1 + 1) * scale + pad)
            buf = _io.BytesIO()
            im.crop((X0, Y0, X1, Y1)).save(buf, format="PNG")
            out.append((_b.b64encode(buf.getvalue()).decode(), i))
        return out
    except Exception:  # noqa: BLE001
        return []


def alpha_used(img):
    """这张 PIL 图真用到了透明（有像素不是全不透明）——透明背景出图（2026-09-19）的核对与「保住透明」都靠它。"""
    try:
        if img.mode == "P" and "transparency" in img.info:
            img = img.convert("RGBA")
        return img.mode in ("RGBA", "LA", "PA") and img.getchannel("A").getextrema()[0] < 255
    except Exception:  # noqa: BLE001
        return False


def image_has_alpha(b64):
    """base64 图片是否真带透明（生图模型直接出了透明底 PNG 就是真）。解不开一律按「没有」算。"""
    try:
        import base64 as _b64
        import io as _io

        from PIL import Image

        return alpha_used(Image.open(_io.BytesIO(_b64.b64decode(b64))))
    except Exception:  # noqa: BLE001
        return False


def _maybe_cutout_sprite(b64, kind, force=False, tight=0):
    """立绘抠图（用户 2026-08-01 明令「增加自动抠图功能」，再修「背景图也被抠了+抠糊了」真机坑）：
    只在**明确是立绘**（调用方 sprite_hint：提示词带 立绘/精灵/角色/道具/战机 等词；或用户点名「抠图」force）时调用。
    抠法：边缘主色容差透明化 + 浅色残边蚀 1px；**保原尺寸**（绝不缩放弄糊）。
    双保险防误抠背景：①边缘驳杂（>15% 离主色远）→ 不抠；②主色在**全图**覆盖率 <30%（不是「主体+大片底」的立绘形态）→ 不抠。
    tight=+1 抠更紧（阈值收紧·去得更狠）、-1 更松（主体留更多）——用户说「抠紧点/松点」时调（2026-08-02）。
    返回 (新 b64, 是否抠了图)。PIL 实现、失败安全返回原图。"""
    if kind != "image":
        return b64, False
    # 已经是透明底（生图模型直接出的透明 PNG）：原样就是抠好的样子——再按「边缘主色」抠一遍，
    #   透明像素底下的底色会把主体里相近的颜色误抠掉（2026-09-19 透明背景出图）
    if image_has_alpha(b64):
        return b64, True
    _force = force
    _tol = 42 - int(tight) * 8   # 紧=阈值小（去得更狠）、松=阈值大（主体留更多）
    _feather = 70 - int(tight) * 8
    try:
        import base64 as _b64
        import io as _io

        from PIL import Image

        im = Image.open(_io.BytesIO(_b64.b64decode(b64))).convert("RGBA")
        w, h = im.size
        px = im.load()
        # 边缘采样：四条边各取中间 60% 的像素
        edge = []
        for x in range(int(w * 0.2), int(w * 0.8)):
            edge += [px[x, 0][:3], px[x, h - 1][:3]]
        for y in range(int(h * 0.2), int(h * 0.8)):
            edge += [px[0, y][:3], px[w - 1, y][:3]]
        if not edge:
            return b64, False
        # 边缘主色 & 驳杂度：>15% 像素离主色远 = 驳杂背景（星空/照片）→ 不抠
        from collections import Counter

        key = Counter((r // 24, g // 24, b // 24) for r, g, b in edge).most_common(1)[0][0]
        main = (key[0] * 24 + 12, key[1] * 24 + 12, key[2] * 24 + 12)

        def dist(c, m):
            return ((c[0] - m[0]) ** 2 + (c[1] - m[1]) ** 2 + (c[2] - m[2]) ** 2) ** 0.5

        far = sum(1 for c in edge if dist(c, main) > 60)
        if far > len(edge) * 0.15 and not _force:
            return b64, False  # 驳杂边缘＝背景大图，不抠（除非用户点名要抠）
        # ② 立绘形态双保险：主色须覆盖全图 ≥30%（主体+大片底才是立绘；背景图的主色是内容本身、覆盖率到不了）
        if not _force:
            step = max(1, (w * h) // 40000)
            tot = hit = 0
            for yy in range(0, h, step):
                for xx in range(0, w, step):
                    tot += 1
                    if dist(px[xx, yy][:3], main) <= 60:
                        hit += 1
            if not tot or hit / tot < 0.30:
                return b64, False
        # 容差抠图：离主色 < 42 → 透明；42~70 渐变羽化
        for y in range(h):
            for x in range(w):
                r, g, b, a = px[x, y]
                d = dist((r, g, b), main)
                if d < _tol:
                    px[x, y] = (r, g, b, 0)
                elif d < _feather:
                    px[x, y] = (r, g, b, int(a * (d - _tol) / max(1, _feather - _tol)))
        # 边缘清理：容差抠图残留的浅色边（白边/灰边）蚀去 1px——主体深色轮廓分毫不动；绝不缩放（保原尺寸防糊）。
        # ⚠️ 绝不缩放（用户 2026-08-01 真机「抠出来的图都糊掉了」＝256 统一缩放缩糊的）——保原尺寸。
        for y in range(h):
            for x in range(w):
                r, g, b, a = px[x, y]
                if a == 0:
                    continue
                edge_hit = False
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    nx, ny = x + dx, y + dy
                    if 0 <= nx < w and 0 <= ny < h and px[nx, ny][3] == 0:
                        edge_hit = True
                        break
                if edge_hit:
                    rr, gg, bb, _a = px[x, y]
                    lum = (rr + gg + bb) / 3
                    if lum > 200:  # 只蚀浅色残留边（白边/灰边），主体深色轮廓分毫不动
                        px[x, y] = (rr, gg, bb, 0)
        out = _io.BytesIO()
        im.save(out, format="PNG")
        return _b64.b64encode(out.getvalue()).decode(), True
    except Exception:  # noqa: BLE001 抠图失败安全返回原图
        return b64, False


def _assets_manifest():
    """项目 assets/ 的现有素材清单（「名字对不上」根治·用户 2026-08-02：代码引用编造的名字、生成的素材
    是自动名，永远接不上）。写代码（.html/.js/.css）时回执自动带上它——模型照单抓药、绝不编造文件名。
    三十二轮起**分类落盘**（用户 2026-08-03「assets 里的素材现在还没分类」）：素材按 立绘/背景/音频/视频/3D
    子夹存放，清单递归收编（旧的扁平文件照收），展示带真实子路径——引用照单写就永远对得上。
    项目根未知/没有 assets → ""。"""
    root = _project_root()
    if not root:
        return ""
    try:
        import os as _os

        adir = _os.path.join(root, "assets")
        if not _os.path.isdir(adir):
            return ""
        entries = []  # (相对 assets 的子路径, 绝对路径)
        from .fsafety import SYSTEM_DIRS as _SYSTEM_DIRS  # 叶子模块、无环；就近引入与本族惯例一致

        for dirpath, dirs, files in _os.walk(adir):
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in _SYSTEM_DIRS]  # 换掉的旧素材 / 删掉的不进清单
            for fn in sorted(files):
                if fn == "素材台账.md":
                    continue
                fp = _os.path.join(dirpath, fn)
                entries.append((_os.path.relpath(fp, adir).replace(_os.sep, "/"), fp))
        if not entries:
            return ""

        def _dims(fp):
            try:
                from PIL import Image

                with Image.open(fp) as im:
                    return im.size
            except Exception:  # noqa: BLE001
                return None

        sprites, bgs, audios, videos, others = [], [], [], [], []
        ledger = _asset_ledger_map(adir)  # 二十九轮：文件名→生成提示词（哪张是 Boss/战机/敌机，看语义不看编号）
        _DIR_CLS = {"立绘": "sprite", "背景": "bg", "音频": "audio", "视频": "video", "3D": "3d"}
        for rel, fp in entries[:24]:
            low = rel.lower()
            base = _os.path.basename(rel)
            top = rel.split("/", 1)[0] if "/" in rel else ""
            sem = ledger.get(rel, "") or ledger.get(base, "")
            wh = None if low.endswith((".svg", ".mp3", ".wav", ".m4a", ".ogg", ".mp4", ".webm", ".mov", ".glb", ".gltf")) else _dims(fp)
            cls = _DIR_CLS.get(top, "")
            if not cls:
                if low.endswith((".mp3", ".wav", ".m4a", ".ogg")):
                    cls = "audio"
                elif low.endswith((".mp4", ".webm", ".mov")):
                    cls = "video"
                elif low.endswith((".glb", ".gltf")):
                    cls = "3d"
                elif low.endswith((".png", ".jpg", ".jpeg", ".webp", ".svg")) or any(k in low for k in ("bg", "background", "背景", "nebula", "space")):
                    is_bg = any(k in low for k in ("bg", "background", "背景", "nebula", "space"))
                    if not is_bg and wh and wh[0] >= 1024 and wh[0] >= wh[1] * 1.2:
                        is_bg = True  # 横版大图≈背景（文件名没关键词也认得出来，不再张冠李戴）
                    cls = "bg" if is_bg else "sprite"
                else:
                    cls = "other"
            tag = "·".join(x for x in (sem[:16], ("%d×%d" % wh if wh else "")) if x)
            disp = "assets/" + rel + ("（%s）" % tag if tag else "")
            {"sprite": sprites, "bg": bgs, "audio": audios, "video": videos}.get(cls, others).append(disp)
        def _cap(lst, n):
            return "、".join(lst[:n]) + (f"…（共 {len(lst)} 个）" if len(lst) > n else "")

        parts = []
        if sprites:
            parts.append("立绘（当精灵图用）：" + _cap(sprites, 12))
        if bgs:
            parts.append("背景（整页铺用）：" + _cap(bgs, 6))
        if audios:
            parts.append("音频：" + _cap(audios, 6))
        if videos:
            parts.append("视频：" + _cap(videos, 4))
        if others:
            parts.append("其它：" + _cap(others, 4))
        return "（项目素材清单·引用请用这些真实文件名｜" + "；".join(parts) + "）"
    except Exception:  # noqa: BLE001
        return ""


def _asset_ledger_record(adir, rel_name, kind, prompt=""):
    """二十九轮·素材台账（用户 2026-08-02 素材接线根治链）：生成落盘时把「文件名→它是什么」记下来——
    assets/素材台账.md 逐行追加「文件名｜类型｜生成提示词｜时间」。清单展示时按名带回语义
    （sprite-03.png 不再只是个编号，而是「红色敌机·1024×1536」）——接错对象（把敌机当战机）由此断根。"""
    try:
        import os as _os
        import time as _t

        label = {"image": "图", "video": "视频", "audio": "音频", "3d": "3D"}.get(kind, kind)
        snip = " ".join((prompt or "").split())[:80]
        with open(_os.path.join(adir, "素材台账.md"), "a", encoding="utf-8", newline="") as fh:
            fh.write("- %s｜%s｜%s｜%s\n" % (rel_name, label, snip or "（未记提示词）", time.strftime("%m-%d %H:%M")))
    except Exception:  # noqa: BLE001 台账记不上绝不连累落盘
        pass


def _asset_ledger_map(adir):
    """读素材台账 → {文件名: 提示词}（同名取最后一条；带分类子路径的键同时按 basename 索一份，兼容两种查法）。"""
    out = {}
    try:
        import os as _os

        fp = _os.path.join(adir, "素材台账.md")
        if not _os.path.isfile(fp):
            return out
        with open(fp, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line.startswith("- ") or "｜" not in line:
                    continue
                parts = line[2:].split("｜")
                if len(parts) >= 3 and parts[2].strip() and parts[2].strip() != "（未记提示词）":
                    name = parts[0].strip()
                    out[name] = parts[2].strip()
                    out[name.split("/")[-1]] = parts[2].strip()
    except Exception:  # noqa: BLE001
        pass
    return out


def _asset_class_subdir(kind, sprite_hint, prompt, b64):
    """三十二轮·素材分类子夹（用户 2026-08-03「assets 里的素材现在还没分类」——分类从清单里的虚拟分组
    落成磁盘上的真实分夹）：视频/音频/3D 按类型归夹；图片：立绘提示词 → 立绘；提示词带 背景/场景/壁纸
    → 背景；横版大图（宽≥1024 且 ≥1.2×高）→ 背景；其余 → 立绘。"""
    if kind == "video":
        return "视频"
    if kind == "audio":
        return "音频"
    if kind == "3d":
        return "3D"
    if sprite_hint:
        return "立绘"
    pl = (prompt or "").lower()
    if any(k in pl for k in ("背景", "场景", "壁纸", "background", "scenery")):
        return "背景"
    try:
        import base64 as _b
        import io as _io

        from PIL import Image

        w, h = Image.open(_io.BytesIO(_b.b64decode(b64))).size
        if w >= 1024 and w >= h * 1.2:
            return "背景"
    except Exception:  # noqa: BLE001
        pass
    return "立绘"


def _auto_save_assets_to_project(items, kind, sprite_hint=False, prompt=""):
    """★ 编程任务中生成的素材**自动落进项目 assets**（用户 2026-08-01 明令「生成的素材没有自动保存到
    项目的 assets 文件夹」——不再指望模型记得传 save_to）：编程计划挂着且项目根可知时，把素材字节直接写进
    <项目根>/assets/，返回 [(绝对路径, 相对路径)]；同时记进本轮改动清单（总结卡/引用体检一并覆盖）。
    非编程任务/项目根未知 → []（一律不阻止正常出图）。"""
    from . import tools as _t  # 惰性引入：顶层引入会与 mediatools→tools 成环（直 import mediatools 必炸·2026-08-27 评审抓出）
    if not (_t._CODING_PLAN and any(s["status"] in ("doing", "pending") for s in _t._CODING_PLAN)):
        return []
    root = _project_root()
    if not root:
        return []
    import base64 as _b64
    import os as _os

    out = []
    try:
        adir = _os.path.join(root, "assets")
        _os.makedirs(adir, exist_ok=True)
        for it in items:
            b64 = (it.get("b64") or "") if isinstance(it, dict) else ""
            if not b64:
                continue
            # ★ 立绘自动抠图（用户 2026-08-01 明令「增加自动抠图功能」；再修「背景图也被抠了」真机坑）：
            #   **只有 sprite_hint（提示词明确是立绘/精灵/角色/道具）才抠**——背景图永远不碰（双保险见 _maybe_cutout_sprite）。
            b64, did_cut = _maybe_cutout_sprite(b64, kind) if sprite_hint else (b64, False)
            if did_cut:
                it["_cutout"] = True
            # ★ 三十三轮·多主体拼图自动切分（用户 2026-08-03 真机「一张图里好几架战机，被当一架接入」）：
            #   只对立绘做——抠完图在透明通道上做连通域分析，≥2 个显著主体即拼图，逐架裁出各存各的。
            pieces = _split_multi_sprite(b64) if (kind == "image" and sprite_hint) else []
            if pieces:
                it["_split"] = len(pieces)
            todo = pieces if pieces else [(b64, 0)]
            for piece_b64, pno in todo:
                mime = (it.get("mime") or "").lower()
                ext = ".png" if ("png" in mime or did_cut or pieces) else (".mp4" if "mp4" in mime else (".mp3" if ("mpeg" in mime or "mp3" in mime or "audio" in mime) else ".jpg"))
                # 三十二轮·分类落盘：新素材直接存进分类子夹（立绘/背景/音频/视频/3D），不再扁平堆一夹
                sub = _asset_class_subdir(kind, sprite_hint, prompt, piece_b64)
                sdir = _os.path.join(adir, sub)
                _os.makedirs(sdir, exist_ok=True)
                n = _next_asset_seq(sdir, kind, ext)  # 扫盘定名：换进程也不会覆盖已有素材（各子夹各自排号）
                fp = _os.path.join(sdir, f"{kind}-{n:02d}{ext}")
                with open(fp, "wb") as f:
                    f.write(_b64.b64decode(piece_b64))
                rel = f"assets/{sub}/{kind}-{n:02d}{ext}"
                out.append((fp, rel))
                _asset_ledger_record(adir, f"{sub}/{kind}-{n:02d}{ext}", kind,
                                     prompt + (f"（拼图主体{pno}·自动切分）" if pno else ""))  # 二十九轮：台账记语义
                _t.record_changed_file(fp[:300], "write")  # 素材也是项目改动（总结卡/引用体检一并覆盖）
    except Exception:  # noqa: BLE001 落盘失败绝不连累出图（顶多回到手动 save_to 那条路）
        return []
    return out


