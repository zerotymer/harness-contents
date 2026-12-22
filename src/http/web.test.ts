import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ClientIpResolver } from '../auth/client-ip.ts';
import { Logger } from '../auth/log.ts';
import { authFixture } from '../auth/test-fixture.ts';
import { createApp } from './app.ts';
import { buildVendor, WEB_DIR } from './web.ts';

function setup() {
  const f = authFixture();
  return createApp({
    auth: { tokens: f.tokens, logger: new Logger({ write: () => {} }), ip: new ClientIpResolver([]) },
    adminLogin: f.adminLogin,
    content: f.guarded,
    maxRequestBytes: f.store.limits.maxRequestBytes,
  });
}

/** Bare specifiers of static `import … from 'x'` / `export … from 'x'` / `import 'x'` statements. */
function bareImports(source: string): string[] {
  const found = new Set<string>();
  const re = /^\s*(?:import|export)\s(?:[^'"`;]*?\sfrom\s*)?['"]([^'"\s]+)['"]\s*;?\s*$/gm;
  for (const match of source.matchAll(re)) {
    const spec = match[1] as string;
    if (!spec.startsWith('.') && !spec.startsWith('/')) found.add(spec);
  }
  return [...found];
}

describe('web UI page', () => {
  test('/ui/ serves the page with a CSP that allows only same-origin scripts and the import map', async () => {
    const app = setup();
    const res = await app.request('/ui/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    const csp = res.headers.get('content-security-policy') ?? '';
    const html = await res.text();
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(map, 'the page carries an import map');
    const hash = createHash('sha256').update(map, 'utf8').digest('base64');
    const scriptSrc = csp.split(';').find((d) => d.trim().startsWith('script-src')) ?? '';
    assert.equal(scriptSrc.trim(), `script-src 'self' 'sha256-${hash}'`);
    assert.doesNotMatch(csp, /unsafe-eval/);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /frame-ancestors 'none'/);
    // No other inline script.
    assert.equal(html.match(/<script(?![^>]*\bsrc=)(?![^>]*type="importmap")/g), null);
  });

  test('/ and /ui redirect to the page', async () => {
    const app = setup();
    for (const path of ['/', '/ui']) {
      const res = await app.request(path);
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/ui/');
    }
  });

  test('every import map entry is served as JavaScript, and every bare import is mapped', async () => {
    const app = setup();
    const vendor = buildVendor();
    for (const name of ['codemirror', '@codemirror/lang-markdown', 'markdown-it', 'dompurify', 'diff']) {
      assert.ok(vendor.imports[name], `${name} is in the import map`);
    }
    // Walk the module graph from the UI's own modules through the vendor modules, as a browser would.
    const pending = readdirSync(WEB_DIR)
      .filter((f) => f.endsWith('.js'))
      .map((f) => `/ui/assets/${f}`);
    const seen = new Set<string>();
    while (pending.length > 0) {
      const url = pending.pop() as string;
      if (seen.has(url)) continue;
      seen.add(url);
      const res = await app.request(url);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get('content-type') ?? '', /^text\/javascript/, url);
      const source = await res.text();
      for (const spec of bareImports(source)) {
        assert.ok(vendor.imports[spec], `${url} imports ${spec}, which the import map lacks`);
        pending.push(vendor.imports[spec] as string);
      }
      for (const match of source.matchAll(
        /^\s*(?:import|export)\s(?:[^'"`;]*?\sfrom\s*)?['"](\.{1,2}\/[^'"]+)['"]/gm,
      )) {
        pending.push(new URL(match[1] as string, `http://x${url}`).pathname);
      }
    }
    assert.ok(seen.size > 20, `walked ${seen.size} modules`);
  });

  test('the diff2html browser bundle and stylesheet are served', async () => {
    const app = setup();
    const js = await app.request('/ui/vendor/diff2html/bundles/js/diff2html.min.js');
    assert.equal(js.status, 200);
    const css = await app.request('/ui/vendor/diff2html/bundles/css/diff2html.min.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /^text\/css/);
  });

  test('nothing outside web/ and the mapped packages can be fetched', async () => {
    const app = setup();
    for (const path of [
      '/ui/assets/../package.json',
      '/ui/assets/%2e%2e/package.json',
      '/ui/assets/..%2fpackage.json',
      '/ui/assets/%2e%2e%2fsrc%2fmain.ts',
      '/ui/assets/',
      '/ui/assets/nope.js',
      '/ui/vendor/hono/dist/index.js', // a server-side package, not mapped
      '/ui/vendor/codemirror/package.json', // not a module
      '/ui/vendor/codemirror/../hono/dist/index.js',
      '/ui/vendor/codemirror/%2e%2e/hono/dist/index.js',
      '/ui/vendor/diff2html/lib/diff2html.js',
    ]) {
      const res = await app.request(path);
      assert.equal(res.status, 404, path);
    }
  });

  test('the page references only files that exist', async () => {
    const app = setup();
    const html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
    for (const match of html.matchAll(/(?:src|href)="(\/ui\/[^"]+)"/g)) {
      assert.equal((await app.request(match[1] as string)).status, 200, match[1]);
    }
  });
});
