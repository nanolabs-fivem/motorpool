import { describe as group, expect, it, vi } from 'vitest'
import { SettingsPatch } from '@shared/domain'
import type { RunState, ServerView, WorktreeOptions } from '@shared/domain'
import { parseAnsi, plain } from '../src/renderer/src/ansi'
import { choiceOf, editorChoices } from '../src/renderer/src/editorChoices'
import { describe, describeUpdate, duration, slug, updatePrompt } from '../src/renderer/src/format'
import { reportUnsaved, useApp } from '../src/renderer/src/state'
import { checkoutOf, freeBranches, sameWorktree, suggestedName } from '../src/renderer/src/worktree'

group('ANSI', () => {
  it('applies the 256-colour codes FXServer uses and drops everything else', () => {
    const spans = parseAnsi('\u001b[38;5;83m[ resources] \u001b[0m\u001b[32mFound\u001b[2K 4\u001b[0m.\r')
    expect(spans.map((s) => s.text)).toEqual(['[ resources] ', 'Found', ' 4', '.'])
    expect(spans[1]!.color).toBe('var(--ansi-green)')
    expect(spans[3]!.color).toBeNull()
  })
  it('treats markup as text', () => expect(plain('<img src=x>\u001b]0;title\u0007ok')).toBe('<img src=x>ok'))
})
group('describe', () => {
  const view = (run: RunState, over: Partial<ServerView> = {}): ServerView => ({
    id: 'a', name: 'A', client: '', notes: '', rootDir: 'C:\\a', origin: 'created', port: 30120, database: null, trusted: true, createdAt: '', lastStartedAt: null, run, problems: [], portHeldBy: null, usesDatabase: null, keyEditable: false, worktree: null, branch: null,
    launch: { type: 'fxserver', build: '38435', dataDir: 'C:\\a', cfg: 'server.cfg', onesync: true, extraArgs: [] }, ...over
  })
  it('gives every state its own look and words', () => {
    const states: RunState[] = [{ status: 'stopped' }, { status: 'starting', since: 0, pid: 1 }, { status: 'running', since: 0, pid: 1, game: null }, { status: 'running', since: 0, pid: 1, game: false }, { status: 'stopping', since: 0, pid: 1 }, { status: 'external', pid: 1, since: 0, game: null }, { status: 'unknown', pids: [1] }, { status: 'crashed', at: 0, exitCode: 1, reason: null }]
    expect(new Set(states.map((s) => describe(view(s), 5000, 15).title)).size).toBe(states.length)
  })
  it('says which server holds the port and will be stopped', () => {
    const { notice, detail } = describe(view({ status: 'stopped' }, { portHeldBy: { id: 'd', name: 'Harbour' } }), 0, 0)
    expect(notice?.text).toBe("Can't start yet. Harbour is using its port, 30120. Harbour will be stopped if you go on.")
    expect(detail).toBe('Not run yet')
  })
  it('puts a problem before a port conflict', () => expect(describe(view({ status: 'stopped' }, { problems: ['No licence key.'], portHeldBy: { id: 'd', name: 'Harbour' } }), 0, 0).notice?.text).toBe("Can't start yet. No licence key."))
  it('raises a notice only when there is something to act on', () => {
    const notice = (run: RunState, now = 5000) => describe(view(run), now, 15).notice?.text
    expect(notice({ status: 'running', since: 0, pid: 1, game: true })).toBeUndefined()
    expect(notice({ status: 'starting', since: 0, pid: 1 })).toBeUndefined()
    expect(notice({ status: 'starting', since: 0, pid: 1 }, 61_000)).toBe('It is not answering yet. The console may say why.')
    expect(notice({ status: 'crashed', at: 0, exitCode: 1, reason: null })).toBe('It stopped without giving a reason. Exit code 1.')
  })
})
group('updates', () => {
  const version = '0.4.0'
  const states = {
    available: { status: 'available', version },
    downloading: { status: 'downloading', version, percent: 41.7 },
    ready: { status: 'ready', version },
    installing: { status: 'installing', version },
    failed: { status: 'failed', version, message: "Couldn't download it." }
  } as const
  it('words each state, with a button only when there is something to press', () => {
    expect(describeUpdate({ status: 'none' })).toBeNull()
    expect(Object.values(states).map((u) => [describeUpdate(u)!.text, describeUpdate(u)!.action])).toEqual([
      ['Motorpool 0.4.0 is available', 'Update'],
      ['Downloading 0.4.0', null],
      ['0.4.0 is ready to install', 'Install'],
      ['Installing 0.4.0. Motorpool will close and reopen by itself.', null],
      ["Couldn't download it.", 'Try again']
    ])
    expect(describeUpdate(states.downloading)!.percent).toBe(41)
  })
  it('hides a dismissed version, but never its download or install', () => {
    const shown = Object.values(states).filter((u) => updatePrompt(u, version)).map((u) => u.status)
    expect(shown).toEqual(['downloading', 'installing'])
    expect(updatePrompt(states.available, '0.3.9')).not.toBeNull()
  })
})
it('tells main about unsaved text only when the answer changes', () => {
  const sent = vi.fn(async () => undefined)
  vi.stubGlobal('window', { motorpool: { call: sent } })
  const draft = { source: { type: 'blank' as const }, client: '', port: '', touched: true }
  reportUnsaved('form', true)
  useApp.setState({ draft })
  useApp.setState({ draft: { ...draft, client: 'Acme' } })
  reportUnsaved('form', false)
  useApp.setState({ draft: null })
  expect(sent.mock.calls).toEqual([['updates.setUnsaved', true], ['updates.setUnsaved', false]])
  vi.unstubAllGlobals()
})
it('saving one setting leaves agent access and the editor alone', () => {
  expect(SettingsPatch.parse({ stopGraceSeconds: 20 })).toStrictEqual({ stopGraceSeconds: 20 })
  expect(SettingsPatch.parse({ agents: 'read' })).toStrictEqual({ agents: 'read' })
  expect(SettingsPatch.parse({ editor: null })).toStrictEqual({ editor: null })
})
group('editor choices', () => {
  const installed = [{ id: 'zed', name: 'Zed' }, { id: 'vscode', name: 'VS Code' }]
  const list = { installed, missing: null }
  const exe = 'C:\\np\\notepad++.exe'
  const labels = (...args: Parameters<typeof editorChoices>) => editorChoices(...args).options.map((o) => o.label)
  const selected = (...args: Parameters<typeof editorChoices>) => {
    const { options, value } = editorChoices(...args)
    return options.find((o) => o.value === value)?.label
  }
  it('names what automatic resolves to, and offers nothing that would open a dialog', () => {
    expect(labels(null, list, null)).toEqual(['Automatic (Zed)', 'Zed', 'VS Code'])
    expect(labels(null, { installed: [], missing: null }, null)).toEqual(['Automatic (none found)'])
  })
  it('keeps a picked program as an option after another editor is chosen', () => {
    expect(selected({ type: 'custom', exe }, list, null)).toBe('notepad++.exe')
    const moved = editorChoices({ type: 'known', id: 'zed' }, list, exe)
    expect(moved.options.at(-1)).toEqual({ value: 'program', label: 'notepad++.exe' })
    expect(choiceOf('program', exe)).toEqual({ type: 'custom', exe })
  })
  it('marks a saved choice that is gone, by name', () => {
    expect(selected({ type: 'known', id: 'cursor' }, { installed, missing: 'Cursor' }, null)).toBe('Cursor (not found)')
    expect(selected({ type: 'custom', exe }, { installed, missing: 'notepad++.exe' }, null)).toBe('notepad++.exe (not found)')
  })
  it('turns a selected value back into a choice', () => {
    expect(choiceOf(editorChoices({ type: 'known', id: 'vscode' }, list, null).value, null)).toEqual({ type: 'known', id: 'vscode' })
    expect(choiceOf('auto', exe)).toBeNull()
  })
})
it('formats', () => {
  expect([duration(4200), duration(38 * 60e3), duration(134 * 60e3)]).toEqual(['4 s', '38 m', '2 h 14 m'])
  expect(slug("  Zoë's Boat Dealership! ")).toBe('zoe-s-boat-dealership')
})
group('worktree choices', () => {
  const options: WorktreeOptions = {
    repoDir: 'C:\\harbour', currentBranch: 'main', branches: ['main', 'feat/ferry', 'feat/boats'], carry: [],
    worktrees: [{ path: 'C:\\wt\\old', branch: 'feat/old', problem: 'Already in Motorpool.' }, { path: 'C:\\wt\\ferry', branch: 'feat/ferry', problem: null }]
  }
  const none: WorktreeOptions = { ...options, worktrees: [] }
  it('uses the first usable worktree, else starts a new branch from the current one', () => {
    expect(checkoutOf(options, undefined)).toEqual({ type: 'existing', path: 'C:\\wt\\ferry' })
    expect(checkoutOf(none, undefined)).toEqual({ type: 'new', branch: '', from: 'main' })
  })
  it('selects nothing, rather than another, when a chosen worktree can no longer be used', () => {
    expect(checkoutOf(options, { type: 'existing', path: 'C:\\wt\\old' })).toEqual({ type: 'existing', path: '' })
    expect(checkoutOf(none, { type: 'existing', path: 'C:\\wt\\ferry' })).toEqual({ type: 'existing', path: '' })
  })
  it('treats another worktree as a change, but not another branch name for a new one', () => {
    expect(sameWorktree({ type: 'existing', path: 'C:\\a' }, { type: 'existing', path: 'C:\\b' })).toBe(false)
    expect(sameWorktree({ type: 'existing', path: 'C:\\a' }, { type: 'new', branch: 'x', from: 'main' })).toBe(false)
    expect(sameWorktree({ type: 'new', branch: 'x', from: 'main' }, { type: 'new', branch: 'xy', from: 'main' })).toBe(true)
  })
  it('offers only branches that are not checked out', () => expect(freeBranches({ ...options, branches: [...options.branches, 'origin/main', 'origin/feat/remote-only'] })).toEqual(['feat/boats', 'origin/feat/remote-only']))
  it('names the server after the last part of the branch, or of the folder when detached', () => {
    expect(suggestedName(none, { type: 'new', branch: 'feat/ferry', from: 'main' })).toBe('ferry')
    expect(suggestedName({ ...none, worktrees: [{ path: 'C:\\wt\\spike', branch: null, problem: null }] }, { type: 'existing', path: 'C:\\wt\\spike' })).toBe('spike')
  })
})
