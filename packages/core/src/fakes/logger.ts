import type { ILogger } from '../util/logger'

export interface ILogLine {
  level: 'debug' | 'info' | 'warn' | 'error'
  message: string
  meta: unknown
}

export function createRecordingLogger(): { logger: ILogger; lines: ILogLine[] } {
  const lines: ILogLine[] = []
  const at =
    (level: ILogLine['level']) =>
    (message: string, meta?: unknown): void => {
      lines.push({ level, message, meta })
    }
  const logger: ILogger = {
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    child: () => logger,
  }

  return { logger, lines }
}
