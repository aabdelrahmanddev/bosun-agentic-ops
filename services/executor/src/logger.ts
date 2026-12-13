/**
 * Structured JSON log lines on standard output, which Lambda sends to the function's log group.
 *
 * A line carries ids, codes and durations only. Tool arguments, results, tokens and header values never
 * reach a logger: the fields are typed so that a call site has to name what it writes, and `bindings` is
 * meant for ids (tenant, environment, run, step, trace).
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

export type LogValue = string | number | boolean | null | undefined | readonly string[];
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger whose lines all carry `fields` as well. */
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  readonly service: string;
  readonly bindings?: LogFields;
  /** Where lines go. Standard output in production; a list in tests. */
  readonly write?: (line: string) => void;
  readonly now?: () => Date;
}

export function createLogger(options: LoggerOptions): Logger {
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const threshold = ORDER[options.level];
  const bindings = options.bindings ?? {};

  const emit = (level: LogLevel, message: string, fields: LogFields | undefined): void => {
    if (ORDER[level] < threshold) return;
    const line: Record<string, LogValue> = {
      time: now().toISOString(),
      level,
      service: options.service,
      ...bindings,
      ...fields,
      message,
    };
    write(JSON.stringify(line));
  };

  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLogger({ ...options, bindings: { ...bindings, ...fields } }),
  };
}
