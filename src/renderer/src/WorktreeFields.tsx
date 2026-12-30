import { useEffect, useState } from 'react'
import type { ServerView, WorktreeOptions } from '@shared/domain'
import { call, textOf, type DraftSource } from './state'
import { Button, Check, Input, Message, Notice, Radio, Row, Select, Spinner } from './ui'
import { freeBranches, newBranch, sameWorktree, usableWorktrees, type Checkout } from './worktree'

export interface Repo {
  options: WorktreeOptions | null
  error: string | null
  retry: () => void
}

export function useWorktreeOptions(parentId: string | null): Repo {
  const [answer, setAnswer] = useState<{ parentId: string; options: WorktreeOptions | null; error: string | null } | null>(null)
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!parentId) return
    let current = true
    setAnswer(null)
    call('worktrees.options', { id: parentId }).then(
      (options) => current && setAnswer({ parentId, options, error: null }),
      (e) => current && setAnswer({ parentId, options: null, error: textOf(e) })
    )
    return () => { current = false }
  }, [parentId, attempt])
  const mine = answer?.parentId === parentId ? answer : null
  return { options: mine?.options ?? null, error: mine?.error ?? null, retry: () => setAttempt((n) => n + 1) }
}

type WorktreeSource = Extract<DraftSource, { type: 'worktree' }>
interface Props {
  source: WorktreeSource
  parents: ServerView[]
  repo: Repo
  checkout: Checkout | undefined
  problem: (field: string) => string | null
  onChange: (source: WorktreeSource) => void
}

export function WorktreeFields({ source, parents, repo, checkout, problem, onChange }: Props) {
  const parent = parents.find((s) => s.id === source.parentId)
  return (
    <>
      <Row label="Worktree of" error={problem('source.parentId')} hint={!parents.length && "Needs a server whose data folder Motorpool knows, and that isn't a worktree."}>
        {(id, by) => (
          <Select id={id} aria-describedby={by} value={parent?.id ?? ''} onChange={(e) => onChange({ type: 'worktree', parentId: e.target.value, carry: [] })}>
            {!parent && <option value="">{parents.length ? 'Pick a server' : 'No server to use'}</option>}
            {parents.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </Select>
        )}
      </Row>
      {parent && repo.error && (
        <div className="row-indent">
          <Notice tone="fault" title={`Couldn't read ${parent.name}'s repository`} action={<Button onClick={repo.retry}>Try again</Button>}>{repo.error}</Notice>
        </div>
      )}
      {parent && !repo.error && !repo.options && <p className="hint row-indent reading" role="status"><Spinner /> Reading {parent.name}'s repository</p>}
      {repo.options && checkout && <CheckoutFields options={repo.options} checkout={checkout} parentName={parent?.name ?? ''} problem={problem} onChange={(next) => onChange({ ...source, checkout: next, carry: sameWorktree(checkout, next) ? source.carry : [] })} />}
      {!!repo.options?.carry.length && (
        <div className="row" role="group" aria-label="Bring over">
          <span className="row-label">Bring over</span>
          <div className="row-body picks">
            {repo.options.carry.map(({ path, links }) => (
              <Check key={path} checked={source.carry.includes(path)} onChange={(on) => onChange({ ...source, checkout, carry: on ? [...source.carry, path] : source.carry.filter((p) => p !== path) })}>
                <span className="mono">{path}</span>
                {links && <span className="warn">Links to files outside the worktree</span>}
              </Check>
            ))}
            {problem('source.carry') ? <Message>{problem('source.carry')}</Message> : <p className="hint">Git ignores these folders, so a worktree doesn't get them by itself.</p>}
          </div>
        </div>
      )}
    </>
  )
}

function CheckoutFields({ options, checkout, parentName, problem, onChange }: { options: WorktreeOptions; checkout: Checkout; parentName: string; problem: Props['problem']; onChange: (c: Checkout) => void }) {
  const free = freeBranches(options)
  const existing = checkout.type === 'existing'
  const startsNew = checkout.type === 'new' && checkout.from !== null
  return (
    <>
      <div className="row" role="radiogroup" aria-label="Worktree">
        <span className="row-label">Worktree</span>
        <div className="row-body radios">
          <label className={`check ${options.worktrees.length ? '' : 'is-disabled'}`}>
            <input type="radio" name="checkout" disabled={!options.worktrees.length} checked={existing} onChange={() => onChange({ type: 'existing', path: usableWorktrees(options)[0]?.path ?? '' })} />
            <span>Use an existing worktree</span>
          </label>
          {!options.worktrees.length && <p className="hint">{parentName} has no worktrees yet.</p>}
          {checkout.type === 'existing' && (
            <>
              <div className="worktrees" role="radiogroup" aria-label="Existing worktrees">
                {options.worktrees.map((w) => (
                  <label key={w.path} className={w.problem ? 'is-disabled' : ''}>
                    <input type="radio" name="worktree" disabled={!!w.problem} checked={checkout.path === w.path} onChange={() => onChange({ type: 'existing', path: w.path })} />
                    <span>
                      <b title={w.branch ?? undefined}>{w.branch ?? 'detached'}</b>
                      <span className="mono">{w.path}</span>
                      {w.problem && <Message warn>{w.problem}</Message>}
                    </span>
                  </label>
                ))}
              </div>
              {problem('source.checkout.path') && <Message>{problem('source.checkout.path')}</Message>}
            </>
          )}
          <Radio name="checkout" checked={!existing} onPick={() => onChange(newBranch(options))}>Make a new one</Radio>
        </div>
      </div>
      {checkout.type === 'new' && (
        <>
          <div className="row" role="radiogroup" aria-label="Branch to use">
            <span />
            <div className="row-body inline-radios">
              <Radio name="branch-kind" checked={startsNew} onPick={() => onChange(newBranch(options))}>A new branch</Radio>
              <Radio name="branch-kind" blocked={!free.length && 'Every branch is checked out already.'} checked={!startsNew} onPick={() => onChange({ type: 'new', branch: free[0] ?? '', from: null })}>An existing branch</Radio>
            </div>
          </div>
          {checkout.from === null ? (
            <Row label="Branch" error={problem('source.checkout.branch')}>
              {(id, by) => (
                <Select id={id} aria-describedby={by} value={checkout.branch} onChange={(e) => onChange({ ...checkout, branch: e.target.value })}>
                  {free.map((b) => <option key={b} value={b}>{b}</option>)}
                </Select>
              )}
            </Row>
          ) : (
            <>
              <Row label="Branch name" error={problem('source.checkout.branch')}>
                {(id, by) => <Input id={id} aria-describedby={by} mono value={checkout.branch} placeholder="feat/my-feature" onChange={(e) => onChange({ ...checkout, branch: e.target.value.trim() })} />}
              </Row>
              <Row label="Starts at" error={problem('source.checkout.from')}>
                {(id, by) => (
                  <Select id={id} aria-describedby={by} value={checkout.from ?? ''} onChange={(e) => onChange({ ...checkout, from: e.target.value })}>
                    {options.branches.map((b) => <option key={b} value={b}>{b}</option>)}
                  </Select>
                )}
              </Row>
            </>
          )}
        </>
      )}
    </>
  )
}
