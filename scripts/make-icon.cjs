// Renders resources/icon/*.svg and resources/tray/*.svg to icon and tray files. Run: pnpm exec electron scripts/make-icon.cjs
const { app, BrowserWindow } = require('electron')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')

const dir = join(__dirname, '../resources')
const ICON_SIZES = [16, 20, 24, 32, 40, 48, 64, 256]
const TRAY_SIZES = [16, 20, 24, 32]
const TRAY_COLOURS = { 'tray-on-dark.ico': '#FFFFFF', 'tray-on-light.ico': '#1A1A1A' }

function ico(sizes, images) {
  const head = Buffer.alloc(6 + 16 * sizes.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(sizes.length, 4)
  let offset = head.length
  sizes.forEach((size, i) => {
    const at = 6 + 16 * i
    head[at] = head[at + 1] = size % 256
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(images[i].length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += images[i].length
  })
  return Buffer.concat([head, ...images])
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, webPreferences: { offscreen: true } })
  await window.loadURL('about:blank')

  const render = async (folder, size, colour) => {
    const svg = readFileSync(join(dir, folder, `${size}.svg`)).toString('base64')
    const png = await window.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const image = new Image()
      image.onload = () => {
        const canvas = document.createElement('canvas')
        canvas.width = canvas.height = ${size}
        const context = canvas.getContext('2d')
        context.drawImage(image, 0, 0, ${size}, ${size})
        const colour = ${JSON.stringify(colour ?? null)}
        if (colour) {
          context.globalCompositeOperation = 'source-in'
          context.fillStyle = colour
          context.fillRect(0, 0, ${size}, ${size})
        }
        resolve(canvas.toDataURL().split(',')[1])
      }
      image.onerror = () => reject(new Error('Could not read ${folder}/${size}.svg'))
      image.src = 'data:image/svg+xml;base64,${svg}'
    })`)
    return Buffer.from(png, 'base64')
  }

  const icons = await Promise.all(ICON_SIZES.map((size) => render('icon', size)))
  writeFileSync(join(dir, 'icon.ico'), ico(ICON_SIZES, icons))
  writeFileSync(join(dir, 'icon.png'), icons[ICON_SIZES.indexOf(256)])
  for (const [file, colour] of Object.entries(TRAY_COLOURS)) {
    writeFileSync(join(dir, file), ico(TRAY_SIZES, await Promise.all(TRAY_SIZES.map((size) => render('tray', size, colour)))))
  }
  app.quit()
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
