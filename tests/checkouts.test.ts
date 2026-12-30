import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import type { ServerRecord } from '@shared/domain'
import { requireSameCheckout, serverHere } from '../src/main/core/checkouts'
import { git } from './helpers/app'
import { put } from './helpers/harbour'
import { tmp } from './helpers/tmp'

const server = (id: string, rootDir: string): ServerRecord => ({
  id, name: id, client: '', notes: '', rootDir, origin: 'adopted', port: null, database: null, trusted: true, worktree: null, createdAt: '', lastStartedAt: null,
  launch: { type: 'fxserver', build: '38435', dataDir: rootDir, cfg: 'server.cfg', onesync: true, extraArgs: [] }
})
/** The server sits below the top of its repository, so the git folder is not among its own files. */
const rig = async () => {
  const repo = join(await tmp(), 'repo')
  await put(repo, { 'data/server.cfg': '' })
  await git(repo, 'init', '-q', '-b', 'main')
  await git(repo, 'add', '-A')
  await git(repo, 'commit', '-qm', 'x')
  const outer = join(repo, '.trees', 'outer')
  await git(repo, 'worktree', 'add', '-q', '-b', 'outer', outer)
  return { repo, outer, parent: server('parent', join(repo, 'data')) }
}

it('still knows the repository of a worktree after git lost its record', async () => {
  const { repo, outer, parent } = await rig()
  await requireSameCheckout([parent], parent, repo)
  await expect(requireSameCheckout([parent], parent, outer)).rejects.toThrow('another copy of the same repository')
  await rm(join(repo, '.git', 'worktrees', 'outer'), { recursive: true })
  await expect(requireSameCheckout([parent], parent, outer)).rejects.toThrow('another copy of the same repository')
  expect(await serverHere([parent], outer)).toMatchObject({ here: null, note: expect.stringContaining('worktree of parent') })
})
it('lets the deepest worktree decide when one sits inside another', async () => {
  const { outer, parent } = await rig()
  const inner = join(outer, '.trees', 'inner')
  await git(outer, 'worktree', 'add', '-q', '-b', 'inner', inner)
  const all = [parent, server('inner', inner)]
  await requireSameCheckout(all, all[1]!, inner)
  await expect(requireSameCheckout(all, all[1]!, outer)).rejects.toThrow('another copy')
  await expect(requireSameCheckout(all, parent, inner)).rejects.toThrow('Use inner')
})
it('leaves servers of other repositories alone, but not one that holds the repository', async () => {
  const { outer } = await rig()
  const dir = await tmp()
  const resource = join(dir, 'server', 'resources', 'own')
  await mkdir(resource, { recursive: true })
  await git(resource, 'init', '-q', '-b', 'main')
  await git(resource, 'commit', '-q', '--allow-empty', '-m', 'x')
  const tree = join(dir, 'tree')
  await git(resource, 'worktree', 'add', '-q', '-b', 'tree', tree)
  const holder = server('holder', join(dir, 'server'))
  await requireSameCheckout([holder], holder, outer)
  await expect(requireSameCheckout([holder], holder, tree)).rejects.toThrow('another copy')
})
