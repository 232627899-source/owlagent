"""核对逐帧测量记录，不从画面估算空间尺寸，也不代替现场验收。"""
from __future__ import annotations

import csv
import math
from pathlib import Path

_CLEAR = ("车身距固定物毫米", "车体右叉距固定物毫米", "车体左叉距固定物毫米", "托盘距固定物毫米")
_REQUIRED = {"总帧号从零起", "镜头", "动作阶段", "门开度", "沿车头方向速度毫米每秒", "车身距固定物毫米"}


def inspect_motion(path: Path):
    if path.suffix.lower() != ".csv" or path.stat().st_size > 64 * 1024 * 1024:
        raise ValueError("需提供不超过 64 MiB 的逐帧 CSV")
    issues, minimum, gaps = [], {}, {}
    previous, started, count, errors, doors = None, False, 0, 0, 0

    def fail(reason):
        nonlocal errors
        errors += 1
        if len(issues) < 12:
            issues.append(f"第 {count} 帧，{reason}")

    def number(value):
        n = float(value)
        if not math.isfinite(n):
            raise ValueError("轨迹含非有限数值")
        return n

    with path.open(encoding="utf-8-sig", newline="") as fp:
        rows = csv.DictReader(fp)
        missing = _REQUIRED - set(rows.fieldnames or [])
        if missing:
            raise ValueError("轨迹缺少字段 " + "、".join(sorted(missing)))
        for row in rows:
            if None in row or any(v is None for v in row.values()):
                raise ValueError(f"第 {count} 帧列数不正确")
            if int(row["总帧号从零起"]) != count:
                raise ValueError(f"帧号不连续，预期第 {count} 帧")
            stage = row["动作阶段"].strip()
            if not stage or not row["镜头"]:
                raise ValueError(f"第 {count} 帧缺少动作或镜头")
            key = row["镜头"], stage
            if key != previous:
                previous, started = key, False
            opening = number(row["门开度"])
            speed = number(row["沿车头方向速度毫米每秒"])
            if not 0 <= opening <= 1:
                fail("门开度超出范围")
            # 已出门区后，电梯关门和车辆继续行驶可以同时发生。无门区几何时只核对起步。
            if abs(speed) > 1 and not started and any(word in stage for word in ("进梯", "入梯", "出梯", "直线倒入")):
                started = True
                doors += 1
                if opening < .999:
                    fail("起步时门未全开")
            if "停稳" in stage and abs(speed) > 1:
                fail("停稳阶段仍在移动")
            if ("车体领行" in stage or "车头先出梯" in stage) and speed < -1:
                fail("行驶方向与动作不一致")
            if "直线倒入" in stage and speed > 1:
                fail("倒入时车体前行")
            for field in _CLEAR:
                if not row.get(field):
                    if field == _CLEAR[0]:
                        raise ValueError(f"第 {count} 帧没有车身净距")
                    gaps[field] = gaps.get(field, 0) + 1
                    continue
                value = number(row[field])
                if field not in minimum or value < minimum[field][0]:
                    minimum[field] = [value, count]
                if value < 0:
                    fail(field + "为负")
            if row.get("托盘离地毫米") and number(row["托盘离地毫米"]) < 0:
                fail("托盘低于地面")
            count += 1
    if count < 2:
        raise ValueError("轨迹至少需要两个连续帧")
    return dict(frames=count, doorStarts=doors, minimum=minimum, unmeasured=gaps, errors=errors, examples=issues)


def describe(result):
    values = "，".join(f"{k.removesuffix('毫米')} {v[0]:g} mm（帧 {v[1]}）" for k, v in result["minimum"].items())
    gaps = "，".join(f"{k.removesuffix('毫米')}缺 {n} 帧" for k, n in result["unmeasured"].items())
    return (f"共 {result['frames']} 帧，核对 {result['doorStarts']} 次门区起步，"
            f"发现 {result['errors']} 处异常。已测最小值为{values}。" +
            (f"未测项为{gaps}。" if gaps else "") + "只核对记录，不代表已完成碰撞仿真或现场验收。" +
            "\n".join(result["examples"]))
