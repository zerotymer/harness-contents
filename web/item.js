// Item screens: view with preview, editor (create/save), revision history with diff and revert, fork, delete.
import { createTwoFilesPatch } from 'diff';
import { api, filePath, itemPath } from './api.js';
import { canWrite, isAdmin, navigate, repoById, repoLabel, splitList, state } from './app.js';
import { action, copy, describeError, describeWarning, fmtTime, h, mount, toast, trustedHtml } from './dom.js';
import { createEditor } from './editor.js';
import { t } from './i18n.js';
import { createRenderer } from './markdown.js';

const renderer = createRenderer(window);
const isMarkdown = (path) => /\.(md|markdown)$/i.test(path);
const UUID = '[0-9a-f-]{36}';

/** Sanitized md preview of `text` into a new element. */
function preview(text) {
  return trustedHtml(h('div.preview'), renderer.render(text));
}

function readOpts(query) {
  return query.get('deleted') === '1' ? '?include_deleted=true' : '';
}

async function fetchFile(rid, iid, ref, path, deletedSuffix = '') {
  return (await api(`${itemPath(rid, iid, ref)}/files/${filePath(path)}${deletedSuffix}`, { text: true })).data;
}

const mainFileOf = (files) =>
  files.find((f) => f.path.toLowerCase() === 'skill.md') ?? files.find((f) => isMarkdown(f.path)) ?? files[0];

// --- view ---------------------------------------------------------------------------------------------

async function itemView({ rid, iid }, query) {
  const ref = query.get('ref') ?? '';
  const deleted = readOpts(query);
  const { data: item } = await api(`${itemPath(rid, iid, ref)}${deleted}`);
  const writable = canWrite(rid) && !deleted;
  const fileBox = h('div.file');
  const fileList = h('ul.files');

  const showFile = async (path) => {
    for (const li of fileList.children) li.classList.toggle('active', li.dataset.path === path);
    mount(fileBox, h('p.muted', t('Loading…')));
    try {
      const text = await fetchFile(rid, iid, ref, path, deleted);
      mount(
        fileBox,
        h('div.filehead', h('strong', path), ' ', h('button.link', { onclick: () => copy(text) }, t('copy'))),
        isMarkdown(path) ? preview(text) : h('pre.code', text),
      );
    } catch (error) {
      mount(fileBox, h('p.error', describeError(error)));
    }
  };
  mount(
    fileList,
    item.files.map((f) =>
      h(
        'li',
        { 'data-path': f.path },
        h('button.link', { onclick: () => showFile(f.path) }, f.path),
        h('span.muted', ` ${f.size} B${f.script_lang ? ` · ${f.script_lang}` : ''}`),
      ),
    ),
  );

  const forkBox = h('div');
  if (item.forked_from) {
    api(`${itemPath(rid, iid)}/fork-status${deleted}`)
      .then(({ data }) => {
        const s = data.fork_status;
        if (!s) return;
        const origin = s.forked_from;
        mount(
          forkBox,
          h(
            'p',
            t('Forked from '),
            h('a', { href: `#/item/${origin.repository_id}/${origin.item_id}?ref=${origin.rev}` }, origin.address),
            s.origin_deleted
              ? t(' (origin deleted)')
              : s.behind > 0
                ? t(' — the origin has {count} newer revision(s) (latest {rev}).', {
                    count: s.behind,
                    rev: s.origin_latest_rev,
                  })
                : t(' — up to date with the origin.'),
          ),
        );
      })
      .catch(() => {});
  }

  const actions = h(
    'div.actions',
    writable && h('a.button.primary', { href: `#/edit/${rid}/${iid}` }, t('Edit')),
    h('a.button', { href: `#/history/${rid}/${iid}${deleted ? '?deleted=1' : ''}` }, t('History & compare')),
    state.repos.some((r) => r.access === 'write') &&
      !deleted &&
      h('button', { onclick: () => forkDialog(item) }, t('Fork')),
    writable && h('button', { onclick: () => aliasDialog(item) }, t('Aliases')),
    writable &&
      h(
        'button.danger',
        {
          onclick: action(async () => {
            if (!confirm(t('Delete this item? It can be restored only by the admin.'))) return;
            await api(itemPath(rid, iid), { method: 'DELETE' });
            toast(t('Deleted.'));
            navigate(`#/repo/${rid}`);
          }),
        },
        t('Delete'),
      ),
    isAdmin() &&
      deleted &&
      h(
        'button.primary',
        {
          onclick: action(async () => {
            await api(`/admin${itemPath(rid, iid)}/restore`, { method: 'POST' });
            toast(t('Restored.'));
            navigate(`#/item/${rid}/${iid}`);
          }),
        },
        t('Restore'),
      ),
  );

  const view = h(
    'section.item',
    h(
      'p.crumbs',
      h('a', { href: '#/' }, t('Content')),
      ' / ',
      h('a', { href: `#/repo/${rid}` }, repoLabel(repoById(rid))),
      ' / ',
      item.aliases[0] || iid.slice(0, 8),
    ),
    h('h1', item.aliases.join(', ') || iid, deleted && h('span.badge.danger', t('deleted'))),
    h(
      'p',
      h('code', item.resolved_address),
      ' ',
      h('button.link', { onclick: () => copy(item.address) }, t('copy address')),
    ),
    h(
      'dl.meta',
      h('dt', t('Kind')),
      h('dd', item.kind),
      h('dt', t('Revision')),
      h(
        'dd',
        `${ref ? t('{rev} (ref {ref})', { rev: item.rev, ref }) : t('{rev} (latest)', { rev: item.rev })} · ${fmtTime(item.revised_at)}`,
      ),
      h('dt', t('Version')),
      h('dd', item.version ?? '—'),
      h('dt', t('Tags')),
      h('dd', item.tags.length ? item.tags.join(', ') : '—'),
      h('dt', t('Version tags')),
      h('dd', item.version_tags.length ? item.version_tags.map((t) => `${t.name} → ${t.rev}`).join(', ') : '—'),
      h('dt', t('Attributes')),
      h(
        'dd',
        Object.keys(item.attributes).length ? h('pre.code.small', JSON.stringify(item.attributes, null, 2)) : '—',
      ),
      h('dt', t('Message')),
      h('dd', item.message || '—'),
    ),
    forkBox,
    actions,
    h('div.split', h('div.side', h('h3', t('Files')), fileList), fileBox),
  );
  showFile(mainFileOf(item.files).path);
  return view;
}

function dialog(title, ...body) {
  const el = h('dialog', h('h2', title), ...body);
  document.body.append(el);
  el.addEventListener('close', () => el.remove());
  el.showModal();
  return el;
}

function forkDialog(item) {
  const targets = state.repos.filter((r) => r.access === 'write');
  const preferred = state.me.project?.default_repository_id;
  const select = h(
    'select',
    targets.map((r) => h('option', { value: r.id, selected: r.id === preferred }, repoLabel(r))),
  );
  const aliases = h('input', { value: item.aliases.join(', ') });
  const el = dialog(
    t('Fork item'),
    h('p', t('Copies this revision into a repository you can write, as a new item that records its origin.')),
    h('label', t('Into repository'), select),
    h('label', t('Aliases (comma-separated)'), aliases),
    h(
      'div.actions',
      h(
        'button.primary',
        {
          onclick: action(async () => {
            const { data } = await api(`${itemPath(item.repository_id, item.item_id, String(item.rev))}/fork`, {
              method: 'POST',
              body: { repository_id: select.value, aliases: splitList(aliases.value) },
            });
            el.close();
            toast(t('Forked.'));
            navigate(`#/item/${data.repository_id}/${data.item_id}`);
          }),
        },
        t('Fork'),
      ),
      h('button', { onclick: () => el.close() }, t('Cancel')),
    ),
  );
}

function aliasDialog(item) {
  const input = h('input', { value: item.aliases.join(', ') });
  const el = dialog(
    t('Aliases'),
    h(
      'p.muted',
      t('Search-only names; several items may share one. A skill’s SKILL.md name is added automatically on save.'),
    ),
    h('label', t('Aliases (comma-separated)'), input),
    h(
      'div.actions',
      h(
        'button.primary',
        {
          onclick: action(async () => {
            await api(`${itemPath(item.repository_id, item.item_id)}/aliases`, {
              method: 'PUT',
              body: { aliases: splitList(input.value) },
            });
            el.close();
            toast(t('Saved.'));
            navigate(location.hash);
          }),
        },
        t('Save'),
      ),
      h('button', { onclick: () => el.close() }, t('Cancel')),
    ),
  );
}

// --- editor -------------------------------------------------------------------------------------------

const TEMPLATES = {
  skill: [
    {
      path: 'SKILL.md',
      body: '---\nname: my-skill\ndescription: What this skill does and when to use it.\ntags: []\nversion: 0.1.0\n---\n\n# My skill\n',
    },
  ],
  reference: [{ path: 'reference.md', body: '---\ntags: []\n---\n\n# Reference\n' }],
  guidance: [{ path: 'guidance.md', body: '---\ntags: []\n---\n\n# Guidance\n' }],
};

const SCRIPT_LANGS = ['js', 'ts', 'py', 'sh', 'ps1', 'rb', 'go', 'rs'];

/**
 * The editor for a new item (`rid` only) or a new revision of an existing one. Files carry
 * `{ key, path, body, scriptLang }`; `scriptLang` undefined = infer from the extension, null = not a script.
 */
async function editorView({ rid, iid }) {
  const creating = iid === undefined;
  let etag = null;
  let files;
  let kind = 'guidance';
  let title;
  let nextKey = 0;
  if (creating) {
    title = t('New item in {repo}', { repo: repoLabel(repoById(rid)) });
    files = TEMPLATES[kind].map((f) => ({ ...f, key: nextKey++, scriptLang: undefined }));
  } else {
    const res = await api(itemPath(rid, iid));
    etag = res.etag;
    const item = res.data;
    kind = item.kind;
    title = t('Edit {name} (based on revision {rev})', { name: item.aliases[0] || iid.slice(0, 8), rev: item.rev });
    files = await Promise.all(
      item.files.map(async (f) => ({
        key: nextKey++,
        path: f.path,
        body: await fetchFile(rid, iid, String(item.rev), f.path),
        scriptLang: f.script_lang ?? null,
      })),
    );
  }

  let active = mainFileOf(files);
  let dirty = false;
  const editorBox = h('div.editor');
  const previewBox = h('div.preview-pane');
  const fileList = h('ul.files');
  const pathInput = h('input', { placeholder: t('path, e.g. scripts/run.js') });
  const langSelect = h(
    'select',
    h('option', { value: 'auto' }, t('script language: from extension')),
    h('option', { value: 'none' }, t('not a script')),
    SCRIPT_LANGS.map((l) => h('option', { value: l }, l)),
  );
  const message = h('input', { placeholder: t('What changed (optional)') });
  const kindSelect = h(
    'select',
    { disabled: !creating },
    ['skill', 'reference', 'guidance'].map((k) => h('option', { value: k, selected: k === kind }, k)),
  );

  let previewTimer;
  const refreshPreview = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => {
      mount(
        previewBox,
        isMarkdown(active.path) ? preview(active.body) : h('p.muted', t('No preview for this file type.')),
      );
    }, 150);
  };
  const editor = createEditor(editorBox, {
    onChange: (key, text) => {
      const file = files.find((f) => f.key === key);
      if (file) file.body = text;
      dirty = true;
      if (file === active) refreshPreview();
    },
  });

  const langValue = (file) =>
    file.scriptLang === undefined ? 'auto' : file.scriptLang === null ? 'none' : file.scriptLang;
  const select = (file) => {
    active = file;
    pathInput.value = file.path;
    const value = langValue(file);
    if (![...langSelect.options].some((o) => o.value === value)) langSelect.append(h('option', { value }, value));
    langSelect.value = value;
    editor.open(file.key, file.path, file.body);
    renderFiles();
    refreshPreview();
  };
  const renderFiles = () =>
    mount(
      fileList,
      files.map((f) =>
        h(
          'li',
          { class: f === active ? 'active' : '' },
          h('button.link', { onclick: () => select(f) }, f.path || t('(no path)')),
          files.length > 1 &&
            h(
              'button.link.danger',
              {
                title: t('Remove file'),
                onclick: () => {
                  if (!confirm(t('Remove {path}?', { path: f.path }))) return;
                  files = files.filter((x) => x !== f);
                  editor.forget(f.key);
                  dirty = true;
                  select(files[0]);
                },
              },
              '×',
            ),
        ),
      ),
    );

  pathInput.addEventListener('change', () => {
    const wasMd = isMarkdown(active.path);
    active.path = pathInput.value.trim();
    dirty = true;
    if (wasMd !== isMarkdown(active.path)) {
      editor.forget(active.key);
      editor.open(active.key, active.path, active.body);
    }
    renderFiles();
    refreshPreview();
  });
  langSelect.addEventListener('change', () => {
    const v = langSelect.value;
    active.scriptLang = v === 'auto' ? undefined : v === 'none' ? null : v;
    dirty = true;
  });
  kindSelect.addEventListener('change', () => {
    kind = kindSelect.value;
    if (!dirty) {
      for (const f of files) editor.forget(f.key);
      files = TEMPLATES[kind].map((f) => ({ ...f, key: nextKey++, scriptLang: undefined }));
      select(files[0]);
    }
  });

  const addFile = () => {
    const path = prompt(t('Path of the new file (e.g. scripts/run.js):'));
    if (!path) return;
    if (files.some((f) => f.path.toLowerCase() === path.trim().toLowerCase())) {
      toast(t('A file with that path exists (paths are case-insensitive).'), 'error');
      return;
    }
    const file = { key: nextKey++, path: path.trim(), body: '', scriptLang: undefined };
    files.push(file);
    dirty = true;
    select(file);
  };

  const save = action(async () => {
    const body = {
      files: files.map((f) => ({
        path: f.path,
        body: f.body,
        ...(f.scriptLang === undefined ? {} : { script_lang: f.scriptLang }),
      })),
      ...(message.value.trim() ? { message: message.value.trim() } : {}),
    };
    let res;
    if (creating) {
      res = await api(`/repos/${rid}/items`, { method: 'POST', body: { kind, ...body } });
    } else {
      res = await api(itemPath(rid, iid), { method: 'PUT', body, headers: { 'if-match': etag } });
    }
    const saved = res.data;
    dirty = false;
    for (const w of saved.warnings ?? []) toast(describeWarning(w), 'warn');
    if (saved.version_tag) {
      const prev = saved.version_tag.previous_rev;
      const { name } = saved.version_tag;
      toast(
        prev
          ? t('Version tag {name} moved from revision {rev}.', { name, rev: prev })
          : t('Version tag {name} created.', { name }),
      );
    }
    toast(t('Saved revision {rev}.', { rev: saved.rev }));
    navigate(`#/item/${saved.repository_id}/${saved.item_id}`);
  });

  const leave = (event) => {
    if (dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  };
  window.addEventListener('beforeunload', leave);
  window.addEventListener('hashchange', () => window.removeEventListener('beforeunload', leave), { once: true });

  const view = h(
    'section.edit',
    h('h1', title),
    h(
      'div.toolbar',
      h('label.inline', t('Kind '), kindSelect),
      h('button', { onclick: addFile }, t('Add file')),
      h('span.spacer'),
      message,
      h('button.primary', { onclick: save }, creating ? t('Create') : t('Save')),
      h('a.button', { href: creating ? `#/repo/${rid}` : `#/item/${rid}/${iid}` }, t('Cancel')),
    ),
    h(
      'div.workspace',
      h(
        'div.side',
        h('h3', t('Files')),
        fileList,
        h('label', t('Path'), pathInput),
        h('label', t('Script'), langSelect),
      ),
      editorBox,
      previewBox,
    ),
    h(
      'p.muted',
      t('The frontmatter is the source of truth for tags, version and attributes. Saving with '),
      h('code', 'version: X'),
      t(' points the version tag X at the new revision.'),
    ),
  );
  // After the router has attached the view.
  setTimeout(() => select(active));
  return view;
}

// --- history, compare, revert ------------------------------------------------------------------------

async function revisionFiles(rid, iid, rev, deleted) {
  const { data } = await api(`${itemPath(rid, iid, String(rev))}${deleted}`);
  const bodies = await Promise.all(data.files.map((f) => fetchFile(rid, iid, String(rev), f.path, deleted)));
  return new Map(data.files.map((f, i) => [f.path.toLowerCase(), { path: f.path, body: bodies[i] }]));
}

async function diffHtml(rid, iid, from, to, deleted, format) {
  const [a, b] = await Promise.all([revisionFiles(rid, iid, from, deleted), revisionFiles(rid, iid, to, deleted)]);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  let patch = '';
  for (const key of keys) {
    const left = a.get(key);
    const right = b.get(key);
    if (left?.body === right?.body) continue;
    patch += createTwoFilesPatch(
      left ? `a/${left.path}` : '/dev/null',
      right ? `b/${right.path}` : '/dev/null',
      left?.body ?? '',
      right?.body ?? '',
      `revision ${from}`,
      `revision ${to}`,
    );
  }
  if (patch === '') return null;
  // diff2html escapes file content; its output is sanitized all the same before it reaches the page.
  const html = window.Diff2Html.html(patch, { drawFileList: false, outputFormat: format, matching: 'lines' });
  return renderer.sanitize(html);
}

async function historyView({ rid, iid }, query) {
  const deleted = readOpts(query);
  const [{ data }, latest] = await Promise.all([
    api(`${itemPath(rid, iid)}/revisions${deleted}`),
    api(`${itemPath(rid, iid)}${deleted}`),
  ]);
  const revisions = data.revisions;
  const writable = canWrite(rid) && !deleted;
  const newest = revisions[0].rev;
  const from = Number(query.get('from') ?? revisions[1]?.rev ?? newest);
  const to = Number(query.get('to') ?? newest);
  const format = query.get('format') === 'line-by-line' ? 'line-by-line' : 'side-by-side';
  const diffBox = h('div.diff', h('p.muted', t('Comparing…')));
  const base = `#/history/${rid}/${iid}`;
  const go = (changes) => {
    const params = new URLSearchParams({ from: String(from), to: String(to), format, ...changes });
    if (deleted) params.set('deleted', '1');
    navigate(`${base}?${params}`);
  };

  const revert = (rev) =>
    action(async () => {
      if (!confirm(t('Create revision {next} with the content of revision {rev}?', { next: newest + 1, rev }))) return;
      const { data: saved } = await api(`${itemPath(rid, iid)}/revert`, {
        method: 'POST',
        body: { to: rev },
        headers: { 'if-match': latest.etag },
      });
      toast(t('Reverted: revision {next} has the content of revision {rev}.', { next: saved.rev, rev }));
      go({ from: String(rev), to: String(saved.rev) });
    });

  const table = h(
    'table.list',
    h(
      'thead',
      h(
        'tr',
        h('th', t('From')),
        h('th', t('To')),
        h('th', t('Rev')),
        h('th', t('Version')),
        h('th', t('Tags here')),
        h('th', t('Message')),
        h('th', t('Saved')),
        h('th', ''),
      ),
    ),
    h(
      'tbody',
      revisions.map((r) =>
        h(
          'tr',
          h(
            'td',
            h('input', {
              type: 'radio',
              name: 'from',
              checked: r.rev === from,
              onchange: () => go({ from: String(r.rev) }),
            }),
          ),
          h(
            'td',
            h('input', { type: 'radio', name: 'to', checked: r.rev === to, onchange: () => go({ to: String(r.rev) }) }),
          ),
          h('td', h('a', { href: `#/item/${rid}/${iid}?ref=${r.rev}${deleted ? '&deleted=1' : ''}` }, String(r.rev))),
          h('td', r.version ?? '—'),
          h('td', r.version_tags.join(', ') || ''),
          h('td', r.message || ''),
          h('td', fmtTime(r.created_at)),
          h('td', writable && r.rev !== newest && h('button.small', { onclick: revert(r.rev) }, t('Revert to this'))),
        ),
      ),
    ),
  );

  diffHtml(rid, iid, from, to, deleted, format)
    .then((html) => {
      if (from === to) return mount(diffBox, h('p.muted', t('Pick two different revisions to compare.')));
      if (html === null) return mount(diffBox, h('p.muted', t('No differences.')));
      trustedHtml(diffBox, html);
    })
    .catch((error) => mount(diffBox, h('p.error', describeError(error))));

  return h(
    'section.history',
    h(
      'p.crumbs',
      h('a', { href: `#/repo/${rid}` }, repoLabel(repoById(rid))),
      ' / ',
      h('a', { href: `#/item/${rid}/${iid}${deleted ? '?deleted=1' : ''}` }, latest.data.aliases[0] || iid.slice(0, 8)),
      t(' / history'),
    ),
    h('h1', t('History')),
    table,
    h(
      'div.toolbar',
      h('strong', t('Revision {from} → {to}', { from, to })),
      h('span.spacer'),
      h(
        'select',
        { onchange: (e) => go({ format: e.target.value }) },
        h('option', { value: 'side-by-side', selected: format === 'side-by-side' }, t('side by side')),
        h('option', { value: 'line-by-line', selected: format === 'line-by-line' }, t('line by line')),
      ),
    ),
    diffBox,
  );
}

export const itemRoutes = [
  [new RegExp(`^/item/(?<rid>${UUID})/(?<iid>${UUID})$`), itemView],
  [new RegExp(`^/edit/(?<rid>${UUID})/(?<iid>${UUID})$`), editorView],
  [new RegExp(`^/new/(?<rid>${UUID})$`), editorView],
  [new RegExp(`^/history/(?<rid>${UUID})/(?<iid>${UUID})$`), historyView],
];
