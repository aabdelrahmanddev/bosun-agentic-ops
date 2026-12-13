import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

/**
 * What the three operator scripts share and that has nothing to do with AWS: paths, child processes, command
 * line arguments, a confirmation prompt and a plain-text table.
 */

export const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url)).replace(/\/$/, '');
export const INFRA_DIR = `${REPO_ROOT}/infra`;

export interface RunOptions {
  readonly cwd?: string;
  /** Added to the environment of this process. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** True: the child writes straight to this terminal and nothing is captured. */
  readonly inherit?: boolean;
  /** Text written to the child's standard input. */
  readonly input?: string;
}

export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a program without a shell, so no argument is ever interpreted. Never rejects on a non-zero exit. */
export function run(command: string, args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: { ...process.env, ...options.env },
      stdio: options.inherit
        ? [options.input === undefined ? 'inherit' : 'pipe', 'inherit', 'inherit']
        : ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (child.stdin !== null) child.stdin.end(options.input ?? '');
  });
}

/** Like `run`, and a non-zero exit is an error that carries the end of what the program wrote. */
export async function runOrThrow(
  command: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<RunResult> {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    const detail = options.inherit ? '' : `: ${lastLines(result.stderr || result.stdout, 12)}`;
    throw new Error(`${command} ${args.slice(0, 3).join(' ')} exited with ${result.code}${detail}`);
  }
  return result;
}

export function lastLines(text: string, count: number): string {
  return text.trim().split('\n').slice(-count).join('\n');
}

/** True if the program can be started and exits with 0. A missing program is `false`, not an error. */
export async function programAnswers(
  command: string,
  args: readonly string[],
): Promise<RunResult | undefined> {
  try {
    const result = await run(command, args);
    return result.code === 0 ? result : undefined;
  } catch {
    return undefined;
  }
}

// --- Command line ---------------------------------------------------------------------------------------

export class Arguments {
  private readonly rest: string[];

  constructor(argv: readonly string[] = process.argv.slice(2)) {
    this.rest = [...argv];
  }

  /** `--name`. */
  flag(name: string): boolean {
    const index = this.rest.indexOf(`--${name}`);
    if (index === -1) return false;
    this.rest.splice(index, 1);
    return true;
  }

  /** `--name value` or `--name=value`. */
  option(name: string): string | undefined {
    const index = this.rest.findIndex((item) => item === `--${name}` || item.startsWith(`--${name}=`));
    if (index === -1) return undefined;
    const item = this.rest[index] ?? '';
    if (item.includes('=')) {
      this.rest.splice(index, 1);
      return item.slice(item.indexOf('=') + 1);
    }
    const value = this.rest[index + 1];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`--${name} needs a value.`);
    this.rest.splice(index, 2);
    return value;
  }

  /** Call last: anything that no flag or option consumed is a mistake, and a mistake stops the script. */
  done(): void {
    if (this.rest.length > 0) throw new UsageError(`Unknown argument: ${this.rest.join(' ')}`);
  }
}

/** A problem the operator can fix. Printed without a stack trace; the script exits with `exitCode`. */
export class UsageError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = exitCode;
  }
}

/** Asks the operator to type `expected`. False on anything else, and always false without a terminal. */
export async function confirmByTyping(question: string, expected: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await prompt.question(`${question}\nType "${expected}" to continue: `);
    return answer.trim() === expected;
  } finally {
    prompt.close();
  }
}

/** Runs a script's main function and turns what it throws into an exit code. */
export function main(body: () => Promise<number>): void {
  body().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof UsageError) {
        console.error(error.message);
        process.exitCode = error.exitCode;
        return;
      }
      console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
      process.exitCode = 1;
    },
  );
}

// --- Output ---------------------------------------------------------------------------------------------

/** A table in plain text, or in Markdown so that it can be pasted into `docs/ENVIRONMENT.md`. */
export function table(
  header: readonly string[],
  rows: readonly (readonly string[])[],
  markdown = false,
): string {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const line = (cells: readonly string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join(markdown ? ' | ' : '  ');
  const wrap = (text: string) => (markdown ? `| ${text} |` : text.trimEnd());
  const rule = widths.map((width) => '-'.repeat(width));
  return [header, rule, ...rows].map((cells) => wrap(line(cells))).join('\n');
}

export function step(title: string): void {
  console.log(`\n== ${title}`);
}

export function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The name and the first line of the message of whatever was thrown. Never the object itself. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.split('\n')[0] ?? '';
    return error.name === 'Error' ? message : `${error.name}: ${message}`;
  }
  return String(error);
}

export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : '';
}
