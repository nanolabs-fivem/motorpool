import { z } from 'zod'
import type { LicenseKeyInfo } from '@shared/domain'
import { AppError } from './errors'
import { newId } from './fsx'
import { JsonFile } from './store'

/** Supplied by the shell; backed by Windows DPAPI through Electron. */
export interface Cipher {
  encrypt(plain: string): string
  decrypt(sealed: string): string
}

const VaultData = z.object({
  keys: z.array(z.object({ id: z.string(), label: z.string(), hint: z.string(), sealed: z.string() })),
  database: z.object({ user: z.string(), sealed: z.string() }).nullable()
})
type VaultData = z.infer<typeof VaultData>

export class Vault {
  private constructor(
    private readonly file: JsonFile<VaultData>,
    private readonly cipher: Cipher
  ) {}

  static async open(path: string, cipher: Cipher, onNotice: (t: string) => void): Promise<Vault> {
    return new Vault(await JsonFile.open(path, VaultData, { keys: [], database: null }, onNotice), cipher)
  }

  listKeys(): LicenseKeyInfo[] {
    return this.file.get().keys.map(({ id, label, hint }) => ({ id, label, hint }))
  }

  async addKey(label: string, key: string): Promise<LicenseKeyInfo> {
    const info = { id: newId(), label, hint: `…${key.slice(-4)}` }
    const sealed = this.cipher.encrypt(key)
    await this.file.update((v) => ({ ...v, keys: [...v.keys, { ...info, sealed }] }))
    return info
  }

  async removeKey(id: string): Promise<void> {
    await this.file.update((v) => ({ ...v, keys: v.keys.filter((k) => k.id !== id) }))
  }

  revealKey(id: string): string {
    const entry = this.file.get().keys.find((k) => k.id === id)
    if (!entry) throw new AppError('key-missing', 'That licence key is no longer saved. Pick another one.')
    return this.open(entry.sealed)
  }

  async setDatabaseLogin(user: string, password: string): Promise<void> {
    const sealed = this.cipher.encrypt(password)
    await this.file.update((v) => ({ ...v, database: { user, sealed } }))
  }

  databaseLogin(): { user: string; password: string } | null {
    const login = this.file.get().database
    return login && { user: login.user, password: this.open(login.sealed) }
  }

  private open(sealed: string): string {
    try {
      return this.cipher.decrypt(sealed)
    } catch {
      throw new AppError('vault-locked', 'Windows could not decrypt a saved secret. Enter it again in Settings.')
    }
  }
}
