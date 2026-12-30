import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createConnection, type Connection } from 'mysql2/promise'
import { DatabaseName, type DatabaseStatus, type Settings } from '@shared/domain'
import { AppError, messageOf } from './errors'
import { exists } from './fsx'
import { runTool } from './run'
import type { Vault } from './vault'

const HOSTS = ['localhost', '127.0.0.1', '::1']
const ident = (name: string): string => `\`${DatabaseName.parse(name)}\``
/** `_` and `%` are wildcards in a GRANT, so an unescaped name would also open similarly named databases. */
const grantIdent = (name: string): string => `\`${DatabaseName.parse(name).replace(/_/g, '\\_')}\``

export class DatabaseService {
  constructor(
    private readonly settings: () => Settings,
    private readonly vault: Vault
  ) {}

  private async connect(): Promise<Connection> {
    const login = this.vault.databaseLogin()
    if (!login) throw new AppError('db-login', 'Add your MariaDB login in Settings first.')
    const { databaseHost: host, databasePort: port } = this.settings()
    try {
      return await createConnection({ host, port, user: login.user, password: login.password, connectTimeout: 5000 })
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? e.code : null
      if (code === 'ER_ACCESS_DENIED_ERROR') throw new AppError('db-login', 'MariaDB refused that login.')
      throw new AppError('db-down', `Could not reach MariaDB at ${host}:${port}. ${messageOf(e)}`)
    }
  }
  private async using<T>(work: (c: Connection) => Promise<T>): Promise<T> {
    const c = await this.connect()
    try {
      return await work(c)
    } finally {
      await c.end().catch(() => undefined)
    }
  }

  async status(): Promise<DatabaseStatus> {
    const user = this.vault.databaseLogin()?.user ?? null
    if (!user) return { configured: false, reachable: false, user, version: null, message: null }
    try {
      const version = await this.using(async (c) => (await c.query('SELECT VERSION() AS v'))[0] as { v: string }[])
      return { configured: true, reachable: true, user, version: version[0]?.v ?? null, message: null }
    } catch (e) {
      return { configured: true, reachable: false, user, version: null, message: messageOf(e) }
    }
  }

  exists(name: string): Promise<boolean> {
    return this.using(async (c) => ((await c.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = ?', [name]))[0] as unknown[]).length > 0)
  }

  /** Tables a dump cannot read at one moment in time while something writes to them. */
  tablesWithoutSnapshots(name: string): Promise<string[]> {
    return this.using(async (c) => {
      const [rows] = await c.query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type <> 'VIEW' AND (engine IS NULL OR engine <> 'InnoDB')", [name])
      return (rows as { name: string }[]).map((r) => r.name)
    })
  }

  /** Creates the database and a user that can reach nothing else. Fails if either exists. */
  async create(name: string): Promise<{ name: string; user: string; connection: string }> {
    const password = randomBytes(18).toString('hex')
    const { databaseHost, databasePort } = this.settings()
    await this.using(async (c) => {
      if (((await c.query('SELECT 1 FROM mysql.user WHERE user = ?', [name]))[0] as unknown[]).length) throw new AppError('db-user', `A database user called ${name} already exists.`)
      try {
        await c.query(`CREATE DATABASE ${ident(name)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`)
      } catch (e) {
        if (e instanceof Error && 'code' in e && e.code === 'ER_DB_CREATE_EXISTS') throw new AppError('db-exists', `A database called ${name} already exists.`)
        throw e
      }
      try {
        for (const host of HOSTS) {
          await c.query('CREATE USER ?@? IDENTIFIED BY ?', [name, host, password])
          await c.query(`GRANT ALL PRIVILEGES ON ${grantIdent(name)}.* TO ?@?`, [name, host])
        }
      } catch (e) {
        await this.dropWith(c, name, name)
        throw e
      }
    })
    return { name, user: name, connection: `mysql://${name}:${password}@${databaseHost}:${databasePort}/${name}?charset=utf8mb4` }
  }

  drop(name: string, user: string): Promise<void> {
    return this.using((c) => this.dropWith(c, name, user))
  }
  private async dropWith(c: Connection, name: string, user: string): Promise<void> {
    await c.query(`DROP DATABASE IF EXISTS ${ident(name)}`)
    for (const host of HOSTS) await c.query('DROP USER IF EXISTS ?@?', [user, host])
  }

  async dump(name: string, file: string, signal?: AbortSignal): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    const { args, env } = this.clientLogin()
    await runTool(await this.tool('mariadb-dump.exe'), [...args, '--single-transaction', '--routines', '--triggers', '--events', '--hex-blob', `--result-file=${file}`, DatabaseName.parse(name)], { env, signal })
    // A dump that was cut short looks fine until you need it.
    const handle = await open(file)
    try {
      const { size } = await stat(file)
      const tail = Buffer.alloc(Math.min(300, size))
      await handle.read(tail, 0, tail.length, size - tail.length)
      if (!tail.toString().includes('Dump completed')) throw new AppError('bad-dump', 'The database backup is incomplete, so nothing was deleted.')
    } finally {
      await handle.close()
    }
  }

  async import(name: string, file: string, signal?: AbortSignal): Promise<void> {
    const { args, env } = this.clientLogin()
    await runTool(await this.tool('mariadb.exe'), [...args, `--database=${DatabaseName.parse(name)}`], { env, signal, stdinFile: file })
  }

  /** The password travels in the environment: a command line is visible to every program. */
  private clientLogin(): { args: string[]; env: NodeJS.ProcessEnv } {
    const login = this.vault.databaseLogin()
    if (!login) throw new AppError('db-login', 'Add your MariaDB login in Settings first.')
    const { databaseHost, databasePort } = this.settings()
    return {
      args: ['--no-defaults', `--host=${databaseHost}`, `--port=${databasePort}`, '--protocol=tcp', `--user=${login.user}`, '--default-character-set=utf8mb4'],
      env: { ...process.env, MYSQL_PWD: login.password }
    }
  }

  private async tool(name: string): Promise<string> {
    const configured = this.settings().databaseBinDir
    if (configured) {
      const path = join(configured, name)
      if (await exists(path)) return path
      throw new AppError('tool-missing', `${name} is not in ${configured}. Check the MariaDB tools folder in Settings.`)
    }
    const programs = process.env.ProgramFiles ?? 'C:\\Program Files'
    const found = await locate(programs, name)
    if (!found) throw new AppError('tool-missing', `Could not find ${name}. Set the MariaDB tools folder in Settings.`)
    return found
  }
}

async function locate(programs: string, name: string): Promise<string | null> {
  const dirs = (await readdir(programs).catch(() => [] as string[])).filter((d) => /^MariaDB /i.test(d)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  for (const dir of dirs) {
    const path = join(programs, dir, 'bin', name)
    if (await exists(path)) return path
  }
  return null
}
