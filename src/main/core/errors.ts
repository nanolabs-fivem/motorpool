/** An error whose message is written for the user. Anything else is a bug and is reported as one. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'AppError'
  }
}
export const isErrno = (e: unknown, code: string): boolean => e instanceof Error && 'code' in e && e.code === code
export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))
