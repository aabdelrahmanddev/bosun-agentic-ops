#!/usr/bin/env node
/**
 * One-command local demo. Everything runs on this machine; after the first `npm install` (and, for --aws, the
 * one-time moto install) no network access is needed.
 *
 *   npm run demo            offline: embedded PostgreSQL (PGlite), local encrypted secret store, local files
 *   npm run demo:aws        same app, but Secrets Manager and S3 calls go to a local AWS emulator (moto server)
 *
 * Options: --port 8080 · --no-build (skip the web build) · --verbose (API request logs)
 * Every start is a fresh, seeded state (in-memory database), so each rehearsal and recording starts identical.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const aws = args.includes('--aws');
const verbose = args.includes('--verbose');
const port = Number(args[args.indexOf('--port') + 1] || 8080) || 8080;
const awsPort = Number(process.env.LOCAL_AWS_PORT ?? 4566);
const endpoint = `http://127.0.0.1:${awsPort}`;
const venv = path.join(root, '.local-aws', 'venv');
const bin = (name) => path.join(venv, process.platform === 'win32' ? 'Scripts' : 'bin', name);
const children = [];

const log = (m) => console.log(`\x1b[36m[demo]\x1b[0m ${m}`);
const fail = (m) => {
  console.error(`\x1b[31m[demo]\x1b[0m ${m}`);
  cleanup(1);
};
function cleanup(code = 0) {
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  process.exit(code);
}
process.on('SIGINT', () => cleanup(0));
process.on('SIGTERM', () => cleanup(0));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function up(url, tries = 120) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}
function run(cmd, cmdArgs, env = {}) {
  const r = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) fail(`${cmd} ${cmdArgs.join(' ')} failed`);
}

const awsEnv = {
  AWS_ENDPOINT_URL: endpoint,
  AWS_REGION: 'eu-central-1',
  AWS_ACCESS_KEY_ID: 'test', // emulator placeholder, not a credential
  AWS_SECRET_ACCESS_KEY: 'test',
  SECRETS_BACKEND: 'aws',
  SECRETS_PREFIX: 'agentic-platform',
  S3_BUCKET: 'agentic-platform-local',
  S3_FORCE_PATH_STYLE: 'true',
};

async function main() {
  if (await up(`http://127.0.0.1:${port}/healthz`, 1)) fail(`port ${port} is already in use (an earlier demo still running?)`);

  if (!args.includes('--no-build')) {
    log('building the web app');
    run('npm', ['run', 'build', '-w', '@platform/web', '--silent']);
  }

  if (aws) {
    const running = await up(`${endpoint}/moto-api/`, 1);
    if (running) {
      log(`moto already running on ${endpoint}: resetting its state`);
      await fetch(`${endpoint}/moto-api/reset`, { method: 'POST' });
    } else {
      if (!existsSync(bin('moto_server'))) {
        log('first run: installing moto server into .local-aws/venv (needs internet once)');
        run('python3', ['-m', 'venv', venv]);
        run(bin('pip'), ['install', '-q', 'moto[server,s3,secretsmanager]==5.2.7']);
      }
      log(`starting moto (local AWS emulator) on ${endpoint}`);
      const moto = spawn(bin('moto_server'), ['-H', '127.0.0.1', '-p', String(awsPort)], { cwd: root, stdio: 'ignore' });
      children.push(moto);
      moto.on('exit', (c) => c !== null && c !== 0 && fail(`moto exited with ${c}`));
      if (!(await up(`${endpoint}/moto-api/`))) fail('moto did not start');
    }
    run('npx', ['tsx', 'packages/api/src/cli/local-aws.ts', 'init'], awsEnv);
  }

  log('starting API + worker (ROLE=all), fresh seeded database');
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    ROLE: 'all',
    AUTH_MODE: 'dev',
    MODEL_PROVIDER: 'demo',
    SEED_DEMO: 'true',
    PORT: String(port),
    WORKER_POLL_MS: '300',
    LOG_LEVEL: verbose ? 'info' : 'warn',
    ...(aws ? awsEnv : { LOCAL_STORAGE_DIR: path.join(root, '.data', 'demo-objects') }),
  };
  const api = spawn('npx', ['tsx', 'packages/api/src/main.ts'], { cwd: root, stdio: 'inherit', env });
  children.push(api);
  api.on('exit', (c) => cleanup(c ?? 0));
  if (!(await up(`http://127.0.0.1:${port}/healthz`))) fail('API did not become healthy');

  const lines = [
    '',
    `  Demo ready:  http://localhost:${port}`,
    '',
    `  Mode:        ${aws ? 'local AWS emulation (moto)' : 'fully offline'}`,
    '  Database:    PostgreSQL semantics via embedded PGlite (RLS on), fresh and seeded on every start',
    `  Secrets:     ${aws ? `AWS Secrets Manager API → moto at ${endpoint}` : 'local AES-256-GCM store (per-tenant keys) in the database'}`,
    `  Objects:     ${aws ? `Amazon S3 API → moto at ${endpoint}, bucket agentic-platform-local` : '.data/demo-objects on disk'}`,
    '  Models:      deterministic demo model (same answers every take); Bedrock needs MODEL_PROVIDER=bedrock + internet',
    '  Connectors:  sandboxed TMS / CRM / helpdesk / billing / e-mail / Slack inside the API',
    '',
    aws ? '  See what landed in "AWS":  npm run demo:aws:inspect' : '  Same app on a local AWS emulator:  npm run demo:aws',
    '  Stop: Ctrl+C',
    '',
  ];
  console.log(lines.join('\n'));
}

main().catch((e) => fail(e?.stack ?? String(e)));
