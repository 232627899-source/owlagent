"""Build OwlAgent's matte blue emblem. Run Blender in background mode with
-P scripts/build-companion.py -- <directory> [--preview].
Coordinates are in the plane of the mark, Y up, Z facing the camera.
"""
import sys, struct, json
from math import sin,cos,pi,radians
from pathlib import Path
import bpy
from mathutils import Vector, Euler, Matrix


output = Path(sys.argv[sys.argv.index('--')+1]).resolve()
output.mkdir(parents=True,exist_ok=True)
preview = '--preview' in sys.argv
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.render.engine='CYCLES'
sc.cycles.samples=16 if preview else 64
sc.cycles.use_denoising=True
sc.cycles.max_bounces=6
sc.cycles.glossy_bounces=4
sc.cycles.sample_clamp_indirect=32
sc.cycles.use_adaptive_sampling=True
sc.cycles.adaptive_threshold=.015
sc.render.resolution_percentage=100
sc.render.resolution_x=sc.render.resolution_y=672 if preview else 2048
sc.render.film_transparent=True
sc.view_settings.view_transform='AgX'
sc.view_settings.look='AgX - Medium High Contrast'
bpy.context.preferences.filepaths.save_version=0
try:
    cp=bpy.context.preferences.addons['cycles'].preferences
    cp.compute_device_type='OPTIX'
    cp.refresh_devices()
    for d in cp.devices:d.use=d.type=='OPTIX'
    if any(d.use for d in cp.devices):sc.cycles.device='GPU'
except Exception:pass

geometries={}
bank=[]
instances=[]
def shape(key,point,around=36,bands=20,loop=False):
    vertices=[]
    faces=[]
    for i in range(bands+int(not loop)):
        for j in range(around):
            vertices.append(point(j*2*pi/around, i/bands))
    for i in range(bands):
        for j in range(around):
            a=i*around+j
            b=i*around+(j+1)%around
            faces.append((a,b,(b+around)%len(vertices),(a+around)%len(vertices)))
    mesh=bpy.data.meshes.new(key)
    mesh.from_pydata(vertices,[],faces)
    mesh.update()
    import bmesh
    bm=bmesh.new()
    bm.from_mesh(mesh)
    bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=.00001)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(mesh)
    bm.free()
    mesh.update()
    mesh.calc_loop_triangles()
    for f in mesh.polygons:f.use_smooth=True
    raw=bytearray()
    for v in mesh.vertices:
        raw.extend(struct.pack('<3h3bx',*[round(x*8192) for x in v.co],*[round(x*127) for x in v.normal]))
    for t in mesh.loop_triangles:raw.extend(struct.pack('<3H',*t.vertices))
    geometries[key]=(mesh,len(bank))
    bank.append((len(mesh.vertices),len(mesh.loop_triangles)*3,raw))


# Reference proportions in design units. The origin is between the glasses and the perch.
# Keep distinct materials for the wings, the eyewear and the pupils.
materials={}
def satin(name,c,metal=.0,rough=.61,spec=.045):
    m=bpy.data.materials.new(name)
    if not m.node_tree:m.use_nodes=True
    s=m.node_tree.nodes.get('Principled BSDF')
    for key,value in [('Base Color',(*c,1)),('Metallic',metal),('Roughness',rough),
                      ('Specular IOR Level',spec),('Coat Weight',0)]:
        s.inputs[key].default_value=value
    if metal>.5:
        # Fine satin texture confined to the metal, with a continuous edge normal.
        tree=m.node_tree
        tex=tree.nodes.new('ShaderNodeTexNoise')
        tex.inputs['Scale'].default_value=145
        tex.inputs['Detail'].default_value=2
        tex.location=(-710,120)
        bump=tree.nodes.new('ShaderNodeBump')
        bump.inputs['Strength'].default_value=.095
        bump.inputs['Distance'].default_value=.00018
        bump.location=(-450,120)
        tree.links.new(tex.outputs['Fac'],bump.inputs['Height'])
        tree.links.new(bump.outputs[0],s.inputs['Normal'])
    materials[name]=m

satin('Wing',(.0042,.007,.075))
satin('Core',(.0047,.007,.082))
satin('Gold',(.852,.517,.144),.69,.447)
satin('Satin',(.863,.508,.148),.65,.498)
satin('Ivory',(.822,.751,.687),0,.674)
satin('Pupil',(.0011,.002,.033))
satin('Silver',(.611,.644,.741),.58,.46)
satin('Perch',(.0032,.006,.079))
satin('Ink',(.001,.002,.016))
def bezier(a,b,c,d,t):
    u=1-t
    return u*u*u*a+3*u*u*t*b+3*u*t*t*c+t*t*t*d
def curve(path):
    # Resample each Bezier segment for the curved shell.
    points=[]
    x,y=path[0]
    for x1,y1,x2,y2,x3,y3,n in path[1:]:
        for j in range(n):
            points.append((bezier(x,x1,x2,x3,j/n),bezier(y,y1,y2,y3,j/n)))
        x,y=x3,y3
    return points

def power(x,k):return (1 if x>=0 else -1)*abs(x)**k
def dome(name,profile,exponent=.64,bands=26,origin=(0,0),mirror=False):
    path=curve(profile)
    if mirror:
        path+=[profile[-1][4:6]]+[(-x,y) for x,y in path[:0:-1]]
    def surface(t,u):
        x,y=path[round(t*len(path)/(2*pi))%len(path)]
        k=cos((u-.5)*pi)**exponent
        return ((origin[0]+(x-origin[0])*k)/100,-(origin[1]+(y-origin[1])*k)/100,power(sin((u-.5)*pi),exponent))
    shape(name,surface,len(path),bands)

# The brow and ear tufts are a single smooth sheet. The lower half is continuous
# behind the wing inlays.
dome('Shell',[(0,-136),(-21,-136,-28,-130,-41,-130,12),(-60,-130,-64,-151,-73,-148,16),
    (-82,-145,-84,-124,-75,-108,16),(-93,-88,-99,-47,-81,-24,27),
    (-100,3,-99,48,-70,102,28),(-51,137.38,-35,131,0,131,21)],.84,44,mirror=True)

def wing(t,u):
    # Arc between the shoulder and the tip. Both sides of the inlay are tangent.
    y=bezier(-26,-1,61,104,u)
    a=bezier(76,30,44,65,u)
    b=bezier(76,123,117,65,u)
    return ((a+b+(b-a)*cos(t))*.005,-y/100,sin(pi*u)**.685*sin(t))
shape('Wing',wing,32,42)
def trim(t,u):
    y=bezier(-26,-1,61,104,u)
    x=bezier(76,30,44,65,u)
    r=sin(pi*u)**.36
    return ((x+2.55*r*cos(t))/100,-y/100,r*sin(t))
shape('Trim',trim,12,42)

def arch(t,u):
    x=power(sin((u-.5)*pi),.91)
    r=cos((u-.5)*pi)**.34
    return (x,power(sin(t),.59)*r-.161*x*x*12,power(cos(t),.65)*r)
shape('Arc',arch,28,60)
dome('Beak',[(0,-49),(-7,-49,-12,-42,-9,-34,14),(-7.5,-30,-2,-18,0,-18,14)],.67,18,origin=(0,-37),mirror=True)
dome('Bow',[(1,4),(5,-3,24,-14,28,-11,12),(32,-8,32,13,28,18,12),(25,21,6,10,1,7,14),
    (0,6,0,5,1,4,4)],.57,16,origin=(16,4))
def ball(t,u):
    a=(u-.5)*pi
    return cos(t)*cos(a),sin(t)*cos(a),sin(a)
shape('Sphere',ball,48,26)
shape('Dot',ball,24,14)
def cushion(t,u):
    x,y,z=ball(t,u)
    return power(x,.61),power(y,.62),power(z,.65)
shape('Bar',cushion,24,16)
def hoop(t,u):
    a=u*2*pi
    r=1+.088*cos(a)
    return r*cos(t),r*sin(t),sin(a)
shape('Hoop',hoop,96,16,True)
def part(g,mat,joint,pos,scale,angles=(0,0,0)):
    geom,index=geometries[g]
    ob=bpy.data.objects.new(joint+' • '+mat,geom)
    sc.collection.objects.link(ob)
    polish=ob.modifiers.new('Rounded edges','SUBSURF')
    polish.render_levels=1
    if not geom.materials:geom.materials.append(None)
    ob.material_slots[0].link='OBJECT'
    ob.material_slots[0].material=materials[mat]
    loc=Matrix.Translation(pos)@Euler(tuple(radians(d) for d in angles),'XYZ').to_matrix().to_4x4()@Matrix.Diagonal((*scale,1))
    ob.matrix_world=loc
    instances.append([index,list(materials).index(mat),joint,[round(x,5) for row in loc for x in row]])
    return ob


def place(g,m,j,x,y,z,w=100,h=100,d=10,tilt=0):
    part(g,m,j,(x/100,-y/100,z/100),(w/100,h/100,d/100),(0,0,tilt))

place('Arc','Perch','Stand',0,127,7,134,11.75,11.8)
place('Shell','Core','Head',0,0,0,d=45)
place('Bar','Gold','Head',0,-70,44,9.63,3.5,3.6)
for s in (-1,1):
    # Wing inlay and a reflective inner piping.
    j='Left' if s<0 else 'Right'
    place('Trim','Silver',j,1*s,0,45,100*s,100,2.8)
    place('Wing','Wing',j,1*s,0,36,100*s,100,18.8)
    place('Bar','Gold','Head',87*s,-70,42,10.97,3.8,4.2)
    place('Dot','Gold','Head',96*s,-70,42,5.45,6.8,6.7)
    x=42.5*s
    place('Sphere','Ink','Head',x,-67,35,37.5,38,12)
    place('Sphere','Ivory','Head',x,-67,43,30.9,30.9,7.3)
    place('Hoop','Gold','Head',x,-67,45,34.8,35.35,5.33)
    place('Sphere','Pupil','Eyes',37.4*s,-67,50,14.75,14.75,6.8)
    place('Bow','Satin','Body',0,0,49,s*100,100,6.6)
    for k in range(3):
        place('Dot','Gold','Stand',s*(16.5+10.7*k),127,22,6.85,16.4,9,2*s*(k-1))
place('Beak','Gold','Head',0,0,47,d=10.7)
place('Bar','Satin','Body',0,4,51,6.45,8.5,7.86)

meta=json.dumps(dict(meshes=[p[:2] for p in bank],parts=instances),separators=(',',':')).encode()
if len(meta)%2:meta+=b' '
with open(output/'owl.bin','wb') as f:
    f.write(struct.pack('<I',len(meta)))
    f.write(meta)
    for _,_,block in bank:f.write(block)
print('Owl',len(instances),'parts',sum(p[0] for p in bank),'unique vertices')
# A continuous sweep and large area lights keep shadows soft.
sc.world = bpy.data.worlds.new('Dark room')
sc.world.color=(.15,.142,.152)
def light(pos,width,height,power,color,target=(0,0,0)):
    bpy.ops.object.light_add(type='AREA',location=pos)
    obj=bpy.context.object
    obj.data.shape='RECTANGLE'
    obj.data.size,obj.data.size_y=width,height
    obj.data.energy=power
    obj.data.color=color
    aim(obj,target)
    return obj
def aim(obj,target):
    z=(obj.location-Vector(target)).normalized()
    x=Vector((0,1,0)).cross(z).normalized()
    y=z.cross(x)
    obj.rotation_euler=Matrix((x,y,z)).transposed().to_euler()
bpy.ops.object.camera_add(location=(0,0,7))
cam=sc.camera=bpy.context.object
cam.data.type='ORTHO'
cam.data.ortho_scale=3.32
cam.rotation_euler=(0,0,0)
light((-3.8,5.3,4.8),5.4,4.7,476,(1,.949,.904))
light((3.9,3.45,3.84),3.76,4.71,256,(.973,.981,1))
light((0,5.3,-1.65),4.28,3.91,415,(.965,.97,1))
surface=bpy.data.meshes.new('Seamless paper')
cross=[(25,-1.554)]+[(-.75-2.6*sin(i*pi/72),1.046-2.6*cos(i*pi/72)) for i in range(37)]+[(-3.35,15)]
surface.from_pydata([(x,y,z) for z,y in cross for x in [-22,22]],[],[(i,i+1,i+3,i+2) for i in range(0,2*len(cross)-2,2)])
for f in surface.polygons:f.use_smooth=True
paper=bpy.data.objects.new('Porcelain sweep',surface)
sc.collection.objects.link(paper)
satin('Chalk',(.402,.336,.336))
paper.data.materials.append(materials['Chalk'])

light((-.21,1.07,6.4),4.8,3.67,120,(1,.936,.889))
light((3.14,-.39,-.95),1.88,2.82,118,(.728,.81,1))
light((-2.87,-.51,-.95),1.88,2.82,94,(.748,.81,1))
bpy.context.view_layer.update()
dg=bpy.context.evaluated_depsgraph_get()
arc=next(o for o in sc.objects if o.type=='MESH' and o.data.name=='Arc')
ev=arc.evaluated_get(dg)
floor_y=min((ev.matrix_world@v.co).y for v in ev.data.vertices)
print('Plinth Y:',floor_y)
paper.location.y=floor_y+1.554+.0005
paper.visible_camera=False
sc.render.filepath=str(output/'blue-studio.png')
if not preview:
    bpy.ops.wm.save_as_mainfile(filepath=str(output/'OwlAgent.blend'))
    bpy.ops.render.render(write_still=True)
paper.visible_camera=True
sc.render.film_transparent=False
sc.render.resolution_x,sc.render.resolution_y=((740,740) if preview else (3840,3840))
cam.data.type='PERSP'
cam.location=(0,-.04,11.32)
aim(cam,(0,-.04,.08))
cam.data.lens=114
sc.render.filepath=str(output/'blue-front.png')
if not preview:bpy.ops.wm.save_as_mainfile(filepath=str(output/'OwlAgent-Studio.blend'))

# Record how the same soft boxes fall on each finish over a range of normals.
# Use the same scale for each sphere, with a gutter for mip filtering in WebGL.
if not preview:
    for ob in list(sc.objects):
        if ob.type=='MESH':ob.hide_render=True
        if ob.type=='LIGHT':
            ob.location*=5
            ob.data.energy*=25
            ob.data.size*=5
            ob.data.size_y*=5
    cam.data.type='ORTHO'
    cam.location=(0,0,15)
    cam.data.ortho_scale=6
    sc.render.resolution_x=sc.render.resolution_y=768
    sc.cycles.samples=16
    sc.render.film_transparent=True
    for i,material in enumerate(list(materials.values())[:-1]):
        bpy.ops.mesh.primitive_uv_sphere_add(segments=96,ring_count=64,radius=.975,
            location=(-2+2*(i%3),2-2*(i//3),0))
        ob=bpy.context.object
        ob.data.materials.append(material)
        ob.visible_glossy=ob.visible_diffuse=ob.visible_shadow=False
        for f in ob.data.polygons:f.use_smooth=True
    sc.render.filepath=str(output/'materials.png')
    bpy.ops.render.render(write_still=True)
    bpy.ops.wm.open_mainfile(filepath=str(output/'OwlAgent-Studio.blend'))
bpy.ops.render.render(write_still=True)
