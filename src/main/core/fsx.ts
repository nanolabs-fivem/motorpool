import { randomBytes } from 'node:crypto'
import { open, readdir, realpath, rename, stat, lstat } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { isErrno } from './errors'

export const newId = (): string => randomBytes(8).toString('hex')

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (e) {
    if (isErrno(e, 'ENOENT') || isErrno(e, 'ENOTDIR')) return false
    throw e
  }
}

const norm = (p: string): string => resolve(p).replace(/[\\/]+$/, '').toLowerCase()
export const samePath = (a: string, b: string): boolean => norm(a) === norm(b)
/** True when `child` is `parent` or below it. Case-insensitive, as Windows is. */
export function isInside(child: string, parent: string): boolean {
  const c = norm(child)
  const p = norm(parent)
  return c === p || c.startsWith(p + sep)
}

/** Where a path really leads. One that is gone is placed by its parent folder. */
const settled = (path: string): Promise<string> => realpath(path).catch(() => realpath(dirname(path)).then((parent) => join(parent, basename(path)), () => path))
/** Like samePath, but sees through links and short names. */
export const sameFolder = async (a: string, b: string): Promise<boolean> => samePath(a, b) || samePath(await settled(a), await settled(b))

/** Antivirus and indexers briefly hold new files open on Windows, so a rename may need a few tries. */
export async function renameRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to)
    } catch (e) {
      const transient = isErrno(e, 'EPERM') || isErrno(e, 'EACCES') || isErrno(e, 'EBUSY')
      if (!transient || attempt >= 9) throw e
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)))
    }
  }
}

export async function writeAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${newId()}.tmp`
  const file = await open(tmp, 'wx')
  try {
    await file.writeFile(content, 'utf8')
    await file.sync()
  } finally {
    await file.close()
  }
  await renameRetry(tmp, path)
}

/** Total size of regular files. Links are not followed. */
export async function folderSize(dir: string): Promise<number> {
  let total = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) total += await folderSize(path)
    else if (entry.isFile()) total += (await lstat(path)).size
  }
  return total
}
