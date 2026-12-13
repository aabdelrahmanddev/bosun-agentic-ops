export type LogValue = string | number | boolean | null | undefined;
export type LogFields = Readonly<Record<string, LogValue>>;

export interface Logger {
  info(message: string, fields: LogFields): void;
  error(message: string, fields: LogFields): void;
}

export type LineWriter = (line: string) => void;

const stdout: LineWriter = (line) => {
  process.stdout.write(`${line}\n`);
};

/**
 * Structured JSON, one object per line. The field type admits scalars only, so a request or response body
 * cannot be passed in by accident: this service handles a customer's bookings and must not copy them to logs.
 */
export function createLogger(write: LineWriter = stdout, now: () => Date = () => new Date()): Logger {
  const emit = (level: 'info' | 'error', message: string, fields: LogFields): void => {
    write(JSON.stringify({ level, time: now().toISOString(), service: 'sandbox-tms', message, ...fields }));
  };
  return {
    info: (message, fields) => emit('info', message, fields),
    error: (message, fields) => emit('error', message, fields),
  };
}
