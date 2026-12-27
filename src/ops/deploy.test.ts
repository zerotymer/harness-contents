// The example deployment files (deploy/) stay in step with the code and the spec.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, test } from 'node:test';
import { parse } from 'yaml';
import { formatAuthFailure } from '../auth/log.ts';
import { loadConfig } from '../config.ts';

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

/** fail2ban's `failregex` as a JavaScript RegExp: `<HOST>` becomes a capture of an IPv4/IPv6 address. */
function failregex(): RegExp {
  const line = /^failregex\s*=\s*(.+)$/m.exec(read('deploy/fail2ban/filter.d/hcs.conf'))?.[1];
  assert.ok(line, 'the filter has a failregex');
  return new RegExp(line.trim().replace('<HOST>', '(?<host>[0-9A-Fa-f:.]+)'));
}

describe('deployment examples', () => {
  test('the fail2ban filter matches every authentication failure line and captures the client IP', () => {
    const re = failregex();
    const at = new Date('2026-11-24T07:30:00.123Z');
    for (const [ip, kind, path] of [
      ['203.0.113.5', 'admin_login', '/ui/api/admin/login'],
      ['2001:db8::1', 'bearer', '/v1/repos/x/items/y'],
      ['198.51.100.7', 'bearer', '/mcp'],
      ['192.0.2.9', 'bearer', '/v1/a b/한글\tpath'],
    ] as const) {
      const line = formatAuthFailure(at, ip, kind, path);
      assert.equal(re.exec(line)?.groups?.host, ip, line);
    }
    // The spec's own example line.
    assert.equal(
      re.exec('2026-11-24T07:30:00.123Z hcs auth_failed ip=203.0.113.5 kind=admin_login path=/ui/api/admin/login')
        ?.groups?.host,
      '203.0.113.5',
    );
  });

  test('the fail2ban filter ignores every other log line', () => {
    const re = failregex();
    for (const line of [
      '2026-11-24T07:30:00.123Z hcs info 0.1.0 listening on 127.0.0.1:7878 (db: data/hcs.db)',
      '2026-11-24T07:30:00.123Z hcs warn HCS_ADMIN_PASSWORD is not set; admin login is disabled',
      '2026-11-24T07:30:00.123Z hcs info config bind=127.0.0.1:7878 db=x log_file=- admin_password=set',
      formatAuthFailure(new Date(), 'not-an-ip', 'bearer', '/v1'),
    ]) {
      assert.equal(re.exec(line)?.groups?.host, undefined, line);
    }
  });

  test('the filter and jail are the spec §8-1 example', () => {
    const spec = read('references/SPEC.md');
    for (const line of read('deploy/fail2ban/filter.d/hcs.conf').split('\n')) {
      if (/^(failregex|datepattern)/.test(line)) assert.ok(spec.includes(line), `spec has: ${line}`);
    }
    for (const line of read('deploy/fail2ban/jail.d/hcs.conf').split('\n')) {
      if (/^(filter|logpath|maxretry|findtime|bantime)\s/.test(line)) {
        assert.ok(spec.includes(line), `spec has: ${line}`);
      }
    }
  });

  test('the Compose file publishes on loopback only and overrides hcs.env with the paths it mounts', () => {
    const compose = parse(read('deploy/docker/compose.yaml'));
    const hcs = compose.services.hcs;
    const config = loadConfig(hcs.environment);
    for (const port of hcs.ports) assert.match(port, /^127\.0\.0\.1:.+:\d+$/);
    assert.ok(hcs.ports[0].endsWith(`:${config.port}`));
    // Requests from a proxy on the host arrive from the gateway of the fixed network.
    assert.deepEqual(config.trustedProxies, [compose.networks.default.ipam.config[0].gateway]);
    const targets = hcs.volumes.map((v: { target: string }) => v.target);
    assert.deepEqual(targets, ['/var/lib/hcs', '/var/log/hcs', '/var/backups/hcs']);
    assert.equal(dirname(config.dbPath), targets[0]);
    assert.equal(dirname(config.logFile ?? ''), targets[1]);
    // The same files as the systemd setup, so the fail2ban and logrotate examples apply unchanged.
    assert.ok(read('deploy/hcs.env.example').includes(`HCS_DB_PATH=${config.dbPath}`));
    assert.ok(read('deploy/hcs.env.example').includes(`HCS_LOG_FILE=${config.logFile}`));
  });

  test('the image has the settings the Compose file relies on, and no secrets', () => {
    const dockerfile = read('Dockerfile');
    const env = Object.fromEntries([...dockerfile.matchAll(/(HCS_[A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    assert.deepEqual(Object.keys(env).sort(), ['HCS_BIND', 'HCS_DB_PATH']);
    const { port } = loadConfig(env);
    assert.ok(dockerfile.includes(`EXPOSE ${port}`));
    assert.ok(dockerfile.includes(`http://127.0.0.1:${port}/health`));
    assert.match(dockerfile, /^USER node$/m);
    // CI tests on the Node major version the image ships.
    const ci = parse(read('.github/workflows/ci.yml'));
    const setup = ci.jobs.check.steps.find((s: { uses?: string }) => s.uses?.startsWith('actions/setup-node@'));
    assert.equal(/^FROM node:(\d+)/m.exec(dockerfile)?.[1], String(setup.with['node-version']));
    // An allow-list: new files stay out of the image unless named here.
    const ignore = read('.dockerignore')
      .split('\n')
      .filter((l) => l && !l.startsWith('#'));
    assert.equal(ignore[0], '*');
    assert.deepEqual(
      ignore.filter((l) => l.startsWith('!')),
      ['!package.json', '!package-lock.json', '!src', '!web'],
    );
  });

  test('the example environment file loads, and the logrotate/jail log path is HCS_LOG_FILE', () => {
    const env: Record<string, string> = {};
    for (const line of read('deploy/hcs.env.example').split('\n')) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match) env[match[1] as string] = match[2] as string;
    }
    const config = loadConfig(env);
    assert.equal(config.host, '127.0.0.1');
    assert.equal(config.dbPath, '/var/lib/hcs/hcs.db');
    assert.ok((config.adminPassword ?? '').length >= 8);
    assert.deepEqual(config.trustedProxies, ['127.0.0.1', '::1']);
    assert.ok(read('deploy/fail2ban/jail.d/hcs.conf').includes(`logpath  = ${config.logFile}`));
    assert.ok(read('deploy/logrotate').startsWith(`# /etc/logrotate.d/hcs`));
    assert.ok(read('deploy/logrotate').includes(`${config.logFile} {`));
    // The commented-out limits are the defaults.
    const commented: Record<string, string> = {};
    for (const match of read('deploy/hcs.env.example').matchAll(/^#(HCS_(?:MAX|WARN)_[A-Z_]+)=(\d+)$/gm)) {
      commented[match[1] as string] = match[2] as string;
    }
    assert.deepEqual(loadConfig(commented).limits, loadConfig({}).limits);
  });

  test('the proxies allow request bodies above the service limit, so hcs answers 413 itself', () => {
    const limit = loadConfig({}).limits.maxRequestBytes;
    const nginx = /client_max_body_size (\d+)m;/.exec(read('deploy/nginx.conf'))?.[1];
    const caddy = /max_size (\d+)MB/.exec(read('deploy/Caddyfile'))?.[1];
    assert.ok(Number(nginx) * 1024 * 1024 > limit);
    assert.ok(Number(caddy) * 1000 * 1000 > limit);
  });
});
