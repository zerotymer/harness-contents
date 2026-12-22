// The md preview must never run script (spec §5, instruction 0008): malicious md and frontmatter are rendered
// with the web UI's own renderer (web/markdown.js), put into a jsdom page that executes inline handlers, and
// every element is poked with the events that would fire them.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { JSDOM } from 'jsdom';

type Renderer = { render(text: string): string; sanitize(html: string): string };
type MarkdownModule = { createRenderer(win: unknown): Renderer; splitFrontmatter(text: string): unknown };

const MARKDOWN = new URL('../../web/markdown.js', import.meta.url).href;
const { createRenderer, splitFrontmatter } = (await import(MARKDOWN)) as MarkdownModule;

const PAYLOADS: Record<string, string> = {
  'script tag': '<script>pwned("script")</script>',
  'script in a block': '<div>\n<script>pwned("block")</script>\n</div>',
  'img onerror': '<img src="x" onerror="pwned(\'img\')">',
  'svg onload': '<svg onload="pwned(\'svg\')"><circle r="1"/></svg>',
  iframe: '<iframe srcdoc="<script>parent.pwned(1)</script>"></iframe>',
  'javascript link': '[click](javascript:pwned("link"))',
  'entity-obfuscated javascript link': '[click](&#106;avascript:pwned("ent"))',
  'javascript autolink': '<javascript:pwned("auto")>',
  'vbscript link': '[x](vbscript:msgbox(1))',
  'data html link': '[x](data:text/html;base64,PHNjcmlwdD5wd25lZCgxKTwvc2NyaXB0Pg==)',
  'image with injected attribute': '![x](x" onerror="pwned(\'imgattr\'))',
  'raw anchor with handler': '<a href="#" onclick="pwned(\'a\')" onmouseover="pwned(\'a2\')">x</a>',
  'style tag': '<style>body{background:url(javascript:pwned(1))}</style>',
  'form action': '<form action="javascript:pwned(1)"><button>go</button></form>',
  'object and embed': '<object data="javascript:pwned(1)"></object><embed src="javascript:pwned(1)">',
  'math/xlink': '<math><a xlink:href="javascript:pwned(1)">x</a></math>',
  'html in link text': '[<img src=x onerror=pwned("txt")>](https://example.com)',
  'html in code span stays text': '`<script>pwned("code")</script>`',
  'meta refresh': '<meta http-equiv="refresh" content="0;url=javascript:pwned(1)">',
  'frontmatter with script':
    '---\ntitle: "<script>pwned(\'fm\')</script>"\nname: <img src=x onerror=pwned("fm2")>\n---\n# Body\n',
  'frontmatter closing pre': '---\nx: </pre><img src=x onerror=pwned("pre")><pre>\n---\nbody\n',
  'frontmatter only': '---\nonload: pwned("only")\n---',
};

/** A page whose inline handlers and scripts run, with `pwned()` recording any call. */
function page() {
  const dom = new JSDOM('<!doctype html><body><div id="out"></div></body>', { runScripts: 'dangerously' });
  const calls: unknown[] = [];
  (dom.window as unknown as { pwned: (x: unknown) => void }).pwned = (x) => calls.push(x);
  return { dom, calls, out: dom.window.document.getElementById('out') as HTMLElement };
}

/** Fires every event an inline handler in a preview could hang on. */
function poke(dom: JSDOM, root: HTMLElement) {
  const events = ['load', 'error', 'click', 'mouseover', 'focus', 'submit', 'toggle', 'animationstart'];
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const type of events) el.dispatchEvent(new dom.window.Event(type, { bubbles: false }));
  }
}

const DANGEROUS_URL = /^\s*(javascript|vbscript|data):/i;

function assertInert(root: HTMLElement, label: string) {
  for (const el of root.querySelectorAll('*')) {
    assert.ok(
      !['SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'STYLE', 'FORM', 'META', 'BASE', 'LINK'].includes(el.tagName),
      `${label}: <${el.tagName.toLowerCase()}> survived`,
    );
    for (const attr of el.attributes) {
      assert.ok(!/^on/i.test(attr.name), `${label}: ${attr.name} survived on <${el.tagName.toLowerCase()}>`);
      if (['href', 'src', 'xlink:href', 'action', 'formaction', 'data', 'srcdoc'].includes(attr.name.toLowerCase())) {
        assert.ok(!DANGEROUS_URL.test(attr.value), `${label}: ${attr.name}="${attr.value}" survived`);
      }
    }
  }
}

describe('md preview sanitizing (XSS)', () => {
  test('the harness detects execution (control: unsanitized HTML does run)', () => {
    const { dom, calls, out } = page();
    out.innerHTML = '<img src="x" onerror="pwned(\'control\')">';
    poke(dom, out);
    assert.deepEqual(calls, ['control']);
  });

  for (const [label, payload] of Object.entries(PAYLOADS)) {
    test(`does not run: ${label}`, () => {
      const { dom, calls, out } = page();
      const renderer = createRenderer(dom.window);
      out.innerHTML = renderer.render(payload);
      poke(dom, out);
      for (const a of out.querySelectorAll('a')) a.click();
      assert.deepEqual(calls, [], `${label} executed`);
      assertInert(out, label);
    });
  }

  test('ordinary md still renders: headings, lists, code, safe links and images', () => {
    const { dom, out } = page();
    const renderer = createRenderer(dom.window);
    out.innerHTML = renderer.render(
      '---\nname: demo\ntags: [a]\n---\n# Title\n\n- one\n- two\n\n```js\nconst a = 1 < 2;\n```\n\n[docs](https://example.com/x) ![logo](/img.png)\n',
    );
    assert.equal(out.querySelector('h1')?.textContent, 'Title');
    assert.equal(out.querySelectorAll('li').length, 2);
    assert.equal(out.querySelector('pre code')?.textContent, 'const a = 1 < 2;\n');
    const link = out.querySelector('a') as HTMLAnchorElement;
    assert.equal(link.getAttribute('href'), 'https://example.com/x');
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer');
    assert.equal(link.getAttribute('target'), '_blank');
    assert.equal(out.querySelector('img')?.getAttribute('src'), '/img.png');
    // The frontmatter is shown as text, not parsed into markup.
    assert.equal(out.querySelector('pre.frontmatter')?.textContent, 'name: demo\ntags: [a]');
  });

  test('frontmatter text keeps markup characters as text', () => {
    const { dom, out } = page();
    const renderer = createRenderer(dom.window);
    out.innerHTML = renderer.render(PAYLOADS['frontmatter with script'] as string);
    assert.match(out.querySelector('pre.frontmatter')?.textContent ?? '', /<script>pwned\('fm'\)<\/script>/);
    assert.equal(out.querySelector('h1')?.textContent, 'Body');
  });

  test('the diff view sanitizer strips the same vectors', () => {
    const { dom, calls, out } = page();
    const renderer = createRenderer(dom.window);
    out.innerHTML = renderer.sanitize(
      '<div class="d2h-wrapper"><span onmouseover="pwned(1)">x</span><script>pwned(2)</script><a href="javascript:pwned(3)">y</a></div>',
    );
    poke(dom, out);
    assert.deepEqual(calls, []);
    assertInert(out, 'diff');
    assert.ok(out.querySelector('.d2h-wrapper'), 'classes survive');
  });

  test('splitFrontmatter', () => {
    assert.deepEqual(splitFrontmatter('---\na: 1\n---\nbody'), { frontmatter: 'a: 1', body: 'body' });
    assert.deepEqual(splitFrontmatter('no frontmatter'), { frontmatter: null, body: 'no frontmatter' });
  });
});
