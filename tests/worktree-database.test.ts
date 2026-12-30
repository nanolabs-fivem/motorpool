import { existsSync } from 'node:fs'
import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createConnection } from 'mysql2/promise'
import { describe, expect, it } from 'vitest'
import { harness, mariadb, MARIADB } from './helpers/app'
import { harbour, expectNoTrace, listed, LIVE, named, tearDown } from './helpers/harbour'

describe.skipIf(!existsSync(MARIADB))('its database, against a private MariaDB', () => {
  it('is cloned while the parent runs, is all it can reach, and goes without touching the original', async () => {
    const port = 33988
    const stop = await mariadb(port)
    const admin = await createConnection({ host: '127.0.0.1', port, user: 'root', password: 'test-root' })
    const databases = async () => ((await admin.query('SHOW DATABASES'))[0] as { Database: string }[]).map((r) => r.Database)
    try {
      const x = await harness()
      await x.h['settings.update']({ databasePort: port })
      await x.h['database.setLogin']({ user: 'root', password: 'test-root' })
      await admin.query('CREATE DATABASE live')
      await admin.query('CREATE TABLE live.trucks (id INT) ENGINE=InnoDB')
      await admin.query('INSERT INTO live.trucks VALUES (7)')
      await admin.query('CREATE TABLE live.old (id INT) ENGINE=MyISAM')
      const d = await harbour(x, `mysql://root:test-root@127.0.0.1:${port}/live`)
      const before = await listed(d.repo)
      x.procs.push({ pid: 5, ppid: 0, created: 1, exe: join(x.artifactsDir, '38435', 'FXServer.exe'), cmd: '', name: 'FXServer.exe', cwd: d.data })

      expect((await d.make('two', 'main', { database: 'clone' })).error).toContain('Stop Harbour first')
      await expectNoTrace(x, d.repo, before)
      expect(await databases()).not.toContain('mp_ferry')
      await admin.query('DROP TABLE live.old')

      expect(await d.make('two', 'main', { database: 'clone' })).toMatchObject({ status: 'done', error: null })
      const s = await named(x, 'Ferry')
      expect(s).toMatchObject({ database: { name: 'mp_ferry' }, usesDatabase: 'mp_ferry', problems: [] })
      const own = join(x.dir, 'app', 'worktrees', s.id)
      expect((await readdir(own)).sort()).toEqual(['motorpool.cfg', 'run'])
      const mine = await createConnection(/"(mysql:[^"]+)"/.exec(await readFile(join(own, 'motorpool.cfg'), 'utf8'))![1]!)
      expect((await mine.query('SELECT id FROM trucks'))[0]).toEqual([{ id: 7 }])
      await expect(mine.query('SELECT id FROM live.trucks')).rejects.toThrow(/denied/)
      await mine.end()
      for (const file of await readdir(join(own, 'run'))) expect(await readFile(join(own, 'run', file), 'utf8')).not.toContain('test-root')

      expect(await tearDown(x, s.id, { deleteFiles: true, dropDatabase: true, backupDatabase: true })).toMatchObject({ status: 'done', error: null })
      expect(await databases()).toContain('live')
      expect(await databases()).not.toContain('mp_ferry')
      expect(await readdir(x.backupsDir)).toHaveLength(1)
      expect(existsSync(own)).toBe(false)

      // A crash after the clone, for a worktree that was there before.
      await admin.query('CREATE DATABASE mp_half')
      await writeFile(join(x.dir, 'app', 'creating.json'), JSON.stringify({ version: 1, data: [{ id: 'half', rootDir: d.ferry, database: 'mp_half', worktree: { repo: join(d.repo, '.git'), gitDir: join(d.repo, '.git', 'worktrees', 'ferry'), isNew: false, branch: null, base: null, carried: [] } }] }))
      await harness(x.dir)
      expect(await databases()).not.toContain('mp_half')
      expect(existsSync(d.ferry)).toBe(true)

      await writeFile(join(d.data, 'configs', 'secrets.cfg'), `set mysql_connection_string "${LIVE}2"`)
      await writeFile(join(d.data, 'server.cfg'), `exec ./configs/secrets.cfg\nset mysql_connection_string "${LIVE}"`)
      expect((await d.pick({ database: 'clone' })).error).toContain('more than one database')
      expect(existsSync(d.ferry)).toBe(true)
    } finally {
      await admin.end()
      await stop()
    }
  }, 120_000)
})
