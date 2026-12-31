import { z } from 'zod'
import * as D from './domain'

/**
 * The whole surface between UI and main process. Inputs are validated in main;
 * outputs are types only, because main is the trusted side.
 */
const call = <I extends z.ZodType, O>(input: I, _output?: O) => ({ input }) as { input: I; output: O }
const none = z.undefined()
const byId = z.object({ id: D.Id })
const out = <T>() => undefined as unknown as T

export const contract = {
  'servers.list': call(none, out<D.ServerView[]>()),
  'servers.inspect': call(z.object({ dir: D.AbsPath }), out<D.AdoptProposal[]>()),
  'servers.adopt': call(D.AdoptRequest, out<D.ServerView>()),
  'servers.update': call(z.object({ id: D.Id, patch: D.ServerPatch }), out<D.ServerView>()),
  'servers.setKey': call(z.object({ id: D.Id, keyId: D.Id }), out<D.ServerView>()),
  'servers.create': call(D.CreateRequest, out<{ jobId: string }>()),
  /** The id is the parent's. Reads only. */
  'worktrees.options': call(byId, out<D.WorktreeOptions>()),
  'servers.suggestPort': call(none, out<number>()),
  'servers.trust': call(byId, out<D.ServerView>()),
  'servers.start': call(byId, out<void>()),
  'servers.stop': call(byId, out<void>()),
  'servers.restart': call(byId, out<void>()),
  'servers.console': call(byId, out<D.ConsoleLine[]>()),
  'servers.command': call(z.object({ id: D.Id, text: z.string().min(1).max(2000).regex(/^[^\r\n]*$/) }), out<void>()),
  'servers.planTeardown': call(z.object({ id: D.Id, options: D.TeardownOptions }), out<D.TeardownPlan>()),
  'servers.teardown': call(z.object({ planId: D.Id, typedName: z.string().max(60).nullable() }), out<{ jobId: string }>()),
  'servers.open': call(z.object({ id: D.Id, target: z.enum(['folder', 'editor', 'game', 'panel']) }), out<void>()),

  'artifacts.catalog': call(z.object({ refresh: z.boolean() }), out<D.ArtifactCatalog>()),
  'artifacts.install': call(z.object({ build: D.Build }), out<{ jobId: string }>()),
  'artifacts.remove': call(z.object({ build: D.Build }), out<void>()),

  'jobs.list': call(none, out<D.Job[]>()),
  'jobs.cancel': call(byId, out<void>()),

  'settings.get': call(none, out<D.Settings>()),
  'settings.update': call(D.SettingsPatch, out<D.Settings>()),
  'agents.clients': call(none, out<D.AgentClient[]>()),
  /** Known editors on this PC, and whether the chosen one is gone. */
  'editors.list': call(none, out<D.EditorList>()),
  'keys.list': call(none, out<D.LicenseKeyInfo[]>()),
  'keys.add': call(z.object({ label: z.string().trim().min(1).max(60), key: z.string().trim().min(10).max(200).regex(/^[\w-]+$/) }), out<D.LicenseKeyInfo>()),
  'keys.remove': call(byId, out<void>()),
  'database.status': call(none, out<D.DatabaseStatus>()),
  'database.setLogin': call(z.object({ user: z.string().min(1).max(80), password: z.string().max(200) }), out<D.DatabaseStatus>()),
  'dialog.pickFolder': call(z.object({ title: z.string().max(100) }), out<string | null>()),
  /** Offers only .exe files. */
  'dialog.pickProgram': call(z.object({ title: z.string().max(100) }), out<string | null>()),
  'app.notices': call(none, out<string[]>()),
  'updates.get': call(none, out<{ current: string; update: D.UpdateStatus }>()),
  /** Fails with a reason to show, unlike the checks Motorpool makes by itself. */
  'updates.check': call(none, out<D.UpdateStatus>()),
  /** Downloads if needed, asks before stopping anything, then closes, installs and reopens. Progress arrives as events. */
  'updates.install': call(none, out<void>()),
  /** Whether something typed would be lost if the app closed now, so an update asks first. */
  'updates.setUnsaved': call(z.boolean(), out<void>())
} as const

export type Contract = typeof contract
export type Method = keyof Contract
export type Input<M extends Method> = z.infer<Contract[M]['input']>
export type Output<M extends Method> = Contract[M]['output']

export type AppEvent =
  | { type: 'servers.changed'; servers: D.ServerView[] }
  | { type: 'console'; id: string; lines: D.ConsoleLine[] }
  | { type: 'console.cleared'; id: string }
  | { type: 'artifacts.changed' }
  | { type: 'job'; job: D.Job }
  | { type: 'update'; update: D.UpdateStatus }

/** Errors cross IPC as data so messages survive intact. */
export type Reply<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } }

export interface MotorpoolApi {
  call<M extends Method>(method: M, ...args: Input<M> extends undefined ? [] : [Input<M>]): Promise<Output<M>>
  on(listener: (event: AppEvent) => void): () => void
}
