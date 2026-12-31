import { expect, it } from 'vitest'
import { joinInGame } from '../src/main/core/game'

it('has Explorer open the link, because FiveM refuses to be started by Motorpool', async () => {
  const started: [string, string[]][] = []
  await joinInGame(30122, async (exe, args) => void started.push([exe, args]))
  expect(started).toEqual([[expect.stringMatching(/\\explorer\.exe$/i), ['fivem://connect/127.0.0.1:30122']]])
})

it('says so when Explorer cannot be started', async () => {
  await expect(joinInGame(30122, () => Promise.reject(new Error('Blocked.')))).rejects.toMatchObject({ code: 'open', message: 'FiveM could not be opened. Blocked.' })
})
