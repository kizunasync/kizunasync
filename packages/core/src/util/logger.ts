// MARK: - Logger

export type TLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent'

export interface ILogger {
  debug(message: string, meta?: unknown): void
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void

  /** A namespaced child, e.g. `log.child('attachments')` → `kizunasync:attachments`. */
  child(namespace: string): ILogger
}

export interface ILoggerOptions {
  /** Minimum level emitted. Default 'silent'. 'silent' disables logging. */
  level?: TLogLevel

  /**
   * Bring your own sink. When set, the built-in loggers are bypassed and every
   * Kizuna log is forwarded to this logger verbatim.
   */
  logger?: ILogger
}

const noop = (): void => undefined

/** Drops everything: the default sink, and the result of level 'silent'. */
export const noopLogger: ILogger = {
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  child: () => noopLogger,
}

export function createLogger(options: ILoggerOptions = {}): ILogger {
  return options.logger ?? createConsoleLogger(options.level)
}

// MARK: - Console backend

const LEVEL_RANK: Record<Exclude<TLogLevel, 'silent'>, number> = { debug: 0, info: 1, warn: 2, error: 3 }

export function createConsoleLogger(level: TLogLevel = 'silent', namespaces: string[] = ['kizunasync']): ILogger {
  if (level === 'silent') {
    return noopLogger
  }
  const threshold = LEVEL_RANK[level]
  const tag = `[${namespaces.join(':')}]`
  const at =
    (rank: number, sink: (...args: unknown[]) => void) =>
    (message: string, meta?: unknown): void => {
      if (rank < threshold) {
        return
      }
      if (meta === undefined) {
        sink(tag, message)
      } else {
        sink(tag, message, meta)
      }
    }
  return {
    debug: at(LEVEL_RANK.debug, console.debug ?? console.log),
    info: at(LEVEL_RANK.info, console.info ?? console.log),
    warn: at(LEVEL_RANK.warn, console.warn),
    error: at(LEVEL_RANK.error, console.error),
    child: (namespace) => createConsoleLogger(level, [...namespaces, namespace]),
  }
}
