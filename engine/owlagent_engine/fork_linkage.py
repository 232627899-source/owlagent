"""识别被收起的两组串列承载轮，按原有摆臂的支点放至接地位置。"""
from __future__ import annotations

import math

import numpy as np

from . import vehicle_import as source
from .wheel_islands import _align, _bounds, _islands


def _pivot(frame, arm, rod, center, r):
    """从叉腿内外壁找销孔，核对摆臂在同一位置的圆孔，拒绝无支点的悬空滚轮。"""
    c,d = _bounds(frame)
    q = (frame.xyz-center) / r
    tail = (rod.extent()[1][2]-center[2]) / r
    outer = np.abs(frame.xyz[:,0]-c[0]) > .38*d[0]
    ring = q[outer & (q[:,2] > tail-.4) & (q[:,2] < tail+.98)
             & (q[:,1] > -1.) & (q[:,1] < 0.),1:]
    if len(ring)<25:
        return
    # 圆孔、销头和倒角的直径不同，孔心应重合。
    guess = np.median(ring,axis=0)
    x = (arm.xyz[:,1:]-center[1:])/r
    for _ in range(3):
        close = x[np.linalg.norm(x-guess,axis=1)<.35]
        if len(close)<18:
            return
        v = close-guess
        a,_,rank,_ = np.linalg.lstsq(np.column_stack([2*v,np.ones(len(v))]),np.sum(v*v,axis=1),rcond=None)
        if rank<3:
            return
        guess += a[:2]
    radial = np.linalg.norm(close-guess,axis=1)
    if not (.15 < np.median(radial) < .35 and np.std(radial)<.045 and -5.2 < guess[1] < -1.8):
        return
    for points in (ring,close):
        angles = np.sort(np.arctan2(*(points-guess).T))
        if np.diff(angles,append=angles[0]+2*math.pi).max()>1.45:
            return
    return center + r*np.r_[0.,guess]


def _opposite(parts,center):
    offsets = [_bounds(p)[0][0]-center[0] for p in parts]
    return len(offsets)==2 and min(offsets)<0<max(offsets)


def _side(group, hardware, pieces, length):
    a,b = sorted(group,key=lambda t:t.center[2])
    r = .5*(a.radius+b.radius)
    center = .5*(a.center+b.center)
    if (np.linalg.norm((a.center-b.center)[:2]) > .045*r or
            not 2*r<b.center[2]-a.center[2]<3.5*r or not r*1.15<center[1]<r*2.25):
        return
    # 两根轴共用摆架。外端销居中，另两处销分别属于叉腿和连杆。
    width = .5*(a.thickness+b.thickness)
    plates, arms, forks, rods = [],[],[],[]
    for p in pieces:
        c,d = _bounds(p)
        x,y,z = (c-center)/r
        if .49*width<abs(c[0]-center[0])<.82*width and abs(y)<.05 and abs(z)<.08 and 2*r<d[2]<4.5*r and max(d[:2])<1.1*r:
            plates.append(p)
        if abs(x)>.08 or abs(y)>1.3:
            continue
        if d[2]>.5*length and d[0]>1.4*width:
            forks.append(p)
        if 1.3*width<d[0]<2.2*width and 3*r<d[2]<7*r and 0<p.extent()[1][2]-center[2]<r:
            arms.append(p)
        if d[2]>.25*length and d[0]<width and -5*r<p.extent()[1][2]-center[2]<-1.5*r:
            rods.append(p)
    if len(plates)!=2 or len(arms)!=1 or len(forks)!=1 or len(rods)!=1:
        return
    if not _opposite(plates,center):
        return
    arm,rod = arms[0],rods[0]
    pivot = _pivot(forks[0],arm,rod,center,r)
    if pivot is None:
        return
    dy,dz = (center-pivot)[1:]
    angle = math.atan2(dy,dz)+math.asin((pivot[1]-r)/math.hypot(dy,dz))
    if not .01<angle<.46:
        return
    c,s = math.cos(angle),math.sin(angle)
    rotation = np.array([[1.,0.,0.],[0.,c,s],[0.,-s,c]])
    delta = (center-pivot)@rotation-(center-pivot)
    # 上游推杆伸出。以端头销孔为基准平移整根推杆，轮轴与摆架保持水平。
    end = rod.xyz[rod.xyz[:,2] > rod.xyz[:,2].max()-.9*r]
    pin = (end.min(0)+end.max(0))*.5
    extend = (pin-pivot)@rotation-(pin-pivot)
    if np.linalg.norm(extend)>.48*r or abs(delta[2])>.25*r:
        return
    fittings = [p for p in hardware if _bounds(p)[0][0]*center[0]>0]
    if not _opposite(fittings,center) or not all(
            np.linalg.norm((_bounds(p)[0]-center)[1:])<.09*r
            and .4*width<abs(_bounds(p)[0][0]-center[0])<.6*width and 2*r<_bounds(p)[1][2]<4.5*r
            for p in fittings):
        return
    return arm,pivot,rotation,rod,extend,plates+fittings,delta,angle


def lower(group,body,length):
    """四只完整圆轮、左右对称的两套推杆和销孔全部可验证时再调整。"""
    hardware, tires, covers = [],[],[]
    for part in _islands(group,length):
        lo,hi = part.extent()
        size = hi-lo
        if size[0]<.001*length:
            hardware.append(part)
            continue
        if size[2] < .0003*length and size[1] < .004*length and len(part.xyz)<=8:
            covers.append(part)
            continue
        if len(tires)==4 or not (.02*length<size[1]<.07*length and .2*length<lo[2]
                                and .002*length<lo[1]<.03*length):
            return
        tire = source._tire(part,length,suspended=True)
        if not tire:
            return
        tire.label = "承载轮"
        tires.append(tire)
    if len(tires)!=4 or len(hardware)!=4 or len(covers)>8:
        return
    tires.sort(key=lambda t:(t.center[0]>0,t.center[2]))
    r = float(np.mean([t.radius for t in tires]))
    if (any(abs(t.radius-r)>.025*r or abs(t.thickness-tires[0].thickness)>.08*r for t in tires) or
            any(l.center[0]>-2*r or np.linalg.norm(l.center*[-1,1,1]-u.center)>.05*r
                for l,u in zip(tires[:2],tires[2:]))):
        return
    groups = tires[:2],tires[2:]
    links = [_side(side,hardware,body,length) for side in groups]
    if not all(links) or abs(links[0][-1]-links[1][-1])>.02:
        return
    # 先核对两侧完整机构，任一销孔或摆架不明确都不能动另一侧的原件。
    for side,(arm,pivot,rotation,rod,extend,carriage,delta,_) in zip(groups,links):
        _align([arm],pivot,rotation)
        rod.xyz[:] += extend
        for p in carriage:
            p.xyz[:] += delta
        for t in side:
            t.center += delta
            t.rollers[0].xyz[:] += delta
    return tires,hardware+covers
