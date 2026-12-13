/**
 * Structured JSON logs, one object per line on stdout, which AgentCore Runtime ships to CloudWatch Logs.
 *
 * What may be logged is decided by the type of the fields: identifiers, counts, durations, names of tools and
 * models, stop reasons and error codes. Never a prompt, a model output, a tool payload, a token or a secret;
 * callers pass error codes and the `name` of an error, not its message, when the message could echo input.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const RANK: Readonly<Record<LogLevel, number>> = { debug: 10, info: 20, warn: 30, error: 40 };

/** A value a log line may carry. Objects are not allowed, so a payload cannot be passed by accident. */
export type LogValue = string | number | boolean | null | undefined | readonly string[];
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds these fields to every line: `runId`, `traceId`, `stepId`. */
  child(fields: LogFields): Logger;
}

export type LogSink = (line: string) => void;

export function createLogger(
  level: LogLevel,
  sink: LogSink = (line) => process.stdout.write(line),
  base: LogFields = {},
): Logger {
  const emit = (lineLevel: LogLevel, msg: string, fields: LogFields | undefined): void => {
    if (RANK[lineLevel] < RANK[level]) return;
    const record: Record<string, LogValue> = { time: new Date().toISOString(), level: lineLevel, msg };
    for (const [key, value] of Object.entries(base)) if (value !== undefined) record[key] = value;
    if (fields !== undefined) {
      for (const [key, value] of Object.entries(fields)) if (value !== undefined) record[key] = value;
    }
    sink(`${JSON.stringify(record)}\n`);
  };
  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (fields) => createLogger(level, sink, { ...base, ...fields }),
  };
}

/** The `name` of anything thrown, which is safe to log where the message may not be. */
export function errorName(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.name;
  return typeof thrown;
}
