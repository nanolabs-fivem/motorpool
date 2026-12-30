export interface Span {
  text: string
  color: string | null
  bold: boolean
}
const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const named = (n: number): string => `var(--ansi-${NAMES[n % 8]})`

/** xterm colour cube, lifted where needed so dark shades stay readable on the console background. */
function xterm(n: number): string {
  if (n < 16) return named(n)
  const grey = 8 + (n - 232) * 10
  const level = (v: number): number => (v ? 55 + v * 40 : 0)
  const c = n - 16
  let rgb = n >= 232 ? [grey, grey, grey] : [level(Math.floor(c / 36)), level(Math.floor(c / 6) % 6), level(c % 6)]
  const light = (0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!) / 255
  if (light < 0.5) rgb = rgb.map((v) => Math.round(v + (255 - v) * ((0.5 - light) / (1 - light))))
  return `rgb(${rgb.join(' ')})`
}

export function parseAnsi(text: string): Span[] {
  const spans: Span[] = []
  let color: string | null = null
  let bold = false
  let last = 0
  // Colour sequences are applied; every other control sequence is dropped.
  for (const m of text.matchAll(/\u001b\[([0-9;]*)m|\u001b\][^\u0007]*(?:\u0007|\u001b\\)|\u001b\[[0-9;?]*[A-Za-ln-z]|\r/g)) {
    if (m.index > last) spans.push({ text: text.slice(last, m.index), color, bold })
    last = m.index + m[0].length
    if (m[1] === undefined) continue
    const codes = m[1].split(';').map(Number)
    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]!
      if (c === 0) [color, bold] = [null, false]
      else if (c === 1) bold = true
      else if (c === 22) bold = false
      else if (c === 39) color = null
      else if (c >= 30 && c <= 37) color = named(c - 30)
      else if (c >= 90 && c <= 97) color = named(c - 90)
      else if ((c === 38 || c === 48) && codes[i + 1] === 5) {
        if (c === 38) color = xterm(codes[i + 2] ?? 7)
        i += 2
      } else if ((c === 38 || c === 48) && codes[i + 1] === 2) {
        if (c === 38) color = `rgb(${codes.slice(i + 2, i + 5).join(' ')})`
        i += 4
      }
    }
  }
  if (last < text.length) spans.push({ text: text.slice(last), color, bold })
  return spans
}
export const plain = (text: string): string => parseAnsi(text).map((s) => s.text).join('')
