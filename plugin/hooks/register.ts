import type { Register } from 'claude-code'

export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    $.ui.log(`tattler options: ${JSON.stringify(options)}`, { to: 'debug' })
    return next(e)
  })
}
