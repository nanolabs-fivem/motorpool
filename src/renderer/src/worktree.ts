import type { Source, WorktreeOptions } from '@shared/domain'
import { fileName } from './format'

export type Checkout = Extract<Source, { type: 'worktree' }>['checkout']

export const usableWorktrees = (o: WorktreeOptions): WorktreeOptions['worktrees'] => o.worktrees.filter((w) => !w.problem)

/** Git checks a branch out in one place only, and the remote copy of a local branch would come out detached. */
export const freeBranches = (o: WorktreeOptions): string[] =>
  o.branches.filter((b) => b !== o.currentBranch && !o.worktrees.some((w) => w.branch === b) && !(b.startsWith('origin/') && o.branches.includes(b.slice('origin/'.length))))

export const newBranch = (o: WorktreeOptions, branch = ''): Checkout => ({ type: 'new', branch, from: o.currentBranch ?? o.branches[0] ?? '' })

/** What the form shows: the user's choice, or the default if they made none. A chosen worktree that can't be used any more leaves none selected. */
export function checkoutOf(o: WorktreeOptions, chosen: Checkout | undefined): Checkout {
  const usable = usableWorktrees(o)
  const gone = chosen?.type === 'existing' && chosen.path !== '' && !usable.some((w) => w.path === chosen.path)
  if (chosen) return gone ? { type: 'existing', path: '' } : chosen
  return usable[0] ? { type: 'existing', path: usable[0].path } : newBranch(o)
}

/** False once the checkout points somewhere else, so choices made for the old one no longer apply. */
export const sameWorktree = (a: Checkout, b: Checkout): boolean => a.type === b.type && (a.type !== 'existing' || (b.type === 'existing' && a.path === b.path))

/** Name suggested for a worktree server: the last part of its branch, or of its folder when detached. */
export function suggestedName(o: WorktreeOptions, checkout: Checkout): string {
  const branch = checkout.type === 'new' ? checkout.branch : (o.worktrees.find((w) => w.path === checkout.path)?.branch ?? fileName(checkout.path))
  return fileName(branch).slice(0, 60)
}
