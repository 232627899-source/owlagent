// Rebuild the application icons from the editable SVG. The optional Blender
// export contains the animated mesh and its material atlas only.
// Run node scripts/pack-owl.mjs --check to detect stale assets without writing files.
// To rebuild, run Blender in background mode with -P scripts/build-companion.py -- <output>,
// then run node scripts/pack-owl.mjs --from <output>.
import assert from 'node:assert/strict'
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'

const root = new URL('../apps/frontend/', import.meta.url)
// Blender renders the same mesh used in the browser. Do not ship .blend or master PNGs.
const check = process.argv.includes('--check')
const from = process.argv.indexOf('--from')
const target = new URL('brand/owlagent.svg', root)
if (from !== -1) {
  assert(!check && process.argv[from + 1], 'Pass --from <Blender output> or --check')
  const dir = process.argv[from + 1]
  await copyFile(resolve(dir, 'owl.bin'), new URL('src/visual/owl.bin', root))
  const atlas = await sharp(resolve(dir, 'materials.png')).webp({ quality: 97 }).toBuffer()
  await writeFile(new URL('src/visual/owl-materials.webp',root),atlas)
}
// One original drawing, with and without the outlined lettering.
const drawing = (await readFile(target,'utf8')).replace(/\r\n/g,'\n')
assert(!/<(?:image|text|script|foreignObject|filter)\b|(?:href|src)=|base64/i.test(drawing))
const mark = drawing.indexOf('<g id="wordmark"')
assert(mark > 0 && drawing.includes('<g id="owl"'))
const master = Buffer.from(drawing.slice(0,mark)
  .replace('0 0 512 419" width="512" height="419"', '91 -5 320 320" width="320" height="320"')
  .replace(/  <linearGradient id="words"[\s\S]*?<\/linearGradient>\n/,'') + '</svg>\r\n')
const meta = await sharp(master).metadata()
assert.equal(meta.width,320)
assert.equal(meta.height,320)
await emit('public/owlagent-logo.svg',master)
// A whole bird is barely ten pixels wide in a browser tab. Keep the original
// glasses, eyes and beak at full width, closing the coat below the face.
const icon = master.toString()
  .replace('91 -5 320 320" width="320" height="320"', '143 -24 216 216" width="64" height="64"')
  .replace(/  <g id="(?:arched-perch|wing-\w+|ribbon-\w+|bow|toe-\d+)"[\s\S]*?<\/g>\n/g, '')
  .replace(/  <(linear|radial)Gradient id="(?:wing|perch|platinum|fold)"[\s\S]*?<\/\1Gradient>\n/g, '')
  .replace(/173\.9 129\.44 C152\.7 .*? 328\.1 129\.44/, '173.9 129.44 C207 176 295 176 328.1 129.44')
  .replace('<defs>', `<style>
  @media (prefers-color-scheme: dark) {
    #midnight-blue path:first-child { stroke: #a9caff; stroke-width: 13; paint-order: stroke fill; }
  }
</style>
<defs>`)
assert(icon.includes('C207 176') && icon.includes('id="eye-right"') && !icon.includes('id="wing-'))
const favicon = Buffer.from(icon)
await emit('public/favicon.svg', favicon)
const raster = (size, source) => sharp(source, { density:432 }).resize(size, size, { kernel: sharp.kernel.lanczos2 })

async function emit(name, bytes) {
  const file = new URL(name, root)
  if (check) {
    const before = await readFile(file)
    if (name.endsWith('.png')) {
      const decode = data => sharp(data).ensureAlpha().raw().toBuffer()
      assert((await decode(before)).equals(await decode(bytes)), name + ' differs from the mascot')
    } else assert(before.toString().replace(/\r\n/g,'\n') === bytes.toString().replace(/\r\n/g,'\n'), name + ' needs an update')
  } else await writeFile(file, bytes)
}

for (const [name,size] of [['favicon',64], ['owlagent-logo',288], ['app-icon-192',192], ['app-icon-512',512]]) {
  const inset = name.startsWith('app-icon') ? Math.round(size * .065) : 0
  const image = raster(size - 2 * inset, name === 'favicon' ? favicon : master)
  if (inset) image.extend({ top:inset, bottom:inset, left:inset, right:inset, background:'#f4f7fc' }).flatten({ background:'#f4f7fc' })
  await emit('public/' + name + '.png', await image.png({ compressionLevel:9 }).toBuffer())
}
const launcher = new URL('../../starting.html', root)
const html = await readFile(launcher, 'utf8')
let page = html
for (const [name,selector] of [['favicon',/(<link rel="icon" type="image\/png" href=")[^"]+/], ['owlagent-logo',/(<img class="owl" src=")[^"]+/]]) {
  const bytes = await readFile(new URL('public/' + name + '.png', root))
  assert(selector.test(page), name + ' missing in starting.html')
  page = page.replace(selector, '$1data:image/png;base64,' + bytes.toString('base64'))
}
await emit('../../starting.html', Buffer.from(page))
console.log(check ? 'Static logos and launcher match the SVG.' : 'Application icons updated.')
