import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from './config.ts';

test('defaults to loopback 127.0.0.1:7878', () => {
  const config = loadConfig({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 7878);
  assert.equal(config.dbPath, 'data/hcs.db');
});

test('parses HCS_BIND including IPv6', () => {
  assert.equal(loadConfig({ HCS_BIND: '0.0.0.0:8080' }).host, '0.0.0.0');
  assert.equal(loadConfig({ HCS_BIND: '0.0.0.0:8080' }).port, 8080);
  assert.equal(loadConfig({ HCS_BIND: '[::1]:9000' }).host, '::1');
  assert.equal(loadConfig({ HCS_DB_PATH: '/var/lib/hcs/hcs.db' }).dbPath, '/var/lib/hcs/hcs.db');
  assert.equal(loadConfig({ HCS_MAX_FILE_BYTES: '2048' }).limits.maxFileBytes, 2048);
});

test('rejects malformed HCS_BIND', () => {
  assert.throws(() => loadConfig({ HCS_BIND: 'localhost' }));
  assert.throws(() => loadConfig({ HCS_BIND: 'localhost:http' }));
  assert.throws(() => loadConfig({ HCS_BIND: 'localhost:70000' }));
});

test('reads the admin password verbatim, trusted proxies and the log file', () => {
  const config = loadConfig({
    HCS_ADMIN_PASSWORD: ' secret pass ',
    HCS_TRUSTED_PROXIES: ' 10.0.0.1, fd00::/8 ,',
    HCS_LOG_FILE: '/var/log/hcs/hcs.log',
  });
  assert.equal(config.adminPassword, ' secret pass ');
  assert.deepEqual(config.trustedProxies, ['10.0.0.1', 'fd00::/8']);
  assert.equal(config.logFile, '/var/log/hcs/hcs.log');
  const defaults = loadConfig({});
  assert.equal(defaults.adminPassword, null);
  assert.deepEqual(defaults.trustedProxies, []);
  assert.equal(defaults.logFile, null);
});

test('reads allowed MCP origins, normalized; an invalid entry stops startup', () => {
  const config = loadConfig({ HCS_ALLOWED_ORIGINS: ' https://UI.example.com/ , http://localhost:5173,' });
  assert.deepEqual(config.allowedOrigins, ['https://ui.example.com', 'http://localhost:5173']);
  assert.deepEqual(loadConfig({}).allowedOrigins, []);
  assert.throws(() => loadConfig({ HCS_ALLOWED_ORIGINS: 'not an origin' }));
  assert.throws(() => loadConfig({ HCS_ALLOWED_ORIGINS: 'file:///tmp/x' }));
});
