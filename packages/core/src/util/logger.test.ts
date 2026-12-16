import { describe, expect, spyOn, test } from 'bun:test'
import { createConsoleLogger, createLogger, noopLogger } from './logger'

describe('createLogger', () => {
  test('uses a silent sink by default and honors an injected sink verbatim', () => {
    const logger = createConsoleLogger('error')

    expect(createLogger()).toBe(noopLogger)
    expect(createLogger({ level: 'silent' }).child('sync')).toBe(noopLogger)
    expect(createLogger({ level: 'silent', logger })).toBe(logger)
  })

  test('each client keeps its own threshold, including namespaced children', () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => undefined)
    const info = spyOn(console, 'info').mockImplementation(() => undefined)

    try {
      const first = createLogger({ level: 'warn' })
      const second = createLogger({ level: 'error' })
      const context = { attempts: 2 }

      first.info('hidden')
      first.child('sync').child('pull').warn('retrying', context)
      second.child('sync').warn('hidden')
      first.warn('offline')

      expect(info).not.toHaveBeenCalled()
      expect(warn.mock.calls).toEqual([
        ['[kizunasync:sync:pull]', 'retrying', context],
        ['[kizunasync]', 'offline'],
      ])
      expect(warn.mock.calls[0]?.[2]).toBe(context)
    } finally {
      warn.mockRestore()
      info.mockRestore()
    }
  })
})
