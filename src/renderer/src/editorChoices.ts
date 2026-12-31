// What the "Open in editor uses" list on the Settings page offers and shows as selected.
import type { EditorChoice, EditorList } from '@shared/domain'

const PROGRAM = 'program'
const known = (id: string): string => `known:${id}`
const fileName = (path: string): string => path.slice(Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/')) + 1)

/** `program` is the last picked program, offered even while something else is chosen. */
export function editorChoices(choice: EditorChoice | null, { installed, missing }: EditorList, program: string | null) {
  const value = choice === null ? 'auto' : choice.type === 'known' ? known(choice.id) : PROGRAM
  const exe = choice?.type === 'custom' ? choice.exe : program
  const options = [
    { value: 'auto', label: `Automatic (${installed[0]?.name ?? 'none found'})` },
    ...installed.map((e) => ({ value: known(e.id), label: e.name })),
    ...(choice?.type === 'known' && !installed.some((e) => e.id === choice.id) ? [{ value, label: choice.id }] : []),
    ...(exe ? [{ value: PROGRAM, label: fileName(exe) }] : [])
  ]
  return { value, options: missing ? options.map((o) => (o.value === value ? { value, label: `${missing} (not found)` } : o)) : options }
}

export function choiceOf(value: string, program: string | null): EditorChoice | null {
  if (value === 'auto') return null
  return value === PROGRAM ? { type: 'custom', exe: program! } : { type: 'known', id: value.slice(known('').length) }
}
