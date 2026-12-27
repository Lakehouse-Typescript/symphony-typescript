import { SymphonyError } from './core.js'

export { SymphonyError } from './core.js'

/** Match SymphonyError and optionally narrow its category. */
export function isSymphonyError<Code extends SymphonyError['category']>(
  error: unknown,
  category: Code,
  ...others: Code[]
): error is SymphonyError & { readonly category: Code }
export function isSymphonyError(
  error: unknown,
  ...categories: SymphonyError['category'][]
): error is SymphonyError
export function isSymphonyError(
  error: unknown,
  ...categories: SymphonyError['category'][]
): error is SymphonyError {
  return error instanceof SymphonyError && (categories.length === 0 || categories.includes(error.category))
}
