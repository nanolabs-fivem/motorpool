// Stands in for FXServer: echoes commands, obeys quit, and can misbehave on request.
const mode = process.argv[2]
const net = require('node:net')
const port = Number(process.argv[3])
if (mode === 'crash') {
  console.log('Scanning resources.')
  console.error('Fatal Error: This server does not have a license key specified.')
  process.exit(1)
}
if (mode === 'family') console.log('child ' + require('node:child_process').spawn(process.execPath, [__filename, 'stubborn', '0'], { detached: true, stdio: 'ignore' }).pid)
if (port) net.createServer().listen(port, '127.0.0.1')
console.log('env ' + (process.env.MOTORPOOL_TEST_SECRET ?? 'clean'))
require('node:readline').createInterface({ input: process.stdin }).on('line', (l) => {
  if (l === 'quit' && mode !== 'stubborn') process.exit(0)
  console.log('got ' + l)
})
setInterval(() => {}, 1000)
