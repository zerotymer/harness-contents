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
