import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import type { AuthEnv } from './auth.ts';
import { notFound } from './problem.ts';

/**
 * The web UI's static side (spec §6-3, §11): the page at `/ui/`, its own modules from `web/` at
 * `/ui/assets/*`, and the libraries of spec §11 straight from `node_modules` at `/ui/vendor/*`. There is no
 * build step: the browser loads the libraries' ES modules through an import map.
 *
 * The page is locked down by a Content-Security-Policy: scripts only from this origin (plus the inline import
 * map, by hash), no plugins, no framing, no form posts. With the sanitized md preview this keeps stored
 * content from running script in the browser (spec §5).
 */

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const WEB_DIR = join(ROOT, 'web');
const NODE_MODULES = join(ROOT, 'node_modules');

/** The packages the page imports; their dependencies are added to the import map automatically. */
const ENTRY_PACKAGES = [
  'codemirror',
  '@codemirror/lang-markdown',
  '@codemirror/language',
  '@codemirror/state',
  '@codemirror/view',
  'markdown-it',
  'dompurify',
  'diff',
];

/**
 * Non-module files served from `node_modules`. diff2html's ES build is not loadable by a browser (extension-
 * less relative imports, a CommonJS dependency), so its self-contained browser bundle is used as a classic
 * script that defines `window.Diff2Html`.
 */
const VENDOR_FILES: Record<string, string> = {
  'diff2html/bundles/js/diff2html.min.js': 'diff2html/bundles/js/diff2html.min.js',
  'diff2html/bundles/css/diff2html.min.css': 'diff2html/bundles/css/diff2html.min.css',
};

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

type PackageJson = {
  exports?: unknown;
  module?: string;
  main?: string;
  type?: string;
  dependencies?: Record<string, string>;
};

const readPackage = (name: string): PackageJson =>
  JSON.parse(readFileSync(join(NODE_MODULES, name, 'package.json'), 'utf8')) as PackageJson;

/** The ES module entry of an `exports` value: the `import`, `module` or `default` condition, never `require`. */
function esmExport(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const conditions = value as Record<string, unknown>;
  if ('.' in conditions) return esmExport(conditions['.']);
  for (const key of ['import', 'module', 'default']) {
    if (key in conditions) {
      const found = esmExport(conditions[key]);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function esmEntry(pkg: PackageJson): string | undefined {
  const fromExports = pkg.exports === undefined ? undefined : esmExport(pkg.exports);
  if (fromExports !== undefined) return fromExports;
  if (pkg.module) return pkg.module;
  if (pkg.type === 'module' && pkg.main) return pkg.main;
  return undefined;
}

export interface Vendor {
  /** Bare specifier → URL of its ES module entry. */
  imports: Record<string, string>;
  /** Packages that may be served from `/ui/vendor/<package>/...`. */
  packages: Set<string>;
}

/**
 * Builds the import map from `ENTRY_PACKAGES` and their dependencies. Only packages with an ES module entry
 * are mapped (CommonJS-only helpers such as markdown-it's CLI dependency are never imported by the browser).
 * Packages must be hoisted to the top-level `node_modules`; a nested copy would need import-map scopes.
 */
export function buildVendor(): Vendor {
  const imports: Record<string, string> = {};
  const packages = new Set<string>();
  const queue = [...ENTRY_PACKAGES];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const name = queue.shift() as string;
    if (seen.has(name)) continue;
    seen.add(name);
    if (!existsSync(join(NODE_MODULES, name, 'package.json'))) {
      throw new Error(`web UI: package ${name} is not installed at the top level of node_modules`);
    }
    const pkg = readPackage(name);
    const entry = esmEntry(pkg);
    if (entry !== undefined) {
      imports[name] = `/ui/vendor/${name}/${entry.replace(/^\.\//, '')}`;
      packages.add(name);
    }
    queue.push(...Object.keys(pkg.dependencies ?? {}));
  }
  return { imports, packages };
}

/** The page: `web/index.html` with the import map inlined, and the CSP that allows exactly that script. */
export function buildPage(vendor: Vendor): { html: string; csp: string } {
  const importMap = JSON.stringify({ imports: vendor.imports }, null, 2);
  const template = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
  if (!template.includes('<!-- importmap -->')) throw new Error('web UI: index.html has no <!-- importmap --> marker');
  const html = template.replace('<!-- importmap -->', () => `<script type="importmap">${importMap}</script>`);
  const hash = createHash('sha256').update(importMap, 'utf8').digest('base64');
  const csp = [
    "default-src 'none'",
    `script-src 'self' 'sha256-${hash}'`,
    // CodeMirror injects its own style elements.
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
  return { html, csp };
}

/** `root/relative` if it stays inside `root` and is a file; otherwise undefined. */
function fileWithin(root: string, relative: string): string | undefined {
  if (relative === '' || relative.includes('\0') || relative.includes('\\')) return undefined;
  if (relative.split('/').some((segment) => segment === '..' || segment === '.' || segment === '')) return undefined;
  const path = resolve(root, relative);
  if (!path.startsWith(root + sep)) return undefined;
  try {
    if (!statSync(path).isFile()) return undefined;
    // Symlinks must not lead out either.
    return realpathSync(path).startsWith(realpathSync(root) + sep) ? path : undefined;
  } catch {
    return undefined;
  }
}

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function serveFile(path: string | undefined, cacheControl: string): Response {
  const type = path === undefined ? undefined : CONTENT_TYPES[extname(path)];
  if (path === undefined || type === undefined) return notFound();
  return new Response(readFileSync(path), {
    headers: { 'Content-Type': type, 'Cache-Control': cacheControl, ...SECURITY_HEADERS },
  });
}

/** Routes (mounted at the root) for `/ui/` (the page), `/ui/assets/*` and `/ui/vendor/*`. No authentication: nothing here is private. */
export function webRoutes(): Hono<AuthEnv> {
  const vendor = buildVendor();
  const page = buildPage(vendor);
  const web = new Hono<AuthEnv>();

  const sendPage = () =>
    new Response(page.html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': page.csp,
        'Cache-Control': 'no-cache',
        ...SECURITY_HEADERS,
      },
    });
  web.get('/ui/', sendPage);

  // The UI's own modules change with the server, so they are revalidated on every load.
  web.get('/ui/assets/:path{.+}', (c) => serveFile(fileWithin(WEB_DIR, c.req.param('path')), 'no-cache'));

  web.get('/ui/vendor/:path{.+}', (c) => {
    const path = c.req.param('path');
    const fixed = VENDOR_FILES[path];
    if (fixed !== undefined) return serveFile(join(NODE_MODULES, fixed), 'no-cache');
    const parts = path.split('/');
    const name = parts[0]?.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (name === undefined || !vendor.packages.has(name)) return notFound();
    const rest = path.slice(name.length + 1);
    if (!/\.m?js$/.test(rest)) return notFound();
    return serveFile(fileWithin(join(NODE_MODULES, name), rest), 'no-cache');
  });

  return web;
}
