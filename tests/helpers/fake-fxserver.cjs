// Stands in for FXServer where the config matters: runs its command line and cfgs by FXServer's own rules
// (exec is relative to the working folder and runs in place), listens on every endpoint, and reports what it was told.
const { readFileSync } = require('node:fs')
const net = require('node:net')
const convars = {}
const ports = []
const run = (words) => {
  if (/^set[rsa]?$/i.test(words[0])) words = words.slice(1)
  const [name, value] = words
  if (!name) return
  if (/^exec$/i.test(name)) return exec(value)
  if (/^endpoint_add_tcp$/i.test(name)) return ports.push(Number(value.split(':').at(-1)))
  if (value !== undefined) convars[name] = value
}
const words = (command) => [...command.matchAll(/"([^"]*)"?|(#.*)|([^\s"]+)/g)].filter((m) => m[2] === undefined).map((m) => m[1] ?? m[3])
const exec = (path) => {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return console.log(`No such config file: ${path}`)
  }
  for (const line of text.split(/[\r\n]+/)) for (const command of line.match(/(?:"[^"]*"?|[^";])+/g) ?? []) if (!/^\s*#/.test(command)) run(words(command))
}
const args = process.argv.slice(2)
for (let i = 0; i < args.length; ) {
  let end = i + 1
  while (end < args.length && !args[end].startsWith('+')) end++
  run([args[i].slice(1), ...args.slice(i + 1, end)])
  i = end
}
for (const port of ports) net.createServer().on('error', () => process.exit(1)).listen(port, '127.0.0.1')
console.log(`state ${JSON.stringify({ ports, convars, cwd: process.cwd(), args })}`)
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => l === 'quit' && process.exit(0)).on('close', () => process.exit(0))
setInterval(() => {}, 1000)
