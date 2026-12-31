import { expect, it } from 'vitest'
import type { ServerRecord } from '@shared/domain'
import { commandFor, prepareRun } from '../src/main/core/launch'

const server: ServerRecord = {
  id: 'a', name: 'a', client: '', notes: '', rootDir: 'C:\\a', origin: 'created', port: 30200, database: null, trusted: true, worktree: null, createdAt: '', lastStartedAt: null,
  launch: { type: 'txadmin', build: '38790', dataDir: 'C:\\a\\txData', txPort: 40121 }
}

it('leaves txAdmin free to download recipes, because an interface would also bind its outgoing requests', () => {
  const { env } = commandFor(server, (build) => `C:\\lib\\${build}\\FXServer.exe`, 'C:\\app')
  expect(env).toMatchObject({ TXHOST_DATA_PATH: 'C:\\a\\txData', TXHOST_TXA_PORT: '40121', TXHOST_FXS_PORT: '30200' })
  expect(env).not.toHaveProperty('TXHOST_INTERFACE')
})
it('says at every txAdmin start that the network may reach its login page', async () => {
  expect(await prepareRun(server, { servers: () => [server], appDir: 'C:\\app' })).toEqual([
    "Other devices on your network may be able to open txAdmin's login page, unless Windows Firewall blocks them."
  ])
})
