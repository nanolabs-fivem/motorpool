import { contract, type Input, type Method, type Output, type Reply } from '@shared/contract'
import { ZodError } from 'zod'
import { AppError } from '../core/errors'

export type Handlers = { [M in Method]: (input: Input<M>) => Promise<Output<M>> | Output<M> }

/** Validates, runs, and turns any failure into data. Unknown errors are logged, not shown raw. */
export async function dispatch(handlers: Handlers, method: unknown, input: unknown): Promise<Reply<unknown>> {
  try {
    if (typeof method !== 'string' || !Object.hasOwn(contract, method)) throw new AppError('bad-request', 'Unknown request.')
    const m = method as Method
    const handler = handlers[m] as (input: unknown) => unknown
    return { ok: true, value: await handler(contract[m].input.parse(input)) }
  } catch (e) {
    if (e instanceof AppError) return { ok: false, error: { code: e.code, message: e.message } }
    if (e instanceof ZodError) return { ok: false, error: { code: 'invalid', message: e.issues.map((i) => i.message).join('\n') } }
    console.error(method, e)
    return { ok: false, error: { code: 'internal', message: e instanceof Error ? e.message : 'Something went wrong.' } }
  }
}
