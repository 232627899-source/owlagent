"""展示车的刚体轨迹与轮组运动。Y 向上，车头 +Z，驾驶员左边为 +X。"""
from __future__ import annotations

import math

import numpy as np

PATHS = {"straight":"直行", "left":"左转", "right":"右转", "s_curve":"S 弯"}
MODES = {"front":"前轮转向", "rear":"后轮转向", "opposed":"前后轮反向转向", "differential":"差速行驶"}
MODES_AUTO = ("auto", *MODES)
RIDES = ("auto","firm","off")
AXES = ("auto", "+X", "-X", "+Z", "-Z")
FIELDS = ("drive_path", "steering", "suspension", "forward_axis", "steering_degrees", "travel_lengths")


def options(args):
    dst = {key:args[key] for key in FIELDS if key in args}
    for key, choices in (("drive_path",PATHS),("steering",MODES_AUTO),("suspension",RIDES),("forward_axis",AXES)):
        if key in dst and (not isinstance(dst[key],str) or dst[key] not in choices):
            raise ValueError("车轮参数有误。请检查行驶路线、转向、悬挂与车头轴向。")
    for key,lo,hi,hint in (("steering_degrees", 3, 32, "最大转角请填 3 到 32 度。"),
                           ("travel_lengths", .5, 2.5, "行程可选 0.5 到 2.5 倍车长。")):
        if key in dst and (type(dst[key]) not in (int,float) or not lo <= dst[key] <= hi):
            raise ValueError(hint)
    return dst


def _check_seconds(seconds):
    if type(seconds) not in (int, float) or not 2 <= seconds <= 12:
        raise ValueError('行驶时长请填 2 到 12 秒。')


def _integrate(values, step):
    return np.r_[0., np.cumsum(.5*(values[:-1]+values[1:])*step)]


def quat(angles, axis):
    out = np.zeros((len(angles),4))
    out[:,axis] = np.sin(.5*angles)
    out[:,3] = np.cos(.5*angles)
    return out


def _response(force, seconds):
    """带阻尼的二阶响应，限制单步，避免短镜头中的瞬间振荡。"""
    dt = seconds / (len(force)-1)
    response = np.zeros(len(force))
    rate = 0.
    omega = 2*math.pi*2.1
    sub = max(1,math.ceil(dt*omega/.34))
    for i,f in enumerate(force[1:],1):
        x = response[i-1]
        for _ in range(sub):
            rate += ((f-x)*omega**2 - 1.62*omega*rate)*(dt/sub)
            x += rate*(dt/sub)
        response[i] = x
    return response


def _ride(dim, specs, mode, travel, bend, seconds, clearance):
    """加速时抬头，制动点头，转弯时向外侧压缩。行程不超过轮拱或车身实际离地余量。"""
    width, height, length = dim
    zeros = np.zeros(len(travel))
    if mode == "off":
        return zeros,zeros
    dt = seconds/(len(travel)-1)
    velocity = np.gradient(travel,dt)
    acc = np.gradient(velocity,dt)
    lateral = velocity**2 * bend
    # 车高和轮距决定负荷转移。显示模型不假设额定载荷、弹簧刚度或真实质量。
    limit = min(.038*max(q["radius"] for q in specs), .006*length, .64*clearance)
    flex = (0.40 if mode=="firm" else 1.) * min(1.,height/(.32*length))
    pitch = -_response(np.tanh(acc*1.5/length),seconds)*flex*1.7*limit/length
    roll = _response(np.tanh(lateral*2.2/length),seconds)*flex*1.9*limit/width
    # 同一时刻俯仰和侧倾的叠加不能耗尽间隙。留约 1/4 行程给限位胶。
    factor = np.maximum(1., (.5*length*np.abs(pitch)+.5*width*np.abs(roll))/max(.76*limit,1e-12))
    pitch /= factor
    roll /= factor
    rest = np.linspace(0,1,len(pitch))
    taper = np.minimum(1.,np.minimum(rest,1.-rest)*12)
    return pitch*taper,roll*taper


def _caster(leg, ahead, bend, ds, trail, initial):
    """无侧滑的偏置脚轮。拖距是主销到轮轴的距离，保留初始轮向，逐步随动回正。"""
    theta = initial
    swivel = [theta]
    distance = [0.]
    # 主销速度在轮平面上的投影给出滚动距离，横向分量由主销与轮轴之间的力臂承担。
    # 直接把脚轮朝向锁成主销瞬时速度会抹掉起步回正，也会在左右切换时产生侧滑。
    straight_back = abs(abs(theta)-math.pi)<.006 and not np.any(bend)
    if straight_back:
        return np.full(len(leg),theta), -_integrate(ahead,ds)
    for i,delta in enumerate(ds):
        x = .5*(leg[i]+leg[i+1])
        z = .5*(ahead[i]+ahead[i+1])
        k = .5*(bend[i]+bend[i+1])
        step_count = max(1,math.ceil(delta*math.hypot(x,z)/(.15*trail)))
        step = delta/step_count
        arc = distance[-1]
        for _ in range(step_count):
            rate = (x*math.cos(theta)-z*math.sin(theta))/trail-k
            mid = theta+.5*step*rate
            theta += step*((x*math.cos(mid)-z*math.sin(mid))/trail-k)
            arc += step*(x*math.sin(mid)+z*math.cos(mid))
        swivel.append(theta)
        distance.append(arc)
    return np.asarray(swivel),np.asarray(distance)


def tracks(dim, specs, settings, auto_mode, auto_anchor, clearance, seconds=4):
    """以不侧滑的参考轴中点为轨迹基准。各轮按其瞬时速度方向转向，按实际弧长滚动。"""
    width, height, length = dim
    mode = settings.get("steering","auto")
    if mode=="auto":
        mode = auto_mode
    path = settings.get("drive_path","straight")
    ride = settings.get("suspension","auto")
    extent = settings.get("travel_lengths",1.2 if path=="straight" else 1.75)
    angle = settings.get("steering_degrees",24)
    xs = np.asarray([p["x"] for p in specs])
    zs = np.asarray([p["z"] for p in specs])
    # 车身纵向和横向实测位置，不把驱动轮原点当成车身几何中心。
    if mode == auto_mode:
        z0 = auto_anchor
    elif mode == "differential":
        center = np.median(zs)
        if np.count_nonzero(np.abs(zs-center)>.06*length):
            raise ValueError("此车的承载轮不在同一轴线上。请使用自动转向或提供已分离的差速底盘。")
        z0 = center
    else:
        z0 = {"front":min(zs),"rear":max(zs),"opposed":(min(zs)+max(zs))/2}[mode]
    if mode != "differential" and np.ptp(zs)<.06*length:
        raise ValueError("前后轴距过小，无法按该方式转向。请使用自动转向。")
    if path!="straight" and mode!=auto_mode and any(s.get("fixed") for s in specs):
        raise ValueError("所选转向方式与固定式承载轮冲突。请用自动转向，避免车轮转入叉体。")
    track = np.max(np.abs(xs))
    lever = max(np.max(np.abs(zs-z0)),.33*length)
    tan_max = math.tan(math.radians(angle))
    kmax = min(tan_max/(lever+track*tan_max),1.18/length,1.22/(extent*length))
    # 足够密的等时采样，保证即便小直径脚轮逐段进行四元数最短弧插值也不倒转。
    n = max(240,math.ceil(2.8*extent*length/min(s["radius"] for s in specs)))
    if n>960:
        raise ValueError("轮径与行程相差过大，请缩短行驶距离。")
    _check_seconds(seconds)
    t = np.linspace(0.,1.,n+1)
    u = t**3 * (10+t*(-15+t*6))
    travel = extent*length*u
    ds = np.diff(travel)
    # 入弯、回正均从零转向角开始，S 弯中间连续换向。
    if path=="s_curve":
        bend = kmax*np.sin(2*math.pi*u)
    elif path=="straight":
        bend = 0*u
    else:
        bend = (1 if path=="left" else -1)*kmax*np.sin(math.pi*u)
    yaw = _integrate(bend,ds)
    ref_x = _integrate(np.sin(yaw),ds)
    ref_z = _integrate(np.cos(yaw),ds)
    root = np.column_stack([ref_x-z0*np.sin(yaw), t*0, ref_z+z0*(1-np.cos(yaw))])
    wheels=[]
    for spec in specs:
        x,z,r = spec["x"],spec["z"],spec["radius"]
        # 固定的承载轮与串联滚轮只滚动，偏离参考轴的随动轮按各自的轮位解算。
        pivot = spec.get('pivot_x',x)
        side = bend*(z-z0)
        if abs(z-z0)<.006*length or (mode==auto_mode and spec.get("fixed",False)):
            side = t*0
        along = 1.-pivot*bend
        if spec.get("trail"):
            steering,arc = _caster(side,along,bend,ds,spec["trail"],spec["initial"])
        else:
            steering = np.arctan2(side,along)
            arc = _integrate(np.hypot(along,side),ds)
        # 双联轮的轮架共用立轴。轮胎绕立轴转向的位移也要计入两侧各自的滚动弧长。
        # 有初始偏角的双联脚轮只计本次偏转量，停在第一帧时两片胎都没有滚动。
        phase = (arc-(x-pivot)*(yaw+steering-steering[0]))/r
        if np.max(np.abs(np.diff(phase)))>=math.pi*.92:
            raise ValueError("轮径过小，无法可靠播放。请缩短行驶距离。")
        wheels.append((steering,phase))
    pitch,roll = _ride(dim,specs,ride,travel,bend,seconds,clearance)
    return dict(root=root,yaw=yaw,t=t*seconds,wheels=wheels,pitch=pitch,roll=roll,mode=mode,path=path,
                anchor=float(z0),distance=float(travel[-1]),curvature=bend)
