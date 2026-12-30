// The scene uses Three.js for articulation and projection. WebGL2 draws one instanced
// batch per Blender primitive, reusing the same mesh for both sides of the owl.
import { Matrix4, Object3D, OrthographicCamera } from './three-math.js'
import url from './owl.bin?url'
import studioUrl from './owl-materials.webp'

const vertex = `#version 300 es
layout(location=0) in vec3 position;
layout(location=1) in vec3 normal;
layout(location=2) in mat4 instance;
layout(location=6) in vec2 params;
uniform mat4 vp;
uniform mat4 joints[6];
uniform float blink;
out vec3 N, P;
flat out float tile;
void main() {
  int j = int(params.y);
  vec4 pt = instance * vec4(position/8192.,1.);
  P = pt.xyz;
  mat4 joint = joints[j];
  // The shell is one continuous mesh. Blend the upper and lower rig transforms
  // through the neck so that looking around cannot open a gap in the torso.
  if (j == 4 && params.x == 1.) {
    float f = smoothstep(.06,.45,P.y);
    joint = joints[1] * (1.-f) + joint * f;
  }
  N = mat3(joint)*transpose(inverse(mat3(instance)))*normal;
  tile = params.x;
  if (j==5) pt.y = .67 + (pt.y-.67)*(1.-.94*blink);
  gl_Position = vp * joint * pt;
}`

const fragment = `#version 300 es
precision highp float;
in vec3 N, P;
flat in float tile;
uniform sampler2D studio;
out vec4 pixel;
void main(){
  vec3 n = normalize(N);
  vec2 cell = vec2(mod(tile,3.),floor(tile/3.));
  vec2 uv = (cell+.5+vec2(n.x,-n.y)*.465)/3.;
  vec3 c = texture(studio,uv).rgb;
  // Contact shadows stay fixed to the glasses and toes in local space.
  if (tile==0. || tile==1. || tile==7.) {
    // Preserve navy in shadow and bring the upper planes back to the SVG blue.
    float brow = tile==1. ? smoothstep(.81,1.35,P.y) : 0.;
    c = c * vec3(.93,1.06,1.09) + vec3(.009,.028,.044);
    c += brow * vec3(.046,.056,.061);
  }
  if(tile == 1.){
    float bezel = length(vec2(abs(P.x)-.425,P.y-.652));
    c *= .73 + .27*smoothstep(.36,.45,bezel);
    c *= .83 + .17*smoothstep(.08,.18,length(vec2(P.x*.48,P.y+.06)));
  } else if (tile==7.) {
    c *= .79 + .21*smoothstep(.16,.29,abs(abs(P.x)-.27));
  }
  // Match the two small ivory inlays in the SVG. Their positions follow the
  // individual eye joints and use pixel derivatives for the antialiased edge.
  if (tile==5.) {
    float center = sign(P.x)*.374;
    float d = length(P.xy-vec2(center+.041,.716));
    float aa = max(.0001,fwidth(d)*.55);
    c = mix(c,vec3(.99,.995,1.),1.-smoothstep(.047-aa,.047+aa,d));
  } else if (tile==2. || tile==3.) {
    c = c * vec3(1.21,1.065,.308) + vec3(.117,.003,0.);
  } else if (tile==4.) {
    c = mix(c,vec3(.992,.995,1.),.81);
  }
  pixel=vec4(c,1.);
}`

const parts = ['Stand', 'Body', 'Left', 'Right', 'Head', 'Eyes']
type Plan = {
  meshes: [number,number][]
  parts: [number,number,string,number[]][]
}

function compile(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()!
  for (const [type, code] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, code)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program) || 'WebGL unavailable')
  gl.useProgram(program)
  gl.enable(gl.DEPTH_TEST)
  gl.viewport(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight)
  return program
}

// Rasterise at twice the output resolution, resolve multisampled edges, then
// average each 2×2 block. All three passes remain on the GPU.
function smoothing(gl: WebGL2RenderingContext) {
  const w=gl.drawingBufferWidth, h=gl.drawingBufferHeight
  const W=w*2, H=h*2
  const color=gl.createRenderbuffer(), depth=gl.createRenderbuffer(), surface=gl.createRenderbuffer()
  const scene=gl.createFramebuffer(), resolved=gl.createFramebuffer()
  const available = (format:number): Int32Array => gl.getInternalformatParameter(gl.RENDERBUFFER,format,gl.SAMPLES)
  const samples = [4,2].find(n=>available(gl.RGBA8).includes(n) && available(gl.DEPTH_COMPONENT24).includes(n)) ?? 0
  function attach(buffer:WebGLRenderbuffer, format:number, target:number, count:number) {
    gl.bindRenderbuffer(gl.RENDERBUFFER,buffer)
    gl.renderbufferStorageMultisample(gl.RENDERBUFFER,count,format,W,H)
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER,target,gl.RENDERBUFFER,buffer)
  }
  function free() {
    gl.deleteFramebuffer(scene)
    gl.deleteFramebuffer(resolved)
    gl.deleteRenderbuffer(color)
    gl.deleteRenderbuffer(depth)
    gl.deleteRenderbuffer(surface)
  }
  const complete = () => gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
  gl.bindFramebuffer(gl.FRAMEBUFFER,resolved)
  attach(surface,gl.RGBA8,gl.COLOR_ATTACHMENT0,0)
  const valid=complete()
  gl.bindFramebuffer(gl.FRAMEBUFFER,scene)
  attach(color,gl.RGBA8,gl.COLOR_ATTACHMENT0,samples)
  attach(depth,gl.DEPTH_COMPONENT24,gl.DEPTH_ATTACHMENT,samples)
  if (!valid || !complete()) {
    gl.bindFramebuffer(gl.FRAMEBUFFER,null)
    free()
    return
  }
  gl.viewport(0,0,W,H)
  return {
    free,
    resolve() {
      if (samples) {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,resolved)
        gl.blitFramebuffer(0,0,W,H,0,0,W,H,gl.COLOR_BUFFER_BIT,gl.NEAREST)
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER,resolved)
      }
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,null)
      gl.blitFramebuffer(0,0,W,H,0,0,w,h,gl.COLOR_BUFFER_BIT,gl.LINEAR)
      gl.bindFramebuffer(gl.FRAMEBUFFER,scene)
    },
  }
}

function upload(gl: WebGL2RenderingContext, {data,studio,plan,offset}: Model) {
  const texture = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D,texture)
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,studio)
  // Limit the mip chain so that neighbouring material tiles cannot bleed.
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAX_LEVEL,3)
  gl.generateMipmap(gl.TEXTURE_2D)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
  let cursor = offset
  const buffers: WebGLBuffer[] = []
  function buffer(target: number, bytes: Uint8Array | Float32Array) {
    const buf = gl.createBuffer()!
    buffers.push(buf)
    gl.bindBuffer(target,buf)
    gl.bufferData(target,bytes,gl.STATIC_DRAW)
  }
  const batches = plan.meshes.map(([vertices, count], id) => {
    const vao = gl.createVertexArray()!
    gl.bindVertexArray(vao)
    buffer(gl.ARRAY_BUFFER,new Uint8Array(data,cursor,vertices*10))
    cursor += vertices*10
    gl.vertexAttribPointer(0,3,gl.SHORT,false,10,0)
    gl.vertexAttribPointer(1,3,gl.BYTE,true,10,6)
    buffer(gl.ELEMENT_ARRAY_BUFFER,new Uint8Array(data,cursor,count*2))
    cursor += count*2
    const items = plan.parts.filter(p => p[0] === id)
    const params = items.flatMap(([,mat,key,matrix]) => {
      const columns = matrix.map((_,i) => matrix[(i%4)*4+Math.floor(i/4)])
      return [...columns,mat,parts.indexOf(key)]
    })
    buffer(gl.ARRAY_BUFFER,new Float32Array(params))
    for (let k=0; k<7; k++) {
      gl.enableVertexAttribArray(k)
      if (k<2) continue
      gl.vertexAttribPointer(k,k<6?4:2,gl.FLOAT,false,72,(k-2)*16)
      gl.vertexAttribDivisor(k,1)
    }
    return { vao, count, n: items.length }
  })
  return {
    draw() {
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      for (const {vao, count, n} of batches) {
        gl.bindVertexArray(vao)
        gl.drawElementsInstanced(gl.TRIANGLES,count,gl.UNSIGNED_SHORT,0,n)
      }
    },
    free() {
      gl.deleteTexture(texture)
      for (const b of batches) gl.deleteVertexArray(b.vao)
      buffers.forEach(buf => gl.deleteBuffer(buf))
    },
  }
}

type Model = { data: ArrayBuffer; studio: HTMLImageElement; plan: Plan; offset: number }

async function fetchOwl(signal: AbortSignal): Promise<Model> {
  const studio = new Image()
  studio.src = studioUrl
  const mesh = fetch(url,{signal}).then(res => {
    if (!res.ok) throw new Error('Owl model unavailable')
    return res.arrayBuffer()
  })
  const [data] = await Promise.all([mesh, studio.decode()])
  if (data.byteLength < 4) throw new Error('Invalid owl mesh')
  const length = new DataView(data).getUint32(0,true)
  const offset = 4 + length
  if (offset >= data.byteLength) throw new Error('Invalid owl header')
  const plan: Plan = JSON.parse(new TextDecoder().decode(new Uint8Array(data,4,length)))
  const size = plan.meshes.reduce((sum, [vertices, indices]) => sum + vertices*10 + indices*2, offset)
  if (size !== data.byteLength) throw new Error('Truncated owl mesh')
  return {data,studio,plan,offset}
}

// The welcome view and the workbench can be visible at the same time.
// Share their fetch and texture decode, but never share WebGL resources.
let model: Model | undefined
type Request = { controller: AbortController; result: Promise<Model>; users: number }
let pending: Request | undefined
export async function loadOwl(signal: AbortSignal) {
  signal.throwIfAborted()
  if (model) return model
  if (!pending) {
    const controller = new AbortController()
    pending = {controller, result: fetchOwl(controller.signal), users: 0}
  }
  const request = pending
  ++request.users
  const leave = () => {
    if (!--request.users && pending === request) {
      pending = undefined
      if (!model) request.controller.abort()
    }
  }
  signal.addEventListener('abort',leave,{once:true})
  try {
    const value = await request.result
    signal.throwIfAborted()
    model = value
    return value
  } finally {
    signal.removeEventListener('abort',leave)
    if (!signal.aborted) leave()
  }
}

export function mountOwl(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext, source: Model, greet: boolean) {
  const program = compile(gl)
  const mesh = upload(gl,source)
  const quality = smoothing(gl)
  const location = (key:string) => gl.getUniformLocation(program,key)
  const blink = location('blink'), matrices = location('joints[0]')
  const halfWidth = 1.625 * canvas.width / canvas.height
  const camera = new OrthographicCamera(-halfWidth,halfWidth,1.65,-1.6,.1,20)
  camera.position.set(0,0,11)
  camera.updateMatrixWorld()
  const vp = new Matrix4().multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)
  gl.uniformMatrix4fv(location('vp'),false,vp.elements)
  const nodes = parts.map(() => new Object3D())
  const [stand,body,left,right,head,eyes] = nodes
  stand.add(body)
  body.add(left,right,head)
  head.add(eyes)
  const joints = new Float32Array(96)
  const pivots = [[0,0,0],[0,-1.24,.1],[-.76,.26,.36],[.76,.26,.36],[0,.46,0],[0,.67,.5]]
  nodes.forEach((part,i) => {
    const [x,y,z] = pivots[i]
    const [px,py,pz] = pivots[i===5 ? 4 : i>1 ? 1 : 0]
    part.position.set(x-px,y-py,z-pz)
  })

  let target=0, yaw=0, pitch=0, moved=-5000, wave=0
  const track = (e: PointerEvent) => {
    if (e.pointerType !== 'mouse') return
    target = Math.max(-1,Math.min(1,(e.clientX/innerWidth-.5)*2.2))
    moved=performance.now()
  }
  const start=performance.now()
  let frame=0, last=-Infinity
  const compact = canvas.width < 200
  function paint(now:number) {
    frame=requestAnimationFrame(paint)
    if (now-last < (compact ? 64 : 40)) return
    last=now
    const t=(now-start)/1000
    const attentive = document.activeElement?.matches('.composer-input');
    const x = now-moved<2400 && !compact ? target : .35*Math.sin(t*1.23)
    yaw += (x*.184-yaw)*.12
    pitch += ((attentive ? .14 : -.009)-pitch)*.15
    body.rotation.y=yaw*.22
    body.position.y=-1.24+.015*Math.sin(t*2)
    head.rotation.y=yaw
    head.rotation.x=pitch+.029*Math.sin(2.4*t)
    head.rotation.z=.025*Math.sin(t*1.6)
    eyes.position.x+=(.027*x-eyes.position.x)*.31
    eyes.position.y=.21-pitch*.14
    const greeting=greet && !compact && t<2.2 ? Math.sin(Math.PI*t/2.2)**2*(1.33+.136*Math.sin(t*12)) : 0
    wave += (greeting-wave)*.48
    left.rotation.z=-wave
    left.rotation.x=-wave*.17
    right.rotation.z=.012*(1.-Math.cos(2*t))
    stand.updateMatrixWorld()
    nodes.forEach(({matrixWorld},i) => {
      const [x,y,z] = pivots[i]
      const m=matrixWorld.elements
      joints.set(m,i*16)
      for(let k=0;k<3;k++) joints[16*i+12+k]-=m[k]*x+m[4+k]*y+m[8+k]*z
    })
    gl.uniformMatrix4fv(matrices,false,joints)
    gl.uniform1f(blink,Math.max(0,1-Math.abs(t%4.6-2.9)*8))
    mesh.draw()
    quality?.resolve()
  }
  if (!compact) window.addEventListener('pointermove',track,{passive:true})
  paint(start)
  let disposed = false
  const visible = new IntersectionObserver(([entry]) => {
    if (disposed) return
    cancelAnimationFrame(frame)
    if (entry?.isIntersecting) frame=requestAnimationFrame(paint)
  })
  visible.observe(canvas)
  return () => {
    disposed = true
    visible.disconnect()
    cancelAnimationFrame(frame)
    window.removeEventListener('pointermove',track)
    quality?.free()
    mesh.free()
    gl.deleteProgram(program)
  }
}
