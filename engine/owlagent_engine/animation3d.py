"""示例三维动画插件：把随包的「三维动画生成程序」接成一个工具。

程序本身、渲染内核、依赖库都随 OwlAgent 一起带（本地多模态/engines/animation3d，原样拷来、一个字不改）；
片子、资料包、输出、日志放在后端下发的工作目录里（每个账号一份，换对话还在）。
本模块负责：定位随包程序 → 备好工作目录 → 经引导器起子进程、逐行回报进度 → 把新产出交给对话。
"""
from __future__ import annotations

import base64
import hashlib
import io
import json
import math
import os
import re
import platform
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

from . import animation3dfs as fsx
from . import fsafety, media_budget, procutil, screencut, toolpaths, videoqa

PLUGIN_ID = "showcase_animation"
PLUGIN_ROOT = Path(__file__).resolve().parent / "plugins" / PLUGIN_ID
_CONTEXT = None  # 后端随负载下发的「三维动画格式」与工作目录（payload.animationFormat）；每轮由 cli_chat 重设、roundreset 复位

FILM_STEPS = ("build", "qa", "preview", "render", "compose", "voice", "deliver", "frames_check")
PACK_STEPS = ("model", "compare", "sheet", "render", "export", "film", "params", "ppt", "text", "check", "deliver", "all")
FILM_STAGES = ("make", "preview", "render", "finish", "all")
PREVIEW_QUALITY = {"fast": (24, 40, 6), "standard": (12, 50, 8), "fine": (6, 75, 16)}
STILL_QUALITY = {"draft": 16, "standard": 96, "fine": 192}
VIDEO_EXT = {"mp4", "mov"}
DELIVER_EXT = VIDEO_EXT | {"jpg", "jpeg", "png", "pdf", "dxf", "docx", "pptx", "glb", "fbx", "txt"}
MIME = {
    "mp4": "video/mp4", "mov": "video/quicktime", "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png",
    "pdf": "application/pdf", "txt": "text/plain", "glb": "model/gltf-binary",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}
MAX_FILES = 16
MAX_IMAGES = 6
LINK_ABOVE_BYTES = 256 * 1024 * 1024
LIBRARIES = {"doc": "docs", "example": "examples", "kit": "lib/kit", "autofilm": "lib/modelkit/autofilm"}

ITEMS = ("CAD 图", "二维图", "效果图", "三维模型", "三维动画", "参数表", "方案 PPT", "说明")  # 一套产品资料的八样，按交付文件夹里的顺序

GUIDE = """【三维动画插件能做什么】（渲染内核、依赖库、素材都已随本系统内置，不用另装任何东西）

给一个型号和它的参数表，做出一整套产品资料，共八样，也可以只做其中一样：
  CAD 图（外形图 DXF）、二维图（外形图 PDF / PNG）、效果图、三维模型（GLB / FBX）、三维动画（产品展示片）、
  参数表（Word / PDF）、方案 PPT、说明。
另外还能做自己编场景和镜头的剧情片（B）。用户给了型号和参数表，就走 A，不用再问走哪条路线：
A. 产品资料（整套，或其中一样）：
   ① new_pack（code 是型号，product_name 是中文品名，family 选 叉车 / 潜伏顶升 / 搬车）。
   ② read 它的 产品.json，照用户给的参数表改好再 write：参数一项一行原样抄；模型.模板 从 pack + pack_step=templates 里挑外形最接近的。
   ③ 用户只要其中一样，就只调那一步；前面缺的步骤（建模型、图纸、效果图）程序自己补上：
        CAD 图、二维图 → pack_step=sheet      效果图 → render      三维模型 → export      参数表 → params
        方案 PPT → ppt（客户名用 customer 给）   说明 → text         三维动画 → film（见 ④⑤）
        把已经做好的东西打成一个交付文件夹 → deliver（它先做交付前检查；也可以单独 check）
   ④ 三维动画先出预览：pack + pack_step=film + stage=preview —— 程序自己建模型并和参数逐项核对、做一部「绕一圈、标尺寸、
      演示能动的零件、出参数卡」的展示片、逐帧检查、出小尺寸预览。回执里附预览视频和一张「预览核对图」（几个画面拼在一起），
      用读图自己看一遍：车型、尺寸标注、字幕、参数卡对不对。
   ⑤ 核对没问题就接着 pack + pack_step=film + stage=all：正式渲染、加中英文字幕、配音、出成片，一口气做完再向用户汇报。
   ⑥ 用户要「一套资料 / 全套 / 资料包」：先做 ④ 并核对，再 pack + pack_step=all —— 按 建模型 → 三维模型 → 图纸 → 效果图 →
      三维动画 → 参数表 → 方案 PPT → 说明 → 检查 → 交付 的顺序做完（做过的自动跳过），做好的文件都附在回执里。
      回执说「按设置，这一套不带三维动画 / 方案 PPT」时照实告诉用户；用户这次明确要，就单独再调 film / ppt。
   展示片里的字怎么改：改 产品.json 的 动画.参数卡（cn、en 各一组短句）和 动画.副题，改完再调一次 ④ 就会重新生成。
   参数卡里的数字一律用 {代号} 引用参数表里的项（如 额定载重 {Q}kg），不要手写；英文那一组同样如此。名称、化学式、标准号里带的数字也算数字
   （电池类型写「磷酸铁锂」或英文全称，不写带数字的缩写）——程序会逐句检查，哪一句里的哪个数不在参数表里，回执会直接点出来。
B. 剧情片（自己编场景和镜头）：new_film（id 用小写字母开头，name 是中文片名）→ read film.py 和 text.json，按要求改（write）
   → build（片长以生成出来的场景为准，程序自己写回 film.json）→ qa（必须 0 个问题）→ preview（出预览和预览核对图，自己看一遍）
   → render（很慢，可分段、可中断后再调同一步接着做）→ compose（加字幕出无声版）→ voice（配音）→ deliver（出成片）。
   场景怎么写：先 read library=doc path=给AI助手的说明.md（很长，用 lines 分段读），再参考 library=example 里已有片子的脚本、library=kit 里的搭场景程序。

按项目设计镜头和现场：
• 先对照原厂图纸、设备实拍和动作视频，区分生产设备、在装零件、实际载荷和运输工具。示意图不能反证实体，缺尺寸标明估算。
• 按场地重建柱网、门区、吊顶、管线、地坪和库位，货物放在实际工位或库位。核对行进方向、取放例外、载荷姿态和同侧进出梯方案。
• 从建立空间的全景、跟拍、侧视、低机位接触特写、俯视避障、剖面或分解演示中按任务选镜头。相机缓入缓出，尽量保持运动方向连续，检查视线遮挡和穿墙。
• 先做好真实的几何细节和光源，再分别处理倒角、拼缝、连接件、金属拉丝、喷涂、橡胶、玻璃厚度与地面接触影。不能用全局高光冒充质感。材质按真实类别命名。写实项目用 build + realistic=true。
• 逐帧核车身、叉尖、载荷外角和固定件的扫掠范围，检查轮地接触、货物支撑、门区全开与平层时序。按实际机构决定能否横移、掉头或带货转弯，禁止用瞬移补镜头。
• 前中后各看转弯、取放和换镜的连续帧。对照实拍查闪烁、锯齿、穿模、悬空及反光。按用户要求选配音，复核字幕留白、章节、音画同步。脚本检查通过只代表检查项通过。

必须守的规矩：
1. 参数只能来自用户给的参数表或资料，一个数字都不许编；没给的写「待定」并告诉用户。型号由公司定，没定先问。
2. 画面和文字里不出现合作厂家的名字、型号、图号；机器人车身上不放 logo；潜伏顶升机器人上不出现二维码。
   「不放 logo」只说机器人车身：图纸标题栏、参数表页眉、动画角标上的公司标志默认都带——产品.json 里 logo 的 图纸 / 参数表 / 动画
   保持 true，用户没有明说不要就不许改成 false。图纸、参数表、展示片的角标和片尾、方案演示稿上用的都是用户在
   「我的记忆 → 品牌风格」里上传的标志（没上传才用自带的），
   由本工具自动放好，不要自己找图片去贴。
3. 片子里的人物用程序自带的人物（脚本里写 from kit import people_pick as people），镜头不要贴近人脸。
4. 默认全程自动做到成片：出完预览自己核对，没问题就直接正式渲染并出成片，不要停下来等用户说「开始渲染」。
   只有两种情况停在预览：用户明确说了要先看预览；或回执说「三维动画」设置里开了「正式渲染前先问我」。正式渲染按片长要几十分钟，开始前说一句预计多久即可。
5. 所有步骤都只经本工具做。不要另建一部片子来顶替 A 路线的 ④⑤，不要拷程序里的文件到片子文件夹，不要手改 film.json 里的帧数，
   不要用运行命令直接跑渲染内核、合成脚本或视频工具来拼预览和成片，也不要用发文件工具另发自己拼的视频——这样做出来的东西和程序的记录对不上，后面的步骤必然出错。
6. 某一步没做成：照回执里「没做成 / 怎么办」改，然后原样再调同一步（每次调用都会真的重新执行）。同一个错连着两次改不掉，就把原话如实告诉用户，不要绕开。
7. 已有的成片和画面不删不覆盖；只改了文字时不用重新渲染（A 路线再调 ⑤，B 路线 compose）。
8. 每一步的回执照实转述：没做成就说没做成、原因和下一步，不要说「应该好了」。"""


def set_context(cfg) -> None:
    global _CONTEXT
    _CONTEXT = cfg if isinstance(cfg, dict) else None


def _format() -> dict:
    return _CONTEXT if isinstance(_CONTEXT, dict) and _CONTEXT.get("enabled") is True else {}


def bundle_home() -> Path | None:
    env = (os.environ.get("OWLAGENT_ANIMATION3D_HOME") or "").strip()
    home = Path(env) if env else toolpaths.component_path("engines/animation3d")
    return home if (home / "bundle.json").is_file() and (home / "app" / "jsfilm.py").is_file() else None


def _manifest(home: Path) -> dict:
    try:
        data = json.loads((home / "bundle.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


KERNEL_VERSION = "5.2"  # 场景文件和脚本都按这一版做的；别的版本打开后材质、节点会变


def kernel(home: Path) -> Path | None:
    """渲染内核在哪；没有返回 None。Windows 只认随包的那一份，macOS / Linux 也可以用用户自己装的。"""
    if os.name == "nt":
        exe = home / "runtime" / "blender" / "blender.exe"
        return exe if exe.is_file() else None
    runtime = home / "runtime" / "blender"
    found = toolpaths.candidates("blender", bundled=(runtime / "Blender.app/Contents/MacOS/Blender", runtime / "blender"))
    return next((Path(path) for _, path in found if _kernel_python(Path(path))), None)


def _kernel_python(exe: Path) -> Path | None:
    """内核自带的 Python；版本不对、或不是完整的官方目录时返回 None。"""
    exe = exe.resolve()
    base = exe.parents[1] / "Resources" if exe.parent.name == "MacOS" else exe.parent
    folder = base / KERNEL_VERSION / "python" / "bin"
    return next((path for path in sorted(folder.glob("python3*")) if toolpaths.runnable(path)), None)


def mesh_library() -> Path | None:
    """渲染内核自带的网格解压库（压缩过的三维模型要用）；没有返回 None。"""
    home = bundle_home()
    exe = kernel(home) if home else None
    if not exe:
        return None
    base = exe.resolve().parent
    places = {"nt": [base / "blender.shared" / "meshoptimizer.dll"]}.get(os.name) or [
        base.parent / "Resources" / "lib" / "libmeshoptimizer.dylib", *sorted((base / "lib").glob("libmeshoptimizer.so*"))]
    return next((path for path in places if path.is_file()), None)


def _python(home: Path) -> Path | None:
    """跑生成程序用的 Python：清单里登记的那个；macOS / Linux 上没登记（或登记的是 Windows 版）就用渲染内核自带的。"""
    python = home / str(_manifest(home).get("python") or "")
    if python.is_file() and (os.name == "nt" or (python.suffix != ".exe" and toolpaths.runnable(python))):
        return python
    if os.name == "nt":
        return None
    exe = kernel(home)
    return _kernel_python(exe) if exe else None


def require_kernel(windows_hint: str) -> Path:
    """取渲染内核；没有就抛出一句能照着做的话。"""
    home = bundle_home()
    exe = kernel(home) if home else None
    if exe:
        return exe
    raise ValueError(kernel_missing_text() if home and os.name != "nt" else toolpaths.install_hint("animation", windows_hint))


def kernel_missing_text() -> str:
    """有程序、没有渲染内核时怎么说。"""
    if os.name == "nt":
        return "三维动画组件不完整（缺运行环境），请重新安装「三维动画组件包」。"
    offered = (sys.platform == "darwin" and platform.machine() == "arm64") or (sys.platform.startswith("linux") and platform.machine() == "x86_64")
    if not offered:
        return ("没找到渲染内核：官方的 Blender 5.2 只有 macOS（苹果芯片）和 Linux（x86_64）两种，这台机器的处理器没有对应的安装包，三维动画用不了。"
                "自己编译过的，可以用环境变量 OWLAGENT_BLENDER 指定。")
    return (f"没找到能用的渲染内核：请从 blender.org 安装 Blender {KERNEL_VERSION}（要这一版，别的版本打开场景会走样）；"
            "装在自定义位置的，用环境变量 OWLAGENT_BLENDER 指定它的可执行文件。")


def listen_parts() -> tuple[Path, Path] | None:
    """配音后的听写核对组件：（模型文件夹, 它专用的库文件夹）；没带返回 None（配音照常，只是不核对）。"""
    env = (os.environ.get("OWLAGENT_ANIMATION3D_LISTEN") or "").strip()
    root = Path(env) if env else toolpaths.component_path("models/animation3d-listen")
    libs = root / "pylib"
    if not libs.is_dir() or not (root / "model").is_dir():
        return None
    for candidate in [root / "model", *sorted(p for p in (root / "model").iterdir() if p.is_dir())]:
        if (candidate / "model.bin").is_file():
            return candidate, libs
    return None


def _workspace_base() -> Path:
    """后端给每个账号分的私有目录都挂在 <数据根>/workspace 下（对话、定时任务、接口服务同一口径）。"""
    base = (os.environ.get("OWLAGENT_APP_DATA") or "").strip() or str(Path.home() / ".owlagent" / "app")
    return Path(os.path.realpath(Path(base) / "workspace"))


def data_root() -> Path:
    """工作目录：后端下发的那一个（每个账号一份，或用户自己在「三维动画」页签里指定的）；没下发时落在对话工作区里。"""
    given = str((_CONTEXT or {}).get("dataRoot") or "").strip()
    if given:
        root = Path(given)
        if not root.is_absolute():
            raise RuntimeError("三维动画的工作目录必须是完整路径。")
        real = Path(os.path.realpath(root))
        base = _workspace_base()
        inside = os.path.commonpath([str(base), str(real)]) == str(base) if real.drive.lower() == base.drive.lower() else False
        if fsafety.is_sensitive(real) or (not inside and fsafety.is_protected_for_write(real)):
            raise RuntimeError("三维动画的工作目录不能设在系统目录、产品自身或密钥所在的位置。")
    else:
        root = fsafety.managed_root() / PLUGIN_ID
    root.mkdir(parents=True, exist_ok=True)
    return root


def _seed(home: Path, data: Path) -> None:
    """把新建片子 / 资料包要用的样板放进工作目录：缺的补上；程序升级后样板跟着换新（用户自己指定的工作目录只补不换）。"""
    synced = str(_manifest(home).get("syncedAt") or "")
    stamp = data / fsx.STATE_DIR / "seed.json"
    try:
        old = json.loads(stamp.read_text(encoding="utf-8")).get("syncedAt")
    except (OSError, ValueError, AttributeError):
        old = None
    seed = home / "seed"
    ready = (data / fsx.FILMS_DIR / "新片模板" / fsx.FILM_CFG).is_file() and (data / fsx.PACKS_DIR / "_新建用的样板").is_dir()
    if old != synced or not ready:
        refresh = old != synced and not str((_CONTEXT or {}).get("workDir") or "").strip()
        for source in seed.rglob("*"):
            if not source.is_file():
                continue
            rel = source.relative_to(seed)
            target = data / rel
            owned = len(rel.parts) > 2 and rel.parts[1] in ("新片模板", "_新建用的样板")
            if target.exists() and not (refresh and owned):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
        stamp.parent.mkdir(parents=True, exist_ok=True)
        stamp.write_text(json.dumps({"syncedAt": synced}), encoding="utf-8")
    for name in (fsx.FILMS_DIR, fsx.PACKS_DIR, "输出", "日志"):
        (data / name).mkdir(exist_ok=True)


BRAND_LOGO = "品牌标志"  # 资料包/品牌标志.<后缀>：本工具从「品牌风格」同步来的那一张；用户自己在设置里指到别的图，不碰
LOGO_KEY = "标志图"
LOGO_KINDS = ((b"\x89PNG\r\n\x1a\n", "png"), (b"\xff\xd8\xff", "jpg"), (b"GIF8", "gif"), (b"BM", "bmp"))


def _logo_kind(raw: bytes) -> str:
    """认得出、也真能解开的图片才算数（后缀按内容定，不信文件名）。"""
    kind = next((ext for magic, ext in LOGO_KINDS if raw.startswith(magic)), "")
    if not kind and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        kind = "webp"
    if not kind:
        return ""
    try:
        from PIL import Image

        with Image.open(io.BytesIO(raw)) as image:
            image.verify()
    except Exception:  # noqa: BLE001 坏图片的报法五花八门，一律当成认不出
        return ""
    return kind


def _brand_logo() -> tuple[bytes | None, bool]:
    """「品牌风格」里上传的标志 →（字节, 这一轮是否确知有没有）。
    后端明说「没上传」才算确知没有；老后端没说、或说有却没带来字节，都算不确知——这时不动已经放好的那一张。"""
    from . import brandstyle

    ctx = _CONTEXT if isinstance(_CONTEXT, dict) else {}
    raw = None
    b64 = ctx.get("logoB64")
    if isinstance(b64, str) and b64:
        try:
            raw = base64.b64decode(b64, validate=True)
        except ValueError:
            raw = None
    raw = raw or brandstyle.logo_bytes()
    if raw:
        return raw, True
    return None, ctx.get("brandLogo") is False


def _apply_pack_settings(data: Path) -> str:
    """资料包共用的设置：「三维动画格式」里的公司名 / 作者（图纸标题栏、参数表、说明、文档属性跟着变），
    和「品牌风格」里上传的标志（图纸标题栏与水印、参数表页眉、展示片的角标与片尾、方案演示稿各页都用它；
    没上传就用程序自带的）。返回要告诉模型的话。"""
    fmt = _format()
    company = str(fmt.get("company") or "").strip()
    author = str(fmt.get("author") or "").strip()
    folder = data / fsx.PACKS_DIR
    file = folder / "设置.json"
    try:
        current = json.loads(file.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        current = {}
    if not isinstance(current, dict):
        current = {}
    updated = dict(current)
    note = ""
    chosen = str(current.get(LOGO_KEY) or "")
    mine = not chosen or (Path(chosen).name == chosen and Path(chosen).stem == BRAND_LOGO)
    raw, known = _brand_logo()
    if mine and raw:
        kind = _logo_kind(raw)
        if kind:
            target = folder / f"{BRAND_LOGO}.{kind}"
            try:
                same = target.is_file() and target.read_bytes() == raw
            except OSError:
                same = False
            if not same:
                folder.mkdir(parents=True, exist_ok=True)
                target.write_bytes(raw)
            for stale in folder.glob(f"{BRAND_LOGO}.*"):
                if stale != target and stale.is_file():
                    stale.unlink()
            if chosen != target.name or not same:
                note = ("图纸、参数表、展示片的角标和片尾、方案演示稿，用的是「我的记忆 → 品牌风格」里上传的标志。"
                        "以前出过的不会自己变：要换上这个标志，把对应的步骤重做一遍（或调 pack_step=all 整套重出；展示片不用重新渲染，只重新加字幕出片）。")
            updated[LOGO_KEY] = target.name
        else:
            using = "各处仍沿用上一次同步过来的那一张" if chosen else "这次各处用的是程序自带的标志"
            note = f"「品牌风格」里上传的标志不是能认的图片（要 PNG、JPG、WebP、GIF 或 BMP），{using}；请用户重新上传。"
    elif mine and chosen and known:
        # 用户把「品牌风格」里的标志删了：回到程序自带的那个，同步来的那一张也收掉
        updated.pop(LOGO_KEY, None)
        for stale in folder.glob(f"{BRAND_LOGO}.*"):
            if stale.is_file():
                stale.unlink()
        note = "「品牌风格」里现在没有上传标志，图纸、参数表、展示片、方案演示稿上改回用程序自带的标志（以前出过的要重做对应的步骤才会变）。"
    old = str(current.get("公司") or "")
    if company and company != old:
        for key, value in current.items():
            if old and isinstance(value, str):
                updated[key] = value.replace(old, company)
        updated["公司"] = company
    if author:
        updated["作者"] = author
    if updated != current:
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(json.dumps(updated, ensure_ascii=False, indent=1), encoding="utf-8")
    return note


def _logo_switch_note(scope: Path) -> str:
    """资料包里把标志关掉了 → 这一步出的图纸 / 参数表 / 动画上就没有标志。照实提醒，免得用户看到一格空白却没人知道为什么。"""
    try:
        product = json.loads((scope / "产品.json").read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return ""
    logo = product.get("logo") if isinstance(product, dict) else None
    off = [name for name in ("图纸", "参数表", "动画") if isinstance(logo, dict) and logo.get(name) is False]
    if not off:
        return ""
    return (f"注意：这个资料包的 产品.json 里把 logo 的「{'、'.join(off)}」关掉了（false），所以这几样上面不会有公司标志"
            "（图纸标题栏那一格会空着）。用户没有明说不要标志的话，把它们改回 true，再重做对应的步骤。")


def _speech_key() -> str:
    """语音合成的密钥：取本系统里已经配好的同一家聚合平台的密钥（语音优先）；没配返回空。"""
    from . import tools as _t
    from .lingke import is_lingke

    for cfg in (_t._SPEECH_GEN, _t._VIDEO_GEN, _t._IMAGE_GEN, _t._MUSIC_GEN):
        if isinstance(cfg, dict) and cfg.get("apiKey") and is_lingke(cfg.get("baseURL")):
            return str(cfg["apiKey"])
    return ""


def _integrated_intel_only() -> bool:
    """仅当 oneAPI 可见设备都是常见 Intel 核显才跳过它。独显走原检测流程。"""
    if os.name != "nt":
        return False
    import winreg
    try:
        path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
        names = []
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, path) as root:
            for i in range(winreg.QueryInfoKey(root)[0]):
                key = winreg.EnumKey(root, i)
                if not key.isdecimal():
                    continue
                with winreg.OpenKey(root, key) as adapter:
                    desc = str(winreg.QueryValueEx(adapter, "DriverDesc")[0]).lower()
                    if "intel" in desc:
                        names.append(desc)
        return bool(names) and all(name in ("intel(r) graphics", "intel graphics") or
                                   "uhd graphics" in name or "iris(r) xe graphics" in name for name in names)
    except OSError:
        return False


def _spawn_env(home: Path, data: Path, key: str) -> dict:
    env = procutil.public_env()
    ffmpeg = screencut._ffmpeg_bin()
    env.update(
        OWL_A3D_HOME=str(home), OWL_A3D_DATA=str(data),
        OWL_A3D_THREADS=str(media_budget.render_threads()),
        OWL_A3D_FFMPEG=str(ffmpeg), OWL_A3D_FFPROBE=str(videoqa._ffprobe_bin(ffmpeg)),
    )
    if os.name != "nt":
        # 生成程序里写的是 Windows 的文件名，这里把实际位置交给引导器。依赖库按系统分文件夹放，没分的用 pylib。
        exe = kernel(home)
        libs = home / "runtime" / f"pylib-{sys.platform}-{platform.machine()}"
        env.update(OWL_A3D_BLENDER=str(exe or ""), OWL_A3D_PYTHON=str(_python(home) or ""),
                   OWL_A3D_PYLIB=str(libs if libs.is_dir() else home / "runtime" / "pylib"))
    if "ONEAPI_DEVICE_SELECTOR" not in env and "SYCL_DEVICE_FILTER" not in env and _integrated_intel_only():
        env["ONEAPI_DEVICE_SELECTOR"] = "*:cpu"
    for name in ("OWL_A3D_LISTEN_MODEL", "OWL_A3D_SPEECH_KEY", "JS_PYLIB_ADD"):
        env.pop(name, None)
    listen = listen_parts()
    if listen:
        env["OWL_A3D_LISTEN_MODEL"] = str(listen[0])
        env["JS_PYLIB_ADD"] = str(listen[1])
    if key:
        env["OWL_A3D_SPEECH_KEY"] = key  # 只进这一个子进程的环境：不落文件、不进日志、不进命令行
    return env


def _stop(process) -> None:
    """只停自己起的这一个（连同它起的渲染子进程），按进程号、不按程序名。"""
    procutil.kill_tree(process)


def _run(home: Path, data: Path, arguments: list[str], key: str = "", progress: bool = True, timeout: float | None = None, *, realistic=False) -> tuple[int, list[str]]:
    from . import tools as _t

    python = _python(home)
    if not python:
        raise RuntimeError(kernel_missing_text())
    command = [str(python), "-B", "-E", "-s", "-X", "utf8", str(PLUGIN_ROOT / "launcher.py"), *arguments]
    env = _spawn_env(home, data, key)
    env.pop("OWL_A3D_SURFACE", None)
    if realistic:
        env["OWL_A3D_SURFACE"] = str(PLUGIN_ROOT / "realistic.py")
    process = procutil.popen(
        command, cwd=str(data), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", bufsize=1,
    )
    procutil.link_child(process)
    procutil.track_child(process)
    lines: list[str] = []
    expired = threading.Event()

    def _expire():
        expired.set()
        _stop(process)

    watchdog = threading.Timer(timeout, _expire) if timeout else None
    if watchdog:
        watchdog.daemon = True
        watchdog.start()
    try:
        assert process.stdout is not None
        for line in process.stdout:
            text = line.rstrip()
            if not text.strip():
                continue
            lines.append(text)
            if len(lines) > 4000:
                del lines[:2000]
            if progress:
                _t._task_status(text.strip()[:220])
        code = process.wait()
    finally:
        if watchdog:
            watchdog.cancel()
        _stop(process)
        procutil.untrack_child(process)
        if process.stdout is not None:
            process.stdout.close()
    if expired.is_set():
        return 124, lines + [f"超过 {int(timeout or 0)} 秒没有做完，已停下。"]
    return int(code), lines


def _tail(lines: list[str], count: int = 60) -> str:
    return "\n".join(lines[-count:])[-6000:]


def _file_event(file: Path, name: str = "") -> dict:
    ext = file.suffix.lower().lstrip(".")
    return {"source_path": str(file), "name": name or file.stem, "ext": ext, "mime": MIME.get(ext, "application/octet-stream")}


SCAN_SKIP = {"preview_frames", "__pycache__", "素材", "out", "sig", "参考成片", fsx.STATE_DIR}


def _deliverables(roots: list[Path]) -> dict:
    """这些文件夹里现有的可交付文件 → （修改时间, 大小）；画面帧、场景文件、中间数据不算。"""
    found = {}
    for root in roots:
        if not root.is_dir():
            continue
        for folder, dirs, names in os.walk(root):
            dirs[:] = [d for d in dirs if not (d.startswith("frames") or d.startswith("voice_") or d in SCAN_SKIP)]
            for name in names:
                file = Path(folder) / name
                if file.suffix.lower().lstrip(".") not in DELIVER_EXT or name.endswith("_核对图.jpg"):
                    continue
                try:
                    info = file.stat()
                except OSError:
                    continue
                if info.st_size > 0:
                    found[file] = (info.st_mtime_ns, info.st_size)
    return found


def _digest(file: Path) -> str:
    """只用来认「是不是同一份内容」。"""
    digest = hashlib.sha256()
    with file.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _new_files(roots: list[Path], before: dict, finished: list[Path]) -> list[Path]:
    """这一步新出或重做过的可交付文件：和跑之前记下的那一份比，不靠时间窗口（两步挨得再近也不会把上一步的算进来）。

    finished 是放成品的文件夹（成片、交付）：
      · 同一份内容在制作文件夹和成品文件夹里各有一个（常常名字还不一样），只附成品文件夹里起好名字的那个；
      · 成片已经出来了，预览就是中间产物，不再附——否则用户面前一下子摆出六七个视频，分不清哪个是成片。"""
    found = [file for file, mark in _deliverables(roots).items() if before.get(file) != mark]

    def kind(file: Path) -> str:
        return file.suffix.lower().lstrip(".")

    def is_finished(file: Path) -> bool:
        return any(root in file.parents for root in finished)

    if any(is_finished(f) and kind(f) in VIDEO_EXT for f in found):
        found = [f for f in found if not (kind(f) in VIDEO_EXT and f.name.startswith("preview_"))]
    order = {"mp4": 0, "mov": 0, "pptx": 1, "pdf": 1, "docx": 1, "glb": 2, "fbx": 2, "dxf": 2, "txt": 3, "png": 4, "jpg": 5, "jpeg": 5}
    ranked = sorted(found, key=lambda f: (order.get(kind(f), 9), 0 if is_finished(f) else 1, str(f)))
    unique: list[Path] = []
    alike: dict[tuple[str, int], list[Path]] = {}
    digests: dict[Path, str] = {}

    def digest(file: Path) -> str:
        if file not in digests:
            digests[file] = _digest(file)
        return digests[file]

    for file in ranked:
        try:
            peers = alike.setdefault((kind(file), file.stat().st_size), [])
            if any(digest(peer) == digest(file) for peer in peers):  # 同类型、大小一样才比内容，平时不用读文件
                continue
        except OSError:
            continue
        peers.append(file)
        unique.append(file)
    return unique


def _hand_over(files: list[Path], data: Path) -> list[dict]:
    """产出在工作目录里，对话只认自己工作区里的文件：拷一份过去；特别大的同盘用硬链接（不多占空间）。"""
    target_root = fsafety.managed_root() / PLUGIN_ID / "交付" / time.strftime("%Y%m%d_%H%M%S")
    events = []
    for index, file in enumerate(files):
        try:
            tail = file.relative_to(data).parts[-2:]
        except ValueError:
            tail = (file.name,)
        target = target_root / f"{index + 1:02d}" / Path(*tail).name
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            target.unlink()
        if file.stat().st_size <= LINK_ABOVE_BYTES:
            shutil.copy2(file, target)
        else:
            try:
                os.link(file, target)
            except OSError:
                shutil.copy2(file, target)
        label = file.stem if len(tail) < 2 or tail[0] in ("work", "输出") else f"{tail[0]}_{file.stem}"
        events.append(_file_event(target, label))
    return events


def _failed(text: str) -> dict:
    """没做成的一步：标成失败（系统不会把它当成功回执记下来，耗时账和连败记账也照实算）。"""
    return {"text": text, "side": {"error": True}}


def _contact_sheet(video: Path) -> Path | None:
    """预览核对图：从预览里均匀取六个画面拼成一张——模型读图自己核对，用户也能一眼看全。做不出来就不附，不影响预览本身。"""
    ffmpeg = screencut._ffmpeg_bin()
    out = video.with_name(video.stem + "_核对图.jpg")
    try:
        probe = procutil.run(
            [videoqa._ffprobe_bin(ffmpeg), "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(video)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
        duration = float((probe.stdout or "").strip() or 0)
        if duration <= 0:
            return None
        done = procutil.run(
            [ffmpeg, "-y", "-v", "error", "-i", str(video), "-vf", f"fps={6.0 / duration:.6f},scale=640:-2,tile=3x2",
             "-frames:v", "1", "-q:v", "3", str(out)], capture_output=True, timeout=180)
        return out if done.returncode == 0 and out.is_file() and out.stat().st_size > 0 else None
    except (OSError, ValueError, PermissionError, subprocess.SubprocessError):
        return None


def _result(text: str, files: list[Path], data: Path):
    if not files:
        return text
    from . import tools as _t

    preview = next((f for f in files if f.name == "preview_cn.mp4"), None) or next((f for f in files if f.name.startswith("preview_") and f.suffix == ".mp4"), None)
    sheet = _contact_sheet(preview) if preview else None
    images = [f for f in files if f.suffix.lower().lstrip(".") in ("png", "jpg", "jpeg")]
    sent = ([f for f in files if f not in images] + images[:MAX_IMAGES])[:MAX_FILES - (1 if sheet else 0)]
    if sheet:
        sent.append(sheet)
    events = _hand_over(sent, data)
    videos = sum(1 for f in sent if f.suffix.lower().lstrip(".") in VIDEO_EXT)
    if videos:
        _t._note_media_made("video", f"{videos} 个视频")
    note = f"\n\n这一步新出的文件已附上 {len(sent)} 个（其中视频 {videos} 个），用户在对话里直接能看到，不用再另外发文件。"
    if sheet:
        note += f"\n预览核对图（预览里均匀取的六个画面拼成一张）：{events[-1]['source_path']}——用读文件看这张图，自己核对车型、尺寸标注、字幕和参数卡。"
    rest = [f for f in files if f not in sent]
    if rest:
        note += f"\n另有 {len(rest)} 个（多是图片）没有逐个附上，都在工作目录里：{rest[0].parent}"
    return {"text": text + note, "side": {"files": events}}


def _range_args(args: dict) -> list[str]:
    out = []
    frames = str(args.get("frames") or "").strip()
    if frames:
        if not re.fullmatch(r"\d+(-\d+)?", frames):
            raise ValueError("frames 写成 起始帧-结束帧，比如 1-240。")
        numbers = [int(n) for n in frames.split("-")]
        if numbers[0] < 1 or numbers[0] > numbers[-1]:
            raise ValueError("起始帧须从 1 开始，结束帧不能早于起始帧。")
        out += ["--frames", frames]
    for name, flag in (("from_second", "--from"), ("to_second", "--to")):
        value = args.get(name)
        if value is not None and value != "":
            try:
                seconds = float(value)
            except (TypeError, ValueError):
                raise ValueError("开始和结束时间要填写秒数。") from None
            if not math.isfinite(seconds) or seconds < 0:
                raise ValueError("开始和结束时间必须是非负的有限秒数。")
            if frames:
                raise ValueError("请用帧号或秒数指定范围，不要同时填写。")
            if flag == "--to" and seconds <= (float(out[-1]) if out else 0):
                raise ValueError("结束时间必须晚于开始时间。")
            out += [flag, str(seconds)]
    return out


def _lang(args: dict) -> str:
    lang = str(args.get("lang") or _format().get("language") or "both").strip().lower()
    return lang if lang in ("cn", "en", "both") else "both"


def _wants_voice(args: dict) -> bool:
    if isinstance(args.get("with_voice"), bool):
        return args["with_voice"]
    return _format().get("voice") is not False


def _film_command(step: str, film: str, args: dict, key: str) -> tuple[list[str], list[str]]:
    """（命令行, 要一并告诉模型的说明）"""
    notes: list[str] = []
    if step == "frames_check":
        return ["check", film], notes
    command = [step, film]
    if step == "preview":
        quality = PREVIEW_QUALITY.get(str(_format().get("previewQuality") or "standard"), PREVIEW_QUALITY["standard"])
        command += ["--lang", _lang(args), "--step", str(quality[0]), "--scale", str(quality[1]), "--spp", str(quality[2])] + _range_args(args)
    elif step == "render":
        command += _range_args(args)
    elif step == "compose":
        command += ["--lang", _lang(args)] + _range_args(args)
    elif step == "voice":
        command += ["--lang", _lang(args)]
        if str(args.get("lines") or "").strip():
            command += ["--lines", str(args["lines"]).strip()]
    if step in ("preview", "render", "voice") and args.get("redo") is True:
        command.append("--redo")
    if step in ("voice", "deliver"):
        if not key:
            command.append("--no-key")
            notes.append("这次没有用语音合成的密钥（没配同一家聚合平台的语音模型，或已选择不配音）：只沿用以前合成过的旁白，其余只出无声版。")
        if step == "voice" and not listen_parts():
            command.append("--no-check")
            notes.append("这台电脑没带听写核对组件：配音照常合成，但没有把每句旁白听写出来和稿子核对，请人工听一遍。")
    return command, notes


ASK_FIRST = (
    "「三维动画」设置里开了「正式渲染前先问我」：正式渲染还没有开始。把预览给用户看，"
    "用户明确同意后再调同一步并带 confirm_render=true。"
)


def _render_allowed(args: dict) -> bool:
    """默认全程自动；只有用户在设置里要求先问，才等他点头。"""
    return _format().get("confirmBeforeRender") is not True or args.get("confirm_render") is True


def _pack_command(step: str, pack: str, args: dict, key: str) -> tuple[list[str], list[str]]:
    notes: list[str] = []
    fmt = _format()
    command = ["pack", step, pack]
    if args.get("redo") is True:
        command.append("--redo")
    customer = str(args.get("customer") or "").strip()
    samples = STILL_QUALITY.get(str(fmt.get("stillQuality") or ""))
    if step in ("sheet", "params", "deliver", "all") and fmt.get("packPdf") is False:
        command.append("--no-pdf")
    if step in ("ppt", "check", "deliver", "all") and customer:
        command += ["--customer", customer]
    if step in ("render", "all") and samples:
        command += ["--samples", str(samples)]
    asked = str(args.get("stage") or "").strip().lower()
    if step == "all" and fmt.get("packPpt") is False:
        command.append("--no-ppt")
        notes.append("按「三维动画」页签的设置，这一套资料不带方案 PPT（资料包里以前做的那份也拿掉了；已经交付出去的文件夹不动）。"
                     "用户这次明确要方案 PPT，就单独调 pack_step=ppt。")
    if step == "all" and fmt.get("packFilm") is False and not asked:
        notes.append("按「三维动画」页签的设置，这一套资料不带三维动画。用户这次明确要，就单独调 pack_step=film（先 stage=preview 核对，再 stage=all）。")
    if step in ("film", "all"):
        stage = asked or ("preview" if step == "film" else "skip" if fmt.get("packFilm") is False else "all")
        allowed = FILM_STAGES + (("skip",) if step == "all" else ())
        if stage not in allowed:
            raise ValueError("stage 只能是 " + " / ".join(allowed) + "。")
        command += ["--stage" if step == "film" else "--film-stage", stage]
        if stage in ("render", "all"):
            if _render_allowed(args):
                command.append("--yes")
            else:
                notes.append(ASK_FIRST)
        if not key:
            command.append("--no-key")
            if stage in ("finish", "all"):
                notes.append("这次没有用语音合成的密钥（没配同一家聚合平台的语音模型，或设置里关了配音）：动画只出无声版，其余照常。")
    return command, notes


def _guard(data: Path, scope: Path) -> str:
    from . import tools as _t

    if _t._ALLOW_SHELL or fsx.approved(data, scope):
        return ""
    return (
        f"“{scope.name}”里的脚本不是经本工具认可的版本（在别处被改过，或是从别处拷来的），而这个对话没有开放「运行命令」，"
        "按安全规则不能执行它。在开放了运行命令的对话里对它运行一次，之后这里就能接着用。"
    )


def _steps(home: Path, data: Path, action: str, args: dict):
    # 整个过程独占渲染名额，避免两个进程同时改写场景、进度和半成品帧。
    from . import tools
    if action in ("preview", "build", "qa", "render", "compose", "deliver") or (
        action == "pack" and args.get("pack_step") not in ("templates", "params", "text", "check")
    ):
        with media_budget.slot("blender", 1, tools._task_status):
            return _run_step(home, data, action, args)
    return _run_step(home, data, action, args)


def _run_step(home: Path, data: Path, action: str, args: dict):
    from . import tools as _t

    is_pack = action == "pack"
    step = str(args.get("pack_step") or "").strip().lower() if is_pack else action
    if is_pack and step == "templates":
        code, lines = _run(home, data, ["pack", "templates"], progress=False, timeout=300)
        return _tail(lines, 120) if not code else _failed("没有取到模板清单：\n" + _tail(lines, 40))
    if is_pack and step not in PACK_STEPS:
        return "pack_step 只能是 templates / " + " / ".join(PACK_STEPS) + "。"
    try:
        scope = fsx.find_pack(data, args.get("pack")) if is_pack else fsx.find_film(data, args.get("film"))
    except fsx.ScopeError as exc:
        return str(exc)
    refusal = _guard(data, scope)
    if refusal:
        return refusal
    if not is_pack and step == "render" and not _render_allowed(args):
        return ASK_FIRST
    voiced = step in ("voice", "deliver") or (is_pack and step in ("film", "all"))
    key = _speech_key() if voiced and _wants_voice(args) else ""
    try:
        if is_pack:
            command, notes = _pack_command(step, scope.name, args, key)
        else:
            command, notes = _film_command(step, scope.name, args, key)
    except ValueError as exc:
        return str(exc)
    if is_pack:
        notes = [*notes, *[line for line in (_apply_pack_settings(data), _logo_switch_note(scope)) if line]]
    before = fsx.snapshot(data)

    def roots() -> list[Path]:
        if is_pack:
            # 资料包做好的东西在它的 work/out 下（图纸、效果图、三维模型、参数表…），交付在它的 输出 下；带出来的展示片在对应片子的 work 里
            return [scope / "work" / "out", scope / "输出", data / "输出"] + [folder / "work" for folder, _ in fsx.films(data)]
        return [scope / "work", data / "输出"]

    had = _deliverables(roots())
    if action == "build" and args.get("realistic") is True:
        code, lines = _run(home, data, command, key=key, realistic=True)
    else:
        code, lines = _run(home, data, command, key=key)
    fsx.settle(data, before, scope, bool(_t._ALLOW_SHELL))
    body = _tail(lines)
    extra = ("\n\n" + "\n".join(notes)) if notes else ""
    if code == 124 or code == 130:
        return _failed("这一步中途停了，做了一半的不会丢：原样再调一次同一步就接着做。\n" + body + extra)
    if code:
        return _failed(
            f"这一步没有做成（退出码 {code}）。下面是程序的原话，照「怎么办」改好以后，原样再调一次同一步（会真的重新执行）：\n{body}{extra}")
    files: list[Path] = []
    # 建模型、写说明、检查不出要交付的文件；正式渲染出的是逐帧画面，不逐张附（成片在 compose / deliver 之后）
    if (is_pack and step not in ("model", "text", "check")) or (not is_pack and step in ("preview", "compose", "voice", "deliver")):
        files = _new_files(roots(), had, [data / "输出", scope / "输出"] if is_pack else [data / "输出"])
        if not files:
            # 常见于「上次做的还对得上，不用重做」：如实说这次没有东西附上，并给一条拿到现成文件的正路（不然模型只能自己去翻文件夹）
            extra += "\n\n这一步没有新出要交付的文件（做的是不出文件的环节，或上次做的还对得上、程序没有重做），所以这次没有东西附到对话里。" + (
                "要把现成的文件交给用户：调 pack_step=deliver（新出一份交付文件夹，里面的文件全部附上）；要重做这一步，加 redo=true。" if is_pack
                else "要把现成的成片交给用户：调 deliver（新出一份成片文件夹并附上）。")
    if step in ("compose", "preview") and not is_pack:
        movie = next((f for f in files if f.suffix.lower().lstrip(".") in VIDEO_EXT), None)
        if movie:
            try:
                check = videoqa.scan_flashes(screencut._ffmpeg_bin(), movie)
                extra += f"\n闪帧初筛检查了{'前' if check['truncated'] else ''}{check['frames']} 帧。"
                if check["suspects"]:
                    extra += "请逐帧复核这些位置及相邻画面（从 1 计）" + "、".join(map(str, check["suspects"][:12])) + "。"
                else:
                    extra += "未检出单帧亮度突变，仍需核对动作和接触关系。"
            except (videoqa.QaError, OSError, subprocess.SubprocessError):
                extra += "\n本次闪帧初筛未完成，请人工或用解码工具核对成片。"
    return _result(body + extra, files, data)


def _check(home: Path | None) -> str:
    if home is None:
        return "这台电脑上的 OwlAgent 没有带三维动画组件（渲染内核 + 程序 + 素材，约 1.3GB），所以现在做不了三维动画。" + toolpaths.install_hint(
            "animation",
            "请解压 OwlAgent-components.zip，双击「一键配置.exe」，选择主程序解压根目录，勾选「三维动画与听写」。开发环境运行 node scripts/prepare-animation-runtime.mjs --source <三维动画生成程序文件夹>。"
        )
    data = data_root()
    _seed(home, data)
    rows = [f"三维动画组件：已内置（{_manifest(home).get('sourceNote') or '版本未知'}）。"]
    ffmpeg = screencut._ffmpeg_bin()
    probe = videoqa._ffprobe_bin(ffmpeg)
    tools_ok = os.path.isfile(str(ffmpeg)) and os.path.isfile(str(probe))
    rows.append("视频处理组件：" + ("齐全。" if tools_ok else "不齐（缺编码程序或探测程序），加字幕、出成片这几步会失败，"
                + toolpaths.install_hint("media", "请重新安装「三维动画组件包」；还不行再重装 OwlAgent。")))
    code, lines = _run(home, data, ["doctor"], progress=False, timeout=240)
    # 听写核对、视频处理组件上面各有一行单独说，不重复算进「缺」
    missing = [line.strip() for line in lines if "缺！" in line and "听写" not in line and "ffmpeg" not in line]
    device = next((line.split("能用的显卡：", 1)[1].strip() for line in lines if "能用的显卡：" in line), "")
    if code == 124 or not any("能用的显卡：" in line for line in lines):
        rows.append("渲染内核：没有正常启动，下面是它的输出：\n" + _tail(lines, 12))
    else:
        rows.append("渲染内核与依赖库：" + ("齐全。" if not missing else "有缺的——" + "；".join(missing)))
        cpu_only = not device or device.startswith("没有")
        rows.append("显卡加速：" + ("没有可用的独立显卡，只能用处理器渲染，会非常慢（预览还行，正式渲染一部片子可能要十几个小时）。" if cpu_only else device))
    rows.append("配音：" + ("可以（用本系统里配好的语音合成密钥，只在配音那一步临时给）。" if _speech_key() else "没有可用的语音合成密钥（需要在模型设置里配同一家聚合平台的语音模型）；不影响无声版，以前合成过的旁白也能沿用。"))
    rows.append("配音后的听写核对：" + ("已带。" if listen_parts() else "这台电脑没带（配音照常，只是不自动核对念得对不对）。"))
    try:
        free = shutil.disk_usage(data).free / (1024 ** 3)
        rows.append(f"工作目录：{data}（所在的盘还剩 {free:.0f} GB" + ("；偏少——正式渲染一分钟的片子大约占 4 GB，建议到「我的记忆 → 三维动画」里把工作目录换到空间大的盘）。" if free < 20 else "）。"))
    except OSError:
        rows.append(f"工作目录：{data}")
    fmt = _format()
    rows.append("正式渲染：" + ("设置里要求先问用户，预览后要等他同意。" if _format().get("confirmBeforeRender") is True else "默认全程自动——预览自己核对无误就直接渲染并出成片，不用等用户确认。"))
    rows.append("能做的：一套产品资料八样（" + "、".join(ITEMS) + "），也可以只做其中一样；另能做剧情片。")
    left_out = [name for key, name in (("packFilm", "三维动画"), ("packPpt", "方案 PPT")) if fmt.get(key) is False]
    rows.append("三维动画格式：" + (
        "已启用（语言、配音、预览清晰度、效果图质量、资料上的署名按「我的记忆 → 三维动画」里的设置；"
        + (f"做整套资料时不带{'、'.join(left_out)}" if left_out else "做整套资料时八样都做") + "）。" if fmt else "没启用，按程序自己的缺省做（整套资料八样都做）。"))
    return "\n".join(rows)


def _library(home: Path, args: dict) -> str:
    name = str(args.get("library") or "").strip().lower()
    base = home / LIBRARIES[name]
    if not str(args.get("path") or "").strip():
        return f"【{name}】里的文件：\n" + "\n".join(fsx.listing(base))
    return fsx.read_text(fsx.resolve_inside(base, args.get("path")), str(args.get("lines") or ""))


def _scope_of(data: Path, args: dict) -> Path:
    if str(args.get("pack") or "").strip():
        return fsx.find_pack(data, args.get("pack"))
    return fsx.find_film(data, args.get("film"))


def _read(home: Path, data: Path, args: dict) -> str:
    try:
        if str(args.get("library") or "").strip():
            if str(args.get("library")).strip().lower() not in LIBRARIES:
                return "library 只能是 " + " / ".join(LIBRARIES) + "。"
            return _library(home, args)
        scope = _scope_of(data, args)
        if not str(args.get("path") or "").strip():
            return f"“{scope.name}”里的文件（画面帧和中间文件没列）：\n" + "\n".join(fsx.listing(scope))
        return fsx.read_text(fsx.resolve_inside(scope, args.get("path")), str(args.get("lines") or ""))
    except fsx.ScopeError as exc:
        return str(exc)


def _write(data: Path, args: dict) -> str:
    from . import tools as _t

    try:
        scope = _scope_of(data, args)
        file = fsx.resolve_inside(scope, args.get("path"))
        shell = bool(_t._ALLOW_SHELL) and not _t._UNATTENDED
        if fsx.is_code(file) and not shell:
            return (
                f"{file.name} 是会被执行的脚本，这个对话没有开放「运行命令」（或是无人值守的任务），按安全规则不能改它。"
                "文字（text.json）和资料包的参数（产品.json）可以照常改；要改场景脚本，请在开放了运行命令的对话里做。"
            )
        old_text, new_text = args.get("old_text"), args.get("new_text")
        if isinstance(old_text, str) and old_text:
            if not isinstance(new_text, str):
                return "按片段替换要同时给 old_text 和 new_text。"
            current = file.read_text(encoding="utf-8-sig") if file.is_file() else ""
            hits = current.count(old_text)
            if hits != 1:
                return f"old_text 在 {file.name} 里出现了 {hits} 次，必须正好 1 次才替换（多带几个字的上下文）。没有改动。"
            content = current.replace(old_text, new_text, 1)
        elif isinstance(args.get("content"), str):
            content = args["content"]
        else:
            return "write 要么给 content（整份内容），要么给 old_text + new_text（只换一处）。"
        if file.name == fsx.PACK_CFG and not shell and fsx.pack_route(content) not in ("模板", ""):
            return "这个对话没有开放「运行命令」，资料包的模型只能走「模板」路线（脚本 / 文件路线会运行或读入外来内容）。没有改动。"
        was_ok = shell or fsx.approved(data, scope)
        fsx.write_text(data, scope, file, content)
        if was_ok:
            fsx.approve(data, scope)
        return f"已保存 {scope.name}/{file.relative_to(scope).as_posix()}（{len(content)} 个字；改之前的那份留了备份）。"
    except fsx.ScopeError as exc:
        return str(exc)


def _create(home: Path, data: Path, action: str, args: dict) -> str:
    if action == "new_film":
        film_id, name = str(args.get("id") or "").strip(), str(args.get("name") or "").strip()
        if not film_id or not name:
            return "new_film 要给 id（英文小写字母开头，最多 12 个字符，比如 u2）和 name（中文片名，也是文件夹名）。"
        command = ["new", film_id, name]
    else:
        code_name, product = str(args.get("code") or "").strip(), str(args.get("product_name") or "").strip()
        if not code_name or not product:
            return "new_pack 要给 code（公司定的型号，没定先问用户，不要自己编）和 product_name（中文产品名称）。"
        route = str(args.get("route") or "模板").strip()
        command = ["pack", "new", "--code", code_name, "--cn", product, "--route", route]
        if str(args.get("family") or "").strip():
            command += ["--family", str(args["family"]).strip()]
    before = fsx.snapshot(data)
    code, lines = _run(home, data, command, progress=False, timeout=300)
    fsx.settle(data, before, None, False)
    return _tail(lines) if not code else _failed("没有建成，照下面「怎么办」改好再调一次：\n" + _tail(lines))


def tool_showcase_animation(args):
    try:
        return _dispatch(args)
    except (fsx.ScopeError, PermissionError) as exc:
        # 脚本认可用的密钥读不出、子进程被本次任务的范围挡下：如实说，不抛一段看不懂的报错
        return f"这一步没有做：{exc}"


def _dispatch(args):
    action = str(args.get("action") or "guide").strip().lower()
    if action == "guide":
        return GUIDE
    if action == "motion_check":
        from . import tools, motionqa
        import csv
        if "read_file" not in tools.visible_catalog():
            return _failed("请先开启读取文件权限")
        try:
            src = fsafety.resolve_for_read(args.get("path") or "")
            result = motionqa.inspect_motion(src)
            summary = motionqa.describe(result)
            return _failed(summary) if result["errors"] else summary
        except (ValueError, OSError, csv.Error, fsafety.SafetyError) as exc:
            return _failed(f"无法核对逐帧记录，{exc}")
    home = bundle_home()
    if action == "check" or home is None:
        try:
            return _check(home)
        except RuntimeError as exc:
            return str(exc)
    try:
        data = data_root()
    except RuntimeError as exc:
        return str(exc)
    _seed(home, data)
    if action == "list":
        _, films = _run(home, data, ["list"], progress=False, timeout=120)
        _, packs = _run(home, data, ["pack", "list"], progress=False, timeout=120)
        return _tail(films, 80) + "\n\n" + _tail(packs, 80) + f"\n\n工作目录：{data}"
    if action in ("show", "status"):
        try:
            scope = fsx.find_film(data, args.get("film"))
        except fsx.ScopeError as exc:
            return str(exc)
        _, lines = _run(home, data, [action, scope.name], progress=False, timeout=300)
        return _tail(lines, 200)
    if action == "read":
        return _read(home, data, args)
    if action == "write":
        return _write(data, args)
    if action in ("new_film", "new_pack"):
        return _create(home, data, action, args)
    if action in FILM_STEPS or action == "pack":
        return _steps(home, data, action, args)
    return "action 只能是 guide / check / list / show / status / read / write / new_film / new_pack / pack / " + " / ".join(FILM_STEPS) + "。"


def tool_spec() -> dict:
    return {
        "description": (
            "示例三维动画插件：给一个机器人型号和它的参数表，用随本系统内置的渲染内核做出一整套产品资料——CAD 图、二维图（外形图）、效果图、"
            "三维模型、三维动画（产品展示片）、参数表、方案 PPT、说明，也可以只做其中一样；另外能做自己编场景的机器人剧情片。"
            "用户要给某个机器人型号做产品资料（整套，或其中的外形图 / 效果图 / 三维模型 / 参数表 / 方案 PPT / 说明）、"
            "做三维动画 / 产品展示动画 / 机器人演示动画时用它；和具体型号无关的普通 PPT、文档、图片仍用各自的工具，"
            "普通的文生视频仍用 make_video，剪辑实拍素材的宣传片用 showcase_promo。"
            "第一次用先 action=guide 看八样东西各调哪一步和必须守的规矩，再 action=check 确认组件、显卡、配音是否就绪。"
            "有逐帧位置和净距 CSV 时用 motion_check 核对帧号、车体/货叉/托盘净距、进出梯起步和方向，缺测不作通过判定。"
            "list 看现有的片子和资料包；show / status 看一部片子的步骤、字幕、旁白和进度；read / write 读改片子或资料包里的文字类文件（text.json 字幕旁白、产品.json 参数、film.py 场景脚本）；"
            "new_film / new_pack 从样板新建；build → qa → preview → render → compose → voice → deliver 是剧情片的步骤；pack + pack_step 是产品资料的步骤（all＝整套）。"
            "默认全程自动做到成片：出完预览自己看预览核对图，没问题就直接正式渲染、加字幕、配音、出成片，不要停下来等用户确认（用户说了要先看预览才停）。"
            "正式渲染按片长要几十分钟，可以中断后原样再调同一步接着做；每次调用都会真的重新执行，改完文件直接再调即可。"
            "所有步骤只经本工具做：不要用运行命令直接跑渲染内核、合成脚本或视频工具，不要手改 film.json 的帧数，不要另发自己拼的视频。"
            "参数只能来自用户给的资料，不许编；每一步的回执照实转述，没做成就说没做成。"
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "realistic": {"type": "boolean", "description": "剧情片 build 时开启 Cycles 写实材质与多次反射。按实际图纸、实拍、工作流程分别编排全景、跟拍与接触细节。保留已有材质贴图。可在改后重新 build、qa 和预览。"},
                "action": {
                    "type": "string",
                    "enum": ["guide", "check", "motion_check", "list", "show", "status", "read", "write", "new_film", "new_pack", "pack", *FILM_STEPS],
                    "description": "缺省 guide。frames_check 是检查渲染好的画面。",
                },
                "film": {"type": "string", "description": "片子的代号或名称（list 里能看到）。"},
                "pack": {"type": "string", "description": "资料包的文件夹名或型号。"},
                "pack_step": {"type": "string", "enum": ["templates", *PACK_STEPS], "description": (
                    "action=pack 时做哪一步：sheet＝CAD 图和二维图，render＝效果图，export＝三维模型，film＝三维动画，params＝参数表，ppt＝方案 PPT，"
                    "text＝说明，check＝交付前检查，deliver＝交付文件夹，all＝整套按顺序做完；model / compare 是建模型和与参数核对；"
                    "templates 看有哪些现成的模型模板。")},
                "stage": {"type": "string", "enum": [*FILM_STAGES, "skip"], "description": "pack_step=film / all 时动画做到哪一步：preview 到小尺寸预览，all 一直做到成片。film 缺省 preview；all 缺省 all（页签里设了整套不带三维动画时缺省 skip）；skip 只用于 all（这次不做动画）。"},
                "confirm_render": {"type": "boolean", "description": "只在回执说「设置里开了正式渲染前先问我」时才用：用户看过预览并明确同意后设 true。平时不用给。"},
                "id": {"type": "string", "description": "new_film 的代号：英文小写字母开头，最多 12 个字符。"},
                "name": {"type": "string", "description": "new_film 的中文片名。"},
                "code": {"type": "string", "description": "new_pack 的型号（公司定的）。"},
                "product_name": {"type": "string", "description": "new_pack 的中文产品名称。"},
                "family": {"type": "string", "enum": ["叉车", "潜伏顶升", "搬车"], "description": "new_pack 走模板路线时用哪个系列的样板。"},
                "route": {"type": "string", "enum": ["模板", "脚本", "文件"], "description": "new_pack 的模型从哪来，缺省 模板。"},
                "library": {"type": "string", "enum": list(LIBRARIES), "description": "read 随包的资料：doc 说明文档、example 已有片子的脚本、kit 搭场景的程序、autofilm 自动展示片的程序。"},
                "path": {"type": "string", "description": "motion_check 提供逐帧位置和净距 CSV 的文件路径；read / write 的文件，相对片子 / 资料包文件夹的路径；read 不给就列出文件。"},
                "lines": {"type": "string", "description": "read 时只读这几行，如 1-200；voice 时只做这几句（句子编号，逗号隔开）。"},
                "content": {"type": "string", "description": "write 的整份新内容。"},
                "old_text": {"type": "string", "description": "write 只换一处时的原文（必须在文件里正好出现 1 次）。"},
                "new_text": {"type": "string", "description": "write 只换一处时的新文字。"},
                "lang": {"type": "string", "enum": ["cn", "en", "both"], "description": "预览、加字幕、配音出哪种语言；缺省按三维动画格式，没设就中英文都出。"},
                "frames": {"type": "string", "description": "只做这一段：起始帧-结束帧，如 1-240。"},
                "from_second": {"type": "number", "description": "只做这一段：从第几秒。"},
                "to_second": {"type": "number", "description": "只做这一段：到第几秒。"},
                "redo": {"type": "boolean", "description": "已有结果也重做（预览、渲染里和现在场景对不上的画面、配音）。"},
                "with_voice": {"type": "boolean", "description": "成片要不要合成配音；缺省按三维动画格式，没设就配。"},
                "customer": {"type": "string", "description": "资料包交付 / 方案演示稿 / 检查用的客户名（可不给）。"},
            },
            "required": ["action"],
        },
        "execute": tool_showcase_animation,
        "side_effect": True,
        "danger": "low",
        "terminal": False,
    }
