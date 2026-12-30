"""为动画工具新建的写实场景注册保存前处理。与外部工程成片共用同一套材质细化。"""
from pathlib import Path
import runpy

import bpy
from bpy.app.handlers import persistent


_folder = Path(__file__).parent
_base = runpy.run_path(str(Path(__file__).with_name("surface.py")))
_detail = runpy.run_path(str(Path(__file__).with_name("industrial_finish.py")))


@persistent
def _prepare_scene(_):
    scene = bpy.context.scene
    if scene.get("OwlIndustrialFinish") == 1:
        return
    # Blender 空场景可能继承 4096 的默认值。保留作者明确指定的采样预算和时限。
    requested = scene.cycles.is_property_set("samples")
    deadline = scene.cycles.time_limit
    _detail["glazing"]()
    _base["refine"](scene)
    samples = scene.cycles.samples if requested else 48
    _detail["sampling"](scene, samples)
    scene.cycles.time_limit = deadline
    runpy.run_path(str(_folder/"precision.py"))["Precision"](scene, motion=False)
    runpy.run_path(str(_folder/"surface_maps.py"))["apply"](scene, samples)
    pairs = _detail["finish"](scene, samples)
    # 动画工程稍后可能在另一个进程中任意跳帧。只合并静态、始终重合的灯具。
    _detail["reflect"](scene, [(light, strip) for light, strip in pairs
                               if not light.animation_data and not strip.animation_data
                               and not light.data.animation_data and not strip.data.animation_data])
    scene["OwlIndustrialFinish"] = 1


if __name__ == "__main__":
    bpy.app.handlers.save_pre.append(_prepare_scene)
