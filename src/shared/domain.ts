import { z } from 'zod'

/** Windows device names and characters that cannot be used in a folder name. */
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

export const Id = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i)
export const Build = z.string().regex(/^\d{3,8}$/)
export const Port = z.number().int().min(1024).max(65535)
export const ServerName = z.string().trim().min(1).max(60)
export const FolderName = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,59}$/i, 'Use letters, numbers, dots, dashes and underscores')
  .refine((s) => !RESERVED.test(s.split('.')[0]!) && !s.endsWith('.'), 'Windows reserves that name')
export const DatabaseName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/i)
/** Drive-letter absolute path. UNC and device paths are rejected on purpose. */
export const AbsPath = z.string().regex(/^[a-z]:[\\/][^<>"|?*\0\r\n]*$/i, 'Must be a full Windows path')

/** Path of a cfg below its data folder. Never absolute or escaping: opening a UNC path can leak Windows credentials. */
export const CfgPath = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[^\\/:*?"<>|\0\r\n][^:*?"<>|\0\r\n]*$/, 'Must be a path inside the server data folder')
  .refine((s) => !s.split(/[\\/]/).includes('..'), 'Must stay inside the server data folder')

export const BranchName = z.string().regex(/^[\w][\w./-]{0,199}$/)

export const Launch = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('fxserver'),
    build: Build,
    dataDir: AbsPath,
    cfg: CfgPath,
    onesync: z.boolean(),
    extraArgs: z.array(z.string().max(500)).max(40)
  }),
  z.object({
    type: z.literal('txadmin'),
    build: Build,
    /** Where txAdmin keeps its own profiles (TXHOST_DATA_PATH). */
    dataDir: AbsPath,
    txPort: Port
  }),
  z.object({
    type: z.literal('program'),
    exe: AbsPath,
    args: z.array(z.string().max(500)).max(40),
    cwd: AbsPath,
    /** Non-secret settings, e.g. PANEL_PORT for a second fxManager. */
    env: z.record(z.string().regex(/^[A-Z_][A-Z0-9_]{0,63}$/i), z.string().max(500)),
    /** The game server data it manages, when known. Used to read ports and as the source of a copy. */
    data: z.object({ dir: AbsPath, cfg: CfgPath }).nullable(),
    /** Declared by the user so the build is not deleted from under it. */
    build: Build.nullable(),
    panelUrl: z.string().regex(/^http:\/\/(localhost|127\.0\.0\.1):\d+(\/.*)?$/).nullable()
  })
])
export type Launch = z.infer<typeof Launch>

export const ServerRecord = z.object({
  id: Id,
  name: ServerName,
  /** Who the gig is for. Free text used for grouping. */
  client: z.string().trim().max(60),
  notes: z.string().max(4000),
  /** Everything that belongs to this server lives below here. */
  rootDir: AbsPath,
  origin: z.enum(['created', 'adopted']),
  launch: Launch,
  /** Game port. Null when it cannot be read from the config. */
  port: Port.nullable(),
  /** Set only when Motorpool created the database, so only those can be dropped. */
  database: z.object({ name: DatabaseName, user: z.string().max(80) }).nullable(),
  /** False for servers cloned from a repository until the user agrees to run that code. */
  trusted: z.boolean(),
  /** Set when this server runs a git worktree of another one. `repo` is the git folder they share. */
  worktree: z.object({ parentId: Id, repo: AbsPath }).nullable().default(null),
  createdAt: z.string(),
  lastStartedAt: z.string().nullable()
})
export type ServerRecord = z.infer<typeof ServerRecord>

export type RunState =
  | { status: 'stopped' }
  | { status: 'starting'; since: number; pid: number }
  /** `game` is null when it is the process itself; for managers it says whether their FXServer is up. */
  | { status: 'running'; since: number; pid: number; game: boolean | null }
  | { status: 'stopping'; since: number; pid: number }
  /** Started by something other than this app session. No console. */
  | { status: 'external'; pid: number; since: number | null; game: boolean | null }
  /** An FXServer is running that might be this one. We will not stop it or delete anything under it. */
  | { status: 'unknown'; pids: number[] }
  | { status: 'crashed'; at: number; exitCode: number | null; reason: string | null }

export interface ServerView extends ServerRecord {
  run: RunState
  /** Problems that would stop it starting, in plain words. */
  problems: string[]
  /** An active server using one of the same ports. */
  portHeldBy: { id: string; name: string } | null
  /** Database named in its config, which a copy could clone. */
  usesDatabase: string | null
  /** True when Motorpool wrote its private config, so the licence key can be swapped. */
  keyEditable: boolean
  /** Checked-out branch of a worktree server. Null when detached or not a worktree. */
  branch: string | null
}

export interface ConsoleLine {
  seq: number
  at: number
  stream: 'out' | 'err' | 'in' | 'app'
  /** May contain ANSI colour codes. */
  text: string
}

export interface InstalledArtifact {
  build: string
  path: string
  sizeBytes: number | null
  installedAt: number
  usedBy: { id: string; name: string }[]
  running: boolean
  issues: string[]
}
export interface AvailableArtifact {
  build: string
  channels: ('recommended' | 'latest' | 'critical' | 'optional')[]
  supportEnds: string | null
  /** Problems the community has reported with this build. */
  issues: string[]
}
export interface ArtifactCatalog {
  installed: InstalledArtifact[]
  available: AvailableArtifact[]
  fetchedAt: number | null
  /** Set when the list is stale or partial. */
  warning: string | null
  /** Set when reported issues could not be checked, so none showing does not mean there are none. */
  issuesWarning: string | null
}

export type JobKind = 'artifact' | 'create' | 'teardown'
export interface JobStep {
  title: string
  status: 'pending' | 'running' | 'done' | 'failed' | 'undone'
}
export interface Job {
  id: string
  kind: JobKind
  title: string
  status: 'running' | 'done' | 'failed' | 'cancelled'
  steps: JobStep[]
  /** 0..1 for the current step, null when unknown. */
  progress: number | null
  detail: string | null
  error: string | null
  /** False when something it made could not be removed again. */
  clean: boolean
  startedAt: number
  finishedAt: number | null
  /** Server or build the job produced. */
  resultId: string | null
}

export const Source = z.discriminatedUnion('type', [
  z.object({ type: z.literal('blank') }),
  z.object({ type: z.literal('txadmin') }),
  z.object({
    type: z.literal('git'),
    url: z
      .string()
      .max(500)
      .regex(/^(https:\/\/[^\s]+|git@[\w.-]+:[^\s]+|ssh:\/\/[^\s]+)$/, 'Use an https or ssh repository address'),
    branch: BranchName.nullable(),
    /** Path of the cfg inside the repo; null means look for it. */
    cfg: CfgPath.nullable()
  }),
  z.object({ type: z.literal('copy'), serverId: Id }),
  z.object({
    type: z.literal('worktree'),
    parentId: Id,
    checkout: z.discriminatedUnion('type', [
      z.object({ type: z.literal('existing'), path: AbsPath }),
      /** Without `from`, checks out a branch that exists. With it, starts a new branch there. */
      z.object({ type: z.literal('new'), branch: BranchName, from: BranchName.nullable() })
    ]),
    /** Git-ignored resource folders to bring over, relative to the data folder. */
    carry: z.array(CfgPath).max(20)
  })
])
export type Source = z.infer<typeof Source>

export const CreateRequest = z.object({
  name: ServerName,
  client: z.string().trim().max(60),
  folder: FolderName,
  source: Source,
  build: Build,
  port: Port,
  licenseKeyId: Id.nullable(),
  /** 'clone' is only valid with a copy or worktree source. Copies never keep pointing at the original's database. */
  database: z.enum(['none', 'empty', 'clone'])
})
export type CreateRequest = z.infer<typeof CreateRequest>

/** What a server's repository offers for a new worktree server. */
export interface WorktreeOptions {
  repoDir: string
  currentBranch: string | null
  /** Local branches, then remote-tracking ones. */
  branches: string[]
  /** `problem` says why one cannot be used, or is null. */
  worktrees: { path: string; branch: string | null; problem: string | null }[]
  carry: { path: string; links: boolean }[]
}

/** What we found when looking at a folder, before adopting it. */
export interface AdoptProposal {
  rootDir: string
  name: string
  launch: Launch
  port: number | null
  /** What each guess was based on. */
  evidence: string[]
  warnings: string[]
}
export const AdoptRequest = z.object({
  name: ServerName,
  client: z.string().trim().max(60),
  rootDir: AbsPath,
  launch: Launch,
  port: Port.nullable()
})
export type AdoptRequest = z.infer<typeof AdoptRequest>

export const ServerPatch = z
  .object({ name: ServerName, client: z.string().trim().max(60), notes: z.string().max(4000), launch: Launch, port: Port.nullable() })
  .partial()
export type ServerPatch = z.infer<typeof ServerPatch>

export const TeardownOptions = z.object({
  deleteFiles: z.boolean(),
  dropDatabase: z.boolean(),
  backupDatabase: z.boolean()
})
export type TeardownOptions = z.infer<typeof TeardownOptions>
export interface TeardownPlan {
  id: string
  serverId: string
  options: TeardownOptions
  /** Ordered, human-readable, exactly what will happen. */
  actions: string[]
  warnings: string[]
  /** Non-empty means it cannot be executed. */
  blockers: string[]
  /** True when moving the folder would take work with it that is saved nowhere else, or that could not be checked. */
  losesWork: boolean
  /** True when the user must type the server name. */
  confirmByName: boolean
}

/** What agents may do through the MCP server: nothing, look, or also start and stop. */
export const AgentAccess = z.enum(['off', 'read', 'control'])
export type AgentAccess = z.infer<typeof AgentAccess>
/** One command that registers Motorpool's MCP server with an agent client. */
export interface AgentClient {
  name: string
  command: string
}

/** What "Open in editor" starts. A known editor is kept by id, because an update can move its program. */
export const EditorChoice = z.discriminatedUnion('type', [
  /** Any id, not a fixed list: one this version doesn't know must not make the whole settings file invalid. */
  z.object({ type: z.literal('known'), id: Id }),
  /** Only .exe: Windows runs .cmd and .bat through a shell, where a folder name could become a command. */
  z.object({ type: z.literal('custom'), exe: AbsPath.refine((path) => /\.exe$/i.test(path), 'Pick a program that ends in .exe') })
])
export type EditorChoice = z.infer<typeof EditorChoice>
/** A known editor that was found on this PC. */
export interface InstalledEditor {
  id: string
  name: string
}
export interface EditorList {
  /** The first one is used when none is chosen. */
  installed: InstalledEditor[]
  /** Name of the chosen editor when it isn't on this PC, or null. For a picked program, its file name. */
  missing: string | null
}

export const Settings = z.object({
  serversDir: AbsPath,
  artifactsDir: AbsPath,
  backupsDir: AbsPath,
  stopGraceSeconds: z.number().int().min(1).max(120),
  databaseHost: z.string().regex(/^(localhost|127\.0\.0\.1)$/),
  databasePort: Port,
  databaseBinDir: AbsPath.nullable(),
  agents: AgentAccess.default('off'),
  /** Null means the first known editor that is installed. */
  editor: EditorChoice.nullable().default(null)
})
export type Settings = z.infer<typeof Settings>
/** Without the defaults: they would reset `agents` and `editor` whenever another setting is saved. */
export const SettingsPatch = Settings.extend({ agents: AgentAccess, editor: EditorChoice.nullable() }).partial()

export interface LicenseKeyInfo {
  id: string
  label: string
  hint: string
}
export interface DatabaseStatus {
  configured: boolean
  reachable: boolean
  user: string | null
  version: string | null
  message: string | null
}

export type UpdateStatus =
  | { status: 'none' }
  | { status: 'available'; version: string }
  | { status: 'downloading'; version: string; percent: number }
  /** Downloaded, but the user chose to keep servers or jobs running. */
  | { status: 'ready'; version: string }
  | { status: 'installing'; version: string }
  | { status: 'failed'; version: string; message: string }
