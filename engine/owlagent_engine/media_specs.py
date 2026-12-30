"""根据已选模型裁剪本轮工具参数。"""


def current_media_spec(name, spec, cfg):
    """只改本轮的工具定义，不能让常驻引擎把一个用户的模型限制带到下一轮。"""
    if name not in ("make_music", "make_video"):
        return spec
    from . import lingke
    if not lingke.is_lingke(cfg.get("baseURL")):
        return spec
    model = cfg.get("model")
    params = spec["parameters"]
    props = dict(params["properties"])
    if name == "make_music":
        if model != "suno-v6":
            return spec
        description = ("用 Suno 6 生成歌曲或纯音乐。曲风和完整歌词至少提供一项。"
                       "歌曲留空歌词可自动作词。纯音乐需要曲风并设 instrumental=true。"
                       "收到音频再报告成功，失败时如实说明，不重复提交。")
        props["lyrics"] = dict(props["lyrics"], description="完整歌词，最多 5000 字。可分段，留空可按曲风自动作词。", maxLength=5000)
        props["prompt"] = dict(props["prompt"], description="曲风、情绪或用途，最多 1000 字。仅提供歌词时可传空字符串。", maxLength=1000)
    else:
        from .lingke_current import CURRENT_CATALOG, VIDEO_MODELS
        if model not in VIDEO_MODELS:
            return spec
        schema = CURRENT_CATALOG[model]
        fields = {p["name"]: p for p in schema["params"]}
        description = ("用当前视频模型 " + model + " 生成视频。" + schema["description"]
                       + "描述场景、动作和参考素材用途，尊重用户指定的时长和画幅。"
                         "收到视频再报告成功，失败时如实说明，不重复提交。")
        for arg, keys, label in (
            ("seconds", ("duration", "seconds"), "时长（秒）"),
            ("ratio", ("aspect_ratio", "aspectRatio", "ratio", "size"), "画面比例"),
            ("resolution", ("resolution", "quality"), "分辨率"),
        ):
            field = next((fields[k] for k in keys if k in fields), {})
            choices, _ = lingke._opt_values(field)
            if arg == "seconds":
                choices = [int(v) for v in choices if v.isdigit()]
            elif arg == "ratio":
                choices = [v for v in choices if ":" in v or v in ("adaptive", "auto")]
            props[arg] = dict(props[arg], description=label + "，以当前模型可用档位为准。")
            if choices:
                props[arg]["enum"] = choices
        for label, arg in (("参考图", "reference_last_images"), ("参考视频", "reference_video_url"), ("参考音频", "reference_audio_url")):
            slots = [fields[k] for k in lingke._VIDEO_FIELDS[label] if k in fields and fields[k]["type"] == "upload"]
            if not slots:
                props.pop(arg, None)
                if label == "参考图":
                    props.pop("image_path", None)
                    props.pop("animate_last_image", None)
                continue
            if label == "参考图":
                limit = min(9, max(p.get("max", 9) for p in slots))
                props[arg] = dict(props[arg], minimum=1, maximum=limit, description=f"按从新到旧的顺序取对话里的参考图，最多 {limit} 张。")
            else:
                props[arg] = dict(props[arg], description=label + "的公网地址，格式与时长以当前模型要求为准。")
        if "generate_audio" in fields or "audio" in fields:
            props["generate_audio"] = dict(props["generate_audio"], description="是否生成同步声音。未指定时使用当前模型默认值。")
        else:
            props.pop("generate_audio", None)
    return dict(spec, description=description, parameters=dict(params, properties=props))
