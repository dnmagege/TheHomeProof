const { spawn } = require('child_process');
const { setTimeout: delay } = require('timers/promises');
const path = require('path');

const root = path.resolve(__dirname, '..');
const port = process.env.SMOKE_PORT || '3002';
const baseUrl = `http://127.0.0.1:${port}`;

const fetchImpl = global.fetch || ((...args) => import('undici').then(({ fetch }) => fetch(...args)));

function launchDevServer() {
  console.log(`Starting dev server on ${baseUrl}...`);
  const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
  const dev = spawn(process.execPath, [nextBin, 'dev', '--hostname', '127.0.0.1', '--port', port], {
    cwd: root,
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  dev.stdout.on('data', (chunk) => {
    process.stdout.write(`[dev] ${chunk}`);
  });
  dev.stderr.on('data', (chunk) => {
    process.stderr.write(`[dev] ${chunk}`);
  });

  const cleanup = async () => {
    if (dev.exitCode === null && !dev.killed) {
      dev.kill('SIGTERM');
      await delay(500);
      if (dev.exitCode === null) dev.kill('SIGKILL');
    }
  };

  process.on('exit', cleanup);
  process.on('SIGINT', () => {
    cleanup().then(() => process.exit(1));
  });
  process.on('SIGTERM', () => {
    cleanup().then(() => process.exit(1));
  });

  return { dev, cleanup };
}

async function waitForServer(url, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetchImpl(url, { method: 'GET' });
      if (res.ok) return;
    } catch (e) {
      // ignore until ready
    }
    await delay(500);
  }
  throw new Error(`Server did not become ready within ${timeoutMs}ms`);
}

async function request({ method, path, body, expectedStatus }) {
  const url = `${baseUrl}${path}`;
  const opts = { method, headers: {} };
  if (body != null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, opts);
  const text = await res.text();
  const json = (() => {
    try { return JSON.parse(text); } catch { return null; }
  })();
  const expectedStatuses = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
  if (!expectedStatuses.includes(res.status)) {
    throw new Error(`Expected ${method} ${path} to return ${expectedStatuses.join(' or ')} but got ${res.status}. Response: ${text}`);
  }
  return { status: res.status, body: json || text };
}

async function runTests() {
  const tests = [
    { method: 'GET', path: '/api', expectedStatus: 200 },
    { method: 'OPTIONS', path: '/api/auth/recover', expectedStatus: 200 },
    { method: 'POST', path: '/api/auth/recover', body: {}, expectedStatus: 400 },
    { method: 'GET', path: '/api/cron/expire-room-assignments', expectedStatus: [401, 503] },
    { method: 'GET', path: '/api/cron/expire-room-assignments?dry_run=true', expectedStatus: [401, 503] },
    { method: 'GET', path: '/api/tenant/inventories', expectedStatus: 401 },
    { method: 'GET', path: '/api/documents', expectedStatus: 401 },
    { method: 'GET', path: '/api/inspections', expectedStatus: 401 },
    { method: 'GET', path: '/api/maintenance', expectedStatus: 401 },
    { method: 'GET', path: '/api/payments', expectedStatus: 401 },
    { method: 'GET', path: '/api/messages?tenancy_id=test-tenancy', expectedStatus: 401 },
    { method: 'GET', path: '/api/rent/ledger', expectedStatus: 401 },
    { method: 'POST', path: '/api/maintenance', body: {}, expectedStatus: 401 },
    { method: 'GET', path: '/api/application-requirements', expectedStatus: 401 },
    { method: 'GET', path: '/api/contracts', expectedStatus: 401 },
    { method: 'POST', path: '/api/contracts/generate', body: {}, expectedStatus: 401 },
    { method: 'GET', path: '/api/buildings', expectedStatus: 401 },
    { method: 'POST', path: '/api/buildings', body: {}, expectedStatus: 401 },
    { method: 'GET', path: '/api/buildings/test-building', expectedStatus: 401 },
    { method: 'PATCH', path: '/api/buildings/test-building', body: {}, expectedStatus: 401 },
    { method: 'DELETE', path: '/api/buildings/test-building', expectedStatus: 401 },
    { method: 'GET', path: '/api/properties', expectedStatus: 401 },
    { method: 'POST', path: '/api/properties', body: {}, expectedStatus: 401 },
    { method: 'PATCH', path: '/api/properties/test-property', body: {}, expectedStatus: 401 },
    { method: 'DELETE', path: '/api/properties/test-property', expectedStatus: 401 },
    { method: 'GET', path: '/api/rooms', expectedStatus: 401 },
    { method: 'POST', path: '/api/rooms', body: {}, expectedStatus: 401 },
    { method: 'PATCH', path: '/api/rooms/test-room', body: {}, expectedStatus: 401 },
    { method: 'DELETE', path: '/api/rooms/test-room', expectedStatus: 401 },
    { method: 'GET', path: '/api/communal-areas', expectedStatus: 401 },
    { method: 'POST', path: '/api/communal-areas', body: {}, expectedStatus: 401 },
    { method: 'GET', path: '/api/compliance', expectedStatus: 401 },
    { method: 'POST', path: '/api/inventory-shares/test-share/comments', body: {}, expectedStatus: 401 },
    { method: 'POST', path: '/api/inventory-shares/test-share/acknowledgement', body: {}, expectedStatus: 401 },
    { method: 'GET', path: '/reset-password', expectedStatus: 200 },
  ];

  for (const test of tests) {
    process.stdout.write(`Running smoke test: ${test.method} ${test.path} ... `);
    await request(test);
    console.log('OK');
  }
}

(async () => {
  const { dev, cleanup } = launchDevServer();
  try {
    await waitForServer(`${baseUrl}/api`);
    await runTests();
    console.log('Smoke tests passed.');
    await cleanup();
    process.exit(0);
  } catch (err) {
    console.error('Smoke tests failed:', err.message);
    await cleanup();
    process.exit(1);
  }
})();
