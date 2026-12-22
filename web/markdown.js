// md preview: markdown-it renders, DOMPurify sanitizes (spec §5, §11). Stored content is untrusted, so the
// preview must never run script: raw HTML in md is escaped by markdown-it (`html: false`), dangerous link
// schemes are refused by markdown-it's link validation, and DOMPurify strips anything that still slips through.
// Shared by the browser and the Node tests (which pass a jsdom window).
import DOMPurify from 'dompurify';
import MarkdownIt from 'markdown-it';

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Splits a leading YAML frontmatter block from the body. */
export function splitFrontmatter(text) {
  const match = FRONTMATTER.exec(text);
  if (!match) return { frontmatter: null, body: text };
  return { frontmatter: match[1], body: text.slice(match[0].length) };
}

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/**
 * A preview renderer bound to a window (the browser's, or a jsdom one in tests). `render(text)` returns
 * sanitized HTML: the frontmatter as escaped preformatted text, then the md body.
 */
export function createRenderer(win) {
  const purify = DOMPurify(win);
  const md = new MarkdownIt({ html: false, linkify: true, typographer: false });
  // Links open outside the app and never send a referrer or a handle to this window.
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.hasAttribute('href')) {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });
  const sanitize = (html) =>
    purify.sanitize(html, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed'],
      FORBID_ATTR: ['style'],
      ALLOW_DATA_ATTR: false,
    });
  return {
    sanitize,
    render(text) {
      const { frontmatter, body } = splitFrontmatter(text);
      const head = frontmatter === null ? '' : `<pre class="frontmatter">${escapeHtml(frontmatter)}</pre>`;
      return sanitize(head + md.render(body));
    },
  };
}
