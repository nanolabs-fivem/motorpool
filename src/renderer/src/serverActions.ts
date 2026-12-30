import type { ServerView } from '@shared/domain'

/** Null when nothing should stop you pressing Start. */
export const startBlock = (s: ServerView): string | null =>
  s.run.status === 'unknown' ? 'It might already be running.' : (s.problems[0] ?? (s.portHeldBy ? `${s.portHeldBy.name} is using its port.` : null))
export const canStop = (s: ServerView): boolean => ['starting', 'running', 'external'].includes(s.run.status)
export const isDown = (s: ServerView): boolean => s.run.status === 'stopped' || s.run.status === 'crashed'
