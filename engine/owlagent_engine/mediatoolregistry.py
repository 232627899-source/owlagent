# -*- coding: utf-8 -*-
from . import tools as _t

tool_probe_media = _t.tool_probe_media
tool_trim_video = _t.tool_trim_video


MEDIA_TOOL_SPECS = {
    "probe_media": {
        "description": "读取本对话已有或经授权的本机音视频，返回真实媒体编码、时长、画幅、帧率与音轨信息。用 FFprobe 核实，不把技术检查当成内容审美验收。",
        "parameters": {
            "type": "object",
            "properties": {
                "source_path": {"type": "string", "description": "工作区显示名、相对路径，或经授权的本机绝对路径；也兼容 src_path/path/filename/file。"},
            },
            "required": ["source_path"],
        },
        "execute": tool_probe_media,
        "gated": "fs_read",
        "side_effect": False,
        "danger": "low",
        "terminal": False,
    },
    "rig_vehicle": {
        "description": "本机为已有工业车辆 GLB 装配独立轮组并拍摄。支持车轮分件的叉车、牵引车、举升车，低矮四轮或六轮搬运车单体，以及本工具的旧文件。原件不变，不请求付费模型。",
        "parameters": {
            "type": "object",
            "properties": {
                "source_path": {"type": "string", "description": "工作区的 GLB 文件名或已授权的文件路径。"},
                "output": {"type": "string", "enum": ["glb", "preview", "video"], "description": "默认导出带行驶动画的 GLB。需要实拍效果预览图或视频时才选 preview 或 video，需本地三维动画组件。"},
                "camera": {"type": "string", "enum": ["follow", "front", "side", "low", "rear", "overhead", "underbody", "wheel", "suspension"], "description": "跟拍、正面、侧面、低机位、后侧、俯拍、仰视保留整车。仅按要求展示局部时选 wheel 轮组或 suspension 悬挂特写。"},
                "wheel_index": {"type": "integer", "minimum": 1, "maximum": 16, "description": "仅特写可选。从 1 开始，与三维预览中的车轮编号一致。不指定则选择外侧大轮。"},
                "drive_path": {"type": "string", "enum": ["straight", "left", "right", "s_curve"], "description": "路线。直行、左转、右转或 S 弯。默认沿用已装配的路线，新车默认直行。"},
                "steering": {"type": "string", "enum": ["auto","front","rear","opposed","differential"], "description": "通常用 auto 按原车轮轴转向。路线用 drive_path 指定。只有轮组允许时才改为前轮、后轮、前后反向或差速。"},
                "suspension": {"type": "string", "enum": ["auto","firm","off"], "description": "悬挂响应。自动、较硬或关闭。仅展示加减速和侧倾，不是工程仿真。"},
                "forward_axis": {"type": "string", "enum": ["auto","+X","-X","+Z","-Z"], "description": "仅在已知分件原车的车头方向时指定，默认自动。"},
                "steering_degrees": {"type": "number","minimum": 3,"maximum": 32,"description": "最大转向角，默认 24 度。"},
                "travel_lengths": {"type": "number","minimum": 0.5,"maximum": 2.5,"description": "行程相当于几倍车长。"},
                "environment": {"type": "string", "enum": ["factory", "studio"], "description": "场景。factory 车间，studio 纯净影棚。"},
                "aspect": {"type": "string", "enum": ["16:9", "9:16", "1:1"], "description": "画幅。默认横屏 16:9，可选竖屏 9:16 或正方形 1:1。"},
                "quality": {"type": "string", "enum": ["standard", "fine", "draft"], "description": "默认 standard 标准 720p，fine 精细 1080p。仅需快速预演动作时选 draft 540p，保持 24 帧/秒。"},
                "seconds": {"type": "number", "minimum": 2, "maximum": 12, "description": "GLB 演示和视频的行驶时长，新建默认 4 秒。"},
                "music_path": {"type": "string", "description": "仅视频。用户指定的纯配乐文件。超长会自然淡出，过短会循环衔接。"},
                "confirm_render": {"type": "boolean", "description": "仅在要求先确认且用户已同意正式渲染时传 true。"},
                "wheel_count": {"type": "integer", "minimum": 2, "maximum": 16, "description": "默认省略，自动保留原车轮数。仅低矮六轮单体支持明确要求改成四轮。"},
            },
            "required": ["source_path"],
        },
        "execute": _t.tool_rig_vehicle,
        "gated": "fs_read",
        "side_effect": True,
        "danger": "low",
        "terminal": False,
    },
    "trim_video": {
        "description": "剪辑已有音视频。先 probe_media 核实时长。可截取、按顺序拼接与转场、多画面对比、画中画、自由构图、加字幕和配乐。保留原件。",
        "parameters": {
            "type": "object",
            "properties": {
                "source_path": {"type": "string", "description": "工作区显示名、相对路径，或经授权的本机绝对路径；也兼容 src_path/path/filename/file。"},
                "seconds": {"type": "number", "description": "目标时长（秒，支持小数），与 end 二选一。"},
                "music_path": {"type": "string", "description": "视频配乐文件，按成片时长对齐。只加配乐可省略裁剪时间。不与 finish 混用。"},
                "music_mode": {"type": "string", "enum": ["mix", "replace"], "description": "给视频配乐时默认 mix 避让原声，replace 只保留配乐。"},
                "finish": {"type": "string", "enum": ["music", "full_shot"],
                           "description": "只用已有素材，不重新生成。music 按 seconds 调整纯配乐长度。full_shot 检查单主体无声产品短片，去除边缘残缺片段并补帧。两者都不与起止时间或版式混用。"},
                "start": {"type": "number", "description": "起始秒，默认 0。"},
                "end": {"type": "number", "description": "结束秒，与 seconds 二选一。"},
                "layout": {
                    "type": "object", "description": "只在用户需要编排时传。aspect 选常用横竖方比例，或用偶数 width、height 定任意画布。单画面可省略 panels。",
                    "properties": {
                        "aspect": {"type": "string", "enum": ["16:9", "9:16", "1:1", "4:5", "4:3", "3:4", "21:9"]},
                        "width": {"type": "integer"}, "height": {"type": "integer"}, "fps": {"type": "integer"},
                        "background": {"type": "string", "description": "底色 #RRGGBB"},
                        "fit": {"type": "string", "enum": ["contain", "cover", "blur"], "description": "完整保留、裁满、保留原画并模糊铺底"},
                        "mode": {"type": "string", "enum": ["single", "side_by_side", "stack", "pip", "grid", "custom", "sequence"]},
                        "panels": {"type": "array", "description": "1–12 镜。每项可给 source_path(默认主片)、start(素材起点秒)、duration(源片秒数)、fit、focus(裁满焦点比例)。sequence 各镜可设 speed(0.25–4倍，原声保调)、volume(0–1，0静音)，省略总时长，字幕按变速转场后的成片计时。第2镜起可传 transition (cut 默认、fade、fadeblack、smoothleft/right、wipeleft/right、dissolve)，非硬切重叠 transition_seconds 秒(默认0.25)。其他模式用主片声音。左右/上下/画中画2项，四格4项，custom 传 rect([左,顶,宽,高]比例)、at(成片起点秒)。", "items": {"type": "object"}},
                        "cues": {"type": "array", "description": "字幕每项有 start、end(成片秒)、text、可选 style 如 {pos:top,color:white} 或 {x:0.5,y:0.85}。章节标题另传 kind=title，可加短标签 label 和角落 anchor(auto/top_left/top_right/bottom_left/bottom_right)，默认避让字幕。需完整展示主体可传 kind=footer 和可选 label，整片预留下方说明区，不压画面。16:9 原片配 1920×1280 画布可保留 1080 高度。", "items": {"type": "object"}},
                    },
                },
            },
            "required": [],
        },
        "execute": tool_trim_video,
        "gated": "fs_read",
        "side_effect": True,
        "danger": "low",
        "terminal": False,
    },
}
