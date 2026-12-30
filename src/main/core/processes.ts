import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { join } from 'node:path'
import { z } from 'zod'
import { AppError } from './errors'
import { isInside, samePath } from './fsx'
import { runTool } from './run'

export interface Proc {
  pid: number
  ppid: number
  /** Creation time in ms. With the pid, this identifies a process for good. */
  created: number
  /** Null when Windows will not tell us, e.g. for a program run as administrator. */
  exe: string | null
  name: string
  /** Working folder. Only looked up for FXServer. */
  cwd: string | null
  /** May hold tokens. Match against it; never log or show it. */
  cmd: string
}
export const ProcIdentity = z.object({ pid: z.number(), created: z.number(), exe: z.string() })
export type ProcIdentity = z.infer<typeof ProcIdentity>

export interface ProcessTable {
  snapshot(): Promise<Snapshot>
  /** Force-stops exactly this process and its descendants. False if it is already gone. */
  killTree(target: ProcIdentity): Promise<boolean>
}

export class Snapshot {
  private readonly byPid: Map<number, Proc>
  constructor(readonly all: Proc[]) {
    this.byPid = new Map(all.map((p) => [p.pid, p]))
  }
  get(pid: number): Proc | undefined {
    return this.byPid.get(pid)
  }
  find(id: ProcIdentity): Proc | undefined {
    const p = this.byPid.get(id.pid)
    return p?.exe && Math.abs(p.created - id.created) < 2 && samePath(p.exe, id.exe) ? p : undefined
  }
  /** Windows reuses parent pids, so a parent only counts if it is older than its child. */
  parent(p: Proc): Proc | undefined {
    const parent = this.byPid.get(p.ppid)
    return parent && parent.pid !== p.pid && parent.created <= p.created ? parent : undefined
  }
  ancestors(p: Proc): Proc[] {
    const chain: Proc[] = []
    for (let at = this.parent(p); at && !chain.includes(at); at = this.parent(at)) chain.push(at)
    return chain
  }
  descendants(p: Proc): Proc[] {
    return this.all.filter((q) => q !== p && this.ancestors(q).includes(p))
  }
  anyInside(dir: string): boolean {
    return this.all.some((p) => p.exe && isInside(p.exe, dir))
  }
}
export const identityOf = (p: Proc): ProcIdentity => ({ pid: p.pid, created: p.created, exe: p.exe ?? '' })

const SYSTEM32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
const SCRIPT = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text;
public static class Cwd {
  [DllImport("kernel32")] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] into, IntPtr size, out IntPtr read);
  [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr h, int kind, byte[] into, int size, out int needed);
  static byte[] Read(IntPtr h, long at, int size) { var b = new byte[size]; IntPtr n; return ReadProcessMemory(h, (IntPtr)at, b, (IntPtr)size, out n) && (int)n == size ? b : null; }
  public static string Of(int pid) {
    var h = OpenProcess(0x0410, false, pid);
    if (h == IntPtr.Zero) return null;
    try {
      var info = new byte[48]; int n;
      if (NtQueryInformationProcess(h, 0, info, 48, out n) != 0) return null;
      var parameters = Read(h, BitConverter.ToInt64(info, 8) + 0x20, 8); if (parameters == null) return null;
      var path = Read(h, BitConverter.ToInt64(parameters, 0) + 0x38, 16); if (path == null) return null;
      var text = Read(h, BitConverter.ToInt64(path, 8), BitConverter.ToUInt16(path, 0));
      return text == null ? null : Encoding.Unicode.GetString(text);
    } finally { CloseHandle(h); }
  }
}
'@
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $rows = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine,Name | ForEach-Object {
    $t = 0; if ($_.CreationDate) { $t = ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }
    $cwd = $null; if ($_.Name -eq 'FXServer.exe') { $cwd = [Cwd]::Of($_.ProcessId) }
    ,@($_.ProcessId, $_.ParentProcessId, $t, $_.ExecutablePath, $_.CommandLine, $_.Name, $cwd) })
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $rows -Compress -Depth 3))
}`
const Rows = z.array(z.tuple([z.number(), z.number(), z.number(), z.string().nullable(), z.string().nullable(), z.string(), z.string().nullable()]))

/** Keeps one PowerShell open, because starting one for every look costs far more than the look. */
export class WindowsProcessTable implements ProcessTable {
  private helper: ChildProcessWithoutNullStreams | null = null
  private pending: Promise<Snapshot> | null = null

  /** Callers that arrive while a look is in progress wait for a fresh one, never a stale one. */
  async snapshot(): Promise<Snapshot> {
    while (this.pending) await this.pending.catch(() => undefined)
    this.pending = this.query().finally(() => (this.pending = null))
    return this.pending
  }

  private query(): Promise<Snapshot> {
    const helper = (this.helper ??= this.launch())
    return new Promise((resolve, reject) => {
      let text = ''
      const finish = (error?: Error): void => {
        clearTimeout(timer)
        helper.stdout.off('data', onData)
        helper.off('exit', onExit)
        if (error) {
          if (this.helper === helper) this.helper = null
          helper.kill()
          return reject(error)
        }
        try {
          resolve(new Snapshot(Rows.parse(JSON.parse(text)).map(([pid, ppid, created, exe, cmd, name, cwd]) => ({ pid, ppid, created, exe, cmd: cmd ?? '', name, cwd }))))
        } catch {
          reject(new AppError('process-list', 'Could not read the list of running programs.'))
        }
      }
      const onData = (d: string): void => {
        text += d
        if (text.endsWith('\n')) finish()
      }
      const onExit = (): void => finish(new AppError('process-list', 'Could not read the list of running programs.'))
      const timer = setTimeout(onExit, 20_000)
      helper.stdout.on('data', onData)
      helper.on('exit', onExit)
      helper.stdin.write('\n')
    })
  }

  private launch(): ChildProcessWithoutNullStreams {
    const exe = join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const child = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT, 'utf16le').toString('base64')], { windowsHide: true })
    child.stdout.setEncoding('utf8')
    child.stderr.resume()
    child.stdin.on('error', () => undefined)
    child.on('error', () => child.emit('exit', null, null))
    return child
  }

  async killTree(target: ProcIdentity): Promise<boolean> {
    const before = await this.snapshot()
    const root = before.find(target)
    if (!root) return false
    const doomed = [root, ...before.descendants(root)].map(identityOf)
    const kill = (pid: number, tree: boolean): Promise<unknown> =>
      runTool(join(SYSTEM32, 'taskkill.exe'), ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F']).catch(() => undefined)
    await kill(root.pid, true)
    for (let attempt = 0; attempt < 10; attempt++) {
      const after = await this.snapshot()
      const left = doomed.filter((d) => after.find(d))
      if (!left.length) return true
      for (const d of left) await kill(d.pid, false)
      await new Promise((r) => setTimeout(r, 300))
    }
    throw new AppError('will-not-stop', 'Windows could not stop every process of this server. It may be running as administrator.')
  }

  dispose(): void {
    this.helper?.kill()
    this.helper = null
  }
}
