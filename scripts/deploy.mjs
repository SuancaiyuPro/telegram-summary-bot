import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, unlinkSync } from 'node:fs';

const {
  WORKER_NAME, SUMMARY_D1_ID, SUMMARY_D1_NAME, PUBLIC_ORIGIN, BOT_USERNAME, DATA_KEY_VERSION,
  WORKERS_CI_BRANCH, POOL_MAX_MESSAGES_PER_HOUR, POOL_MAX_CHARS_PER_HOUR
} = process.env;

function fail(message) {
  console.error(message);
  process.exit(1);
}

const production = !WORKER_NAME || WORKER_NAME === 'telegram-summary-bot';

if (production && (WORKERS_CI_BRANCH !== 'main' || !existsSync('wrangler.toml'))) fail('Production deployment requires the main branch in Workers Builds.');
if (!production && (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(WORKER_NAME) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(SUMMARY_D1_ID ?? '') ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(SUMMARY_D1_NAME ?? '') ||
    !/^[a-zA-Z0-9_]{5,32}$/.test(BOT_USERNAME ?? '') ||
    !/^[a-zA-Z0-9_-]{1,20}$/.test(DATA_KEY_VERSION ?? ''))) fail('Missing or invalid deployment configuration. See README.');

const origin = URL.parse(PUBLIC_ORIGIN ?? '');
if (!production && (origin?.protocol !== 'https:' || origin.origin !== PUBLIC_ORIGIN)) fail('PUBLIC_ORIGIN must be an HTTPS origin.');

const vars = { PUBLIC_ORIGIN, BOT_USERNAME, DATA_KEY_VERSION };
for (const [name, value] of Object.entries({ POOL_MAX_MESSAGES_PER_HOUR, POOL_MAX_CHARS_PER_HOUR })) {
  if (value !== undefined && !/^[1-9]\d{0,6}$/.test(value)) fail(`Invalid ${name}.`);
  if (value !== undefined) vars[name] = value;
}

const config = production ? 'wrangler.toml' : 'wrangler.generated.json';
if (!production) writeFileSync(config, JSON.stringify({
  name: WORKER_NAME, main: 'src/worker.ts', compatibility_date: '2026-06-01',
  compatibility_flags: ['fetch_redirect_error', 'global_fetch_strictly_public'],
  keep_vars: true, observability: { enabled: false }, vars,
  triggers: { crons: ['* * * * *'] },
  durable_objects: { bindings: [{ name: 'SUMMARY_DISPATCH', class_name: 'SummaryDispatcher' }] },
  migrations: [{ tag: 'summary-dispatch-v1', new_sqlite_classes: ['SummaryDispatcher'] }],
  d1_databases: [{ binding: 'DB', database_name: SUMMARY_D1_NAME, database_id: SUMMARY_D1_ID, migrations_dir: 'migrations' }]
}, null, 2), { flag: 'wx' });

let success = true;
try {
  const cli = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  for (const args of [['d1', 'migrations', 'apply', 'DB', '--remote'], ['deploy']]) {
    const result = spawnSync(cli, ['exec', '--yes', '--package=wrangler@4', '--', 'wrangler', ...args, '--config', config], {
      cwd: process.cwd(), stdio: 'inherit', shell: process.platform === 'win32'
    });
    if (result.status !== 0) {
      success = false;
      break;
    }
  }
} finally {
  if (!production) unlinkSync(config);
}
if (!success) process.exitCode = 1;
