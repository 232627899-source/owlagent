"""Run with blender -b --factory-startup -P scripts/build-owl-orbit.py.

Project two horizontal arc tracks and a hovering light into OwlOrbit.vue.
In an orthographic view a flat rotor only needs one shared foreshortening
transform. Sample the light separately because its elevation changes.
"""
from math import cos, radians, sin, tau
from pathlib import Path

import bpy
from bpy_extras.object_utils import world_to_camera_view

target = Path(__file__).resolve().parents[1] / 'apps/frontend/src/components/chat/OwlOrbit.vue'
source = target.read_text(encoding='utf-8')
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.resolution_x = 1740
scene.render.resolution_y = 280
scene.render.resolution_percentage = 100
scene.render.fps = 30
scene.frame_start, scene.frame_end = 0, 360
bpy.ops.object.camera_add(location=(0, -220, 31))
camera = scene.camera = bpy.context.object
camera.data.type = 'ORTHO'
camera.data.ortho_scale = 174
camera.data.clip_end = 500
camera.rotation_euler = (-camera.location).to_track_quat('-Z', 'Y').to_euler()
bpy.context.view_layer.update()


def project(obj, point):
    p = world_to_camera_view(scene, camera, obj.matrix_world @ point)
    return (p.x - .5)*174, (.5 - p.y)*28


def pair(xy):
    return ' '.join(f'{n:.2f}' for n in xy)


def rotor(name, seconds, direction):
    obj = bpy.data.objects.new(name, None)
    scene.collection.objects.link(obj)
    for frame, angle in ((0, 0), (seconds*scene.render.fps, direction*tau)):
        obj.rotation_euler.z = angle
        obj.keyframe_insert(data_path='rotation_euler', index=2, frame=frame)
    for curve in obj.animation_data.action.layers[0].strips[0].channelbags[0].fcurves:
        for key in curve.keyframe_points:
            key.interpolation = 'LINEAR'
    return obj


outer = rotor('Blue rotor', 12, 1)
inner = rotor('Cyan rotor', 17, -1)
scene.frame_set(0)
bpy.ops.mesh.primitive_circle_add(vertices=128, radius=66)
rim = bpy.context.object
rx = max(project(rim, v.co)[0] for v in rim.data.vertices)
ry = max(project(rim, v.co)[1] for v in rim.data.vertices)
flatten = ry / rx


def arcs(parent, radius, ranges):
    commands = []
    for start, end in ranges:
        points = [(radius*cos(radians(a)), radius*sin(radians(a)), 0)
                  for a in range(start, end+1)]
        mesh = bpy.data.meshes.new('Segment')
        mesh.from_pydata(points, [(i, i+1) for i in range(len(points)-1)], [])
        obj = bpy.data.objects.new('Segment', mesh)
        scene.collection.objects.link(obj)
        obj.parent = parent
        bpy.context.view_layer.update()
        x, y = project(obj, mesh.vertices[0].co)
        u, v = project(obj, mesh.vertices[-1].co)
        commands.append(f'M{pair((x, y/flatten))}A{radius} {radius} 0 0 0 {pair((u, v/flatten))}')
    return ''.join(commands)


blue = arcs(outer, 66, [(5, 35), (39, 43), (118, 170), (208, 232), (251, 279), (283, 289)])
cyan = arcs(inner, 53, [(-34, 47), (108, 124), (130, 194), (242, 296)])
geometry = f'''    <ellipse class="rim" rx="{rx:.2f}" ry="{ry:.2f}" />
    <g transform="scale(1 {flatten:.5f})">
      <path class="arcs" d="{blue}" />
      <path class="arcs inner" d="{cyan}" />
    </g>'''

bpy.ops.mesh.primitive_ico_sphere_add(radius=1.7)
light = bpy.context.object
light.parent = outer
light.location = (66, 0, 0)
for frame, height in ((0, 0), (90, 2), (180, 0), (270, .25), (360, 0)):
    light.location.z = height
    light.keyframe_insert(data_path='location', index=2, frame=frame)
keys = []
for frame in range(0, 361, 9):
    scene.frame_set(frame)
    x, y = project(light, light.location*0)
    keys.append(f'  {frame/3.6:g}% {{ transform: translate({x:.2f}px, {y:.2f}px); }}')
motion = '@keyframes glide {\n' + '\n'.join(keys) + '\n}'


def replace_block(text, start, end, body):
    left, rest = text.split(start)
    _, right = rest.split(end)
    return left + start + '\n' + body + '\n' + end + right


source = replace_block(source, '<!-- Blender projection -->', '    <!-- End projection -->', geometry)
source = replace_block(source, '/* Blender motion */', '/* End motion */', motion)
target.write_text(source, encoding='utf-8', newline='\n')
print(f'Projected {len(keys)} keys into {target.name}')

# The small robot uses rigid articulated parts. Positions here are in SVG units,
# with +Z up. Orthographic projection keeps the shell and wing outlines sharp.
robot = target.with_name('RobotOwl.vue')
scene.frame_end = 270
camera.location = (108, -240, -108)
camera.rotation_euler = (radians(90), 0, 0)
camera.data.ortho_scale = 216
scene.render.resolution_x = scene.render.resolution_y = 2160


def joint(name, pivot, keys):
    obj = bpy.data.objects.new(name, None)
    scene.collection.objects.link(obj)
    obj.location = (pivot[0], 0, -pivot[1])
    for frame, tilt, pitch in keys:
        obj.rotation_euler = (radians(pitch), radians(tilt), 0)
        obj.keyframe_insert(data_path='rotation_euler', frame=frame)
    return obj


head = joint('Neck', (108, 123), [
    (0, 0, 0), (17, 0, 0), (27, -3, 6), (42, -6, -1), (58, -5, 0),
    (82, 0, 0), (135, 0, 0), (156, 5, 3), (175, 5, 2), (206, 0, 0),
    (236, 0, 2), (258, 0, 0), (270, 0, 0),
])
wing = joint('Shoulder', (44, 143), [
    (0, 0, 0), (17, 0, 0), (32, 62, 0), (40, 40, 0), (48, 64, 0),
    (56, 42, 0), (63, 53, 0), (78, 0, 0), (270, 0, 0),
])


def track(name, joint, axis, transform, unit):
    # Bake the screen-space offsets once, skipping constant holds.
    values = []
    for frame in sorted(set(range(0, 271, 3)) | {
        round(key.co.x) for curve in joint.animation_data.action.layers[0].strips[0].channelbags[0].fcurves
        for key in curve.keyframe_points
    }):
        scene.frame_set(frame)
        if axis == 'face':
            # Visor is 34 units forward of the neck. Project in its local
            # frame so a nod and the parent roll can run together.
            value = 34 * sin(joint.rotation_euler.x)
        else:
            value = joint.rotation_euler.y * 360 / tau
        v = round(value, 2) or 0
        if len(values) > 1 and values[-2][1] == values[-1][1] == v:
            values.pop()
        values.append((frame, v))
    frames = [f'  {round(frame/2.7, 2):g}% {{ transform: {transform}({v:g}{unit}); }}'
              for frame, v in values]
    return '@keyframes ' + name + ' {\n' + '\n'.join(frames) + '\n}'


rig = '\n'.join([track('look', head, 'y', 'rotate', 'deg'),
                 track('nod', head, 'face', 'translateY', 'px'),
                 track('wave', wing, 'y', 'rotate', 'deg')])
text = replace_block(robot.read_text(encoding='utf-8'), '/* Blender rig */', '/* End rig */', rig)
robot.write_text(text, encoding='utf-8', newline='\n')
print(f'Baked neck, visor and shoulder animation into {robot.name}')

