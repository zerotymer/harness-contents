import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ClientIpResolver, normalizeIp } from './client-ip.ts';
import { formatAuthFailure, Logger } from './log.ts';
import { AUTH_FAILURE_RE } from './test-fixture.ts';

describe('authentication failure line (spec §8-1)', () => {
  const at = new Date('2026-11-24T07:30:00.123Z');

  test('matches the fixed format exactly', () => {
    assert.equal(
      formatAuthFailure(at, '203.0.113.5', 'admin_login', '/ui/api/admin/login'),
      '2026-11-24T07:30:00.123Z hcs auth_failed ip=203.0.113.5 kind=admin_login path=/ui/api/admin/login',
    );
    const line = formatAuthFailure(at, '2001:db8::1', 'bearer', '/v1/repos/x');
    assert.match(line, AUTH_FAILURE_RE);
    assert.equal(AUTH_FAILURE_RE.exec(line)?.[1], '2001:db8::1');
  });

  test('stays one line of \\S+ fields whatever the path or address', () => {
    for (const path of ['/v1/a b', '/v1/x\nhcs auth_failed ip=1.1.1.1', '/v1/한글', '', `/v1/${'a'.repeat(2000)}`]) {
      const line = formatAuthFailure(at, '198.51.100.7', 'bearer', path);
      assert.match(line, AUTH_FAILURE_RE, JSON.stringify(path));
      assert.ok(!line.includes('\n'));
      assert.ok(line.length < 600);
    }
    assert.equal(AUTH_FAILURE_RE.exec(formatAuthFailure(at, 'evil ip=1.2.3.4', 'bearer', '/'))?.[1], 'unknown');
  });

  test('the logger writes to standard output and to HCS_LOG_FILE', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'hcs-log-')), 'hcs.log');
    const lines: string[] = [];
    const logger = new Logger({ logFile: file, write: (line) => lines.push(line), now: () => at });
    logger.authFailure({ ip: '203.0.113.5', kind: 'bearer', path: '/mcp' });
    logger.warn('admin login is disabled');
    assert.equal(lines.length, 2);
    assert.match(lines[0] as string, AUTH_FAILURE_RE);
    assert.equal(readFileSync(file, 'utf8'), `${lines.join('\n')}\n`);
  });
});

describe('client IP (spec §8-1)', () => {
  test('normalizes mapped, bracketed and zoned addresses', () => {
    assert.equal(normalizeIp('::ffff:203.0.113.5'), '203.0.113.5');
    assert.equal(normalizeIp('[2001:DB8::1]'), '2001:db8::1');
    assert.equal(normalizeIp('fe80::1%eth0'), 'fe80::1');
  });

  test('X-Forwarded-For is ignored unless the peer is a trusted proxy', () => {
    const none = new ClientIpResolver([]);
    assert.equal(none.resolve('203.0.113.5', '1.2.3.4'), '203.0.113.5');
    const trusted = new ClientIpResolver(['10.0.0.1']);
    assert.equal(trusted.resolve('203.0.113.5', '1.2.3.4'), '203.0.113.5');
    assert.equal(trusted.resolve('::ffff:10.0.0.1', '198.51.100.7'), '198.51.100.7');
    assert.equal(trusted.resolve('10.0.0.1', undefined), '10.0.0.1');
    assert.equal(trusted.resolve(undefined, '1.2.3.4'), 'unknown');
  });

  test('walks X-Forwarded-For right to left past trusted proxies; a forged left part is ignored', () => {
    const resolver = new ClientIpResolver(['10.0.0.0/8', 'fd00::/8']);
    assert.equal(resolver.resolve('10.0.0.1', '6.6.6.6, 198.51.100.7, 10.1.2.3'), '198.51.100.7');
    assert.equal(resolver.resolve('fd00::1', '2001:db8::7'), '2001:db8::7');
    assert.equal(resolver.resolve('10.0.0.1', '10.0.0.9, 10.0.0.8'), '10.0.0.9');
    assert.equal(resolver.resolve('10.0.0.1', 'garbage'), 'unknown');
  });

  test('rejects malformed proxy entries', () => {
    for (const entry of ['example.com', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/1', '']) {
      assert.throws(() => new ClientIpResolver([entry]), /HCS_TRUSTED_PROXIES/);
    }
  });
});
