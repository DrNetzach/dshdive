// Distribution entry. Cordis settings and environment variables cannot enable input.
import { setup } from './runtime.js'
export const name = 'dshdive'
export const inject = ['sessionProjections','commands','tools','agents']
export async function apply(ctx) {
  return setup(ctx)
}
