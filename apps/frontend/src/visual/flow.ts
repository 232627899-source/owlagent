import { CatmullRomCurve3, Matrix4, Vector3 } from './three-math.js'

// Design coordinates refer to the lower 432 pixels of the 1920 × 1080 scene.
const stations = [-180, 0, 165, 335, 530, 745, 960, 1175, 1390, 1585, 1755, 1920, 2100]
const samples = 108
const projection = new Matrix4().makePerspective(-960 / 3000, 960 / 3000, 216 / 3000, -216 / 3000, 1, 5000)

function rail(ys: number[], phase: number, side: number) {
  const curve = new CatmullRomCurve3(ys.map((y, i) =>
    new Vector3(stations[i] - 960, 864 - y, side * 105 * Math.sin(i * .86 + phase) - 3000)
  ), false, 'catmullrom', .55)
  return Array.from({ length: samples + 1 }, (_, i) => curve.getPoint(i / samples))
}

function veil(near: number[], far: number[], phase: number, colors: string[], lines: number) {
  return { a: rail(near, phase, 1), b: rail(far, phase, -1), phase, colors, lines }
}

const veils = [
  veil([845,875,925,930,932,988,1060,1070,1035,915,860,863,910],
       [1090,1010,937,921,968,1075,1090,1030,955,927,939,954,904],
       5.7, ['#4267a5','#80a3d3','#7089b8','#4471b2'], 10),
  veil([770,755,826,948,1012,1032,1040,1012,931,880,846,755,712],
       [893,936,911,872,896,1000,1100,1060,1000,932,826,712,715],
       2.9, ['#447bb7','#729ad3','#79a1cd','#6d91d1'], 16),
  veil([737,802,896,941,941,981,1038,1028,995,995,945,859,760],
       [945,955,935,906,957,1044,1059,975,907,886,917,949,929],
       .4, ['#5486c3','#739bc9','#5a76ad','#4e80bf'], 10),
]

type Size = { w: number; h: number; dpr: number }

// The first message transfers the drawing surface. Later messages only resize it.
let resizeSurface: ((size: Size) => void) | undefined
self.onmessage = ({ data }: MessageEvent<Size & { surface?: OffscreenCanvas }>) => {
  if (data.surface) resizeSurface = startFlow(data.surface)
  resizeSurface?.(data)
}

function startFlow(canvas: OffscreenCanvas) {
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const p = new Vector3()
  const xy = new Float32Array((samples + 1) * 2)
  const motion = new Float32Array(samples + 1)
  const lift = new Float32Array(samples + 1)
  const roll = new Float32Array(samples + 1)
  let width = 0, height = 0, frame = 0, last = 0, ratio = 0
  let gradients: CanvasGradient[] = []

  function resize({ w, h, dpr }: Size) {
    if (!ctx || (w === width && h === height && dpr === ratio)) return
    ratio = dpr
    width = w
    height = h
    cancelAnimationFrame(frame)
    if (!w || !h) return
    const scale = Math.min(dpr, 2, Math.sqrt(1152000 / (w*h)))
    canvas.width = Math.max(1, Math.round(w * scale))
    canvas.height = Math.max(1, Math.round(h * scale))
    ctx.setTransform(canvas.width / w, 0, 0, canvas.height / h, 0, 0)
    gradients = veils.map(({ colors }) => {
      const g = ctx.createLinearGradient(0, 0, w, 0)
      g.addColorStop(0, colors[0])
      g.addColorStop(.22, colors[1] + 'bd')
      g.addColorStop(.5, colors[2] + '39')
      g.addColorStop(.78, colors[2] + 'cd')
      g.addColorStop(1, colors[3])
      return g
    })
    last = 0
    frame = requestAnimationFrame(draw)
  }

  function pulse(c: OffscreenCanvasRenderingContext2D, position: number, direction: number, color: string) {
    const visibility = Math.min(1, (Math.abs(position - samples / 2) - 14) / 12)
    if (visibility <= 0) return
    const index = Math.min(Math.floor(position), samples - 1)
    const f = position - index
    const x = xy[index*2] * (1-f) + xy[index*2+2] * f
    const y = xy[index*2+1] * (1-f) + xy[index*2+3] * f
    const glow = c.createRadialGradient(x,y,0,x,y,13)
    glow.addColorStop(0, color + 'cc')
    glow.addColorStop(.25, color + '64')
    glow.addColorStop(1, color + '00')
    c.fillStyle = glow
    c.globalAlpha = visibility
    c.fillRect(x-13, y-13, 26, 26)
    c.fillStyle = '#ddefff'
    c.beginPath()
    c.arc(x,y,1.55,0,Math.PI*2)
    c.fill()
    c.lineWidth = 1.2
    c.strokeStyle = color
    let px = x, py = y
    for (let k=0; k<6; k++) {
      const i = (index + (direction < 0 ? 1 : 0) - k * direction)*2
      if (i < 0 || i >= xy.length) break
      c.globalAlpha = .72 * (1-k/6)**2 * visibility
      c.beginPath()
      c.moveTo(px,py)
      px = xy[i]
      py = xy[i+1]
      c.lineTo(px,py)
      c.stroke()
    }
  }

  function draw(now: number) {
    if (!ctx) return
    frame = requestAnimationFrame(draw)
    const interval = 1000 / (width < 580 ? 18 : 24)
    if (now - last < interval && last) return
    last = now - ((now-last) % interval)
    const t = now * .001
    ctx.clearRect(0,0,width,height)
    for (let layer=0; layer<veils.length; layer++) {
      const { a,b,phase,lines,colors } = veils[layer]
      for (let i=0; i<=samples; i++) {
        motion[i] = Math.sin(t*.44 + phase + i*.116)
        lift[i] = 21*Math.sin(phase+i/6 + t*.28)
        roll[i] = Math.cos(phase+i*.16 - t*.36)
      }
      for (let j=0; j<=lines; j++) {
        const v = j/lines, arch = 4*v*(1-v)
        ctx.beginPath()
        for (let i=0; i<=samples; i++) {
          p.lerpVectors(a[i],b[i],v)
          p.x += arch*44*motion[i]
          p.y += arch*lift[i] + motion[i]*(12-19*v)
          p.z += (arch*75+18)*roll[i]
          p.applyMatrix4(projection)
          const x = xy[i*2] = (.5 + p.x*.5) * width
          const y = xy[i*2+1] = (.5 - p.y*.5) * height
          ctx.lineTo(x,y)
        }
        ctx.strokeStyle = gradients[layer]
        ctx.globalAlpha = (.23 + (1-arch)**4*.29) * (layer === 0 ? .66 : 1)
        ctx.lineWidth = .78
        ctx.stroke()
        if (j === 0 || j === lines) {
          ctx.lineWidth = 5
          ctx.globalAlpha = .045
          ctx.stroke()
        }
        if (j === 2 || j === lines-3) {
          const dir = j === 2 ? 1 : -1
          const progress = (t*(.047+.004*layer) + phase*.24 + (dir < 0 ? .36 : 0)) % 1
          const pos = (dir === 1 ? progress : 1-progress) * samples
          pulse(ctx,pos,dir,colors[dir === 1 ? 0 : 3])
        }
      }
    }
  }
  return resize
}
