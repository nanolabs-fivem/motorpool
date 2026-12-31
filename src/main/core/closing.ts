export interface Closing {
  purpose: 'quit' | 'update'
  /** Names of the servers that would be stopped. */
  running: string[]
  hasJobs: boolean
  hasUnsaved: boolean
}
export interface ClosingQuestion {
  /** The first one closes the app, the second one does not. */
  buttons: [string, string]
  message: string
  detail: string
}

/** What to ask before the app closes, or null when nothing would be lost. */
export function closingQuestion({ purpose, running, hasJobs, hasUnsaved }: Closing): ClosingQuestion | null {
  const isUpdate = purpose === 'update'
  const losesText = isUpdate && hasUnsaved
  if (!running.length && !hasJobs && !losesText) return null

  const details = [
    hasJobs && 'Unfinished jobs will be cancelled and cleaned up.',
    losesText && 'Unsaved changes will be lost.',
    isUpdate && 'Motorpool closes to install the update, then opens again.',
    isUpdate && running.length > 0 && 'The servers stay stopped until you start them.',
    !isUpdate && !hasJobs && 'Closing the window instead keeps servers running in the tray.'
  ]
  const detail = details.filter(Boolean).join(' ')
  if (running.length) return { buttons: [`Stop and ${purpose}`, 'Keep running'], message: `Stop ${running.join(', ')} and ${purpose}?`, detail }
  if (hasJobs) return { buttons: [`Cancel jobs and ${purpose}`, 'Keep running'], message: 'Something is still in progress', detail }
  return { buttons: ['Discard and update', 'Keep editing'], message: 'Discard unsaved changes and update?', detail }
}
