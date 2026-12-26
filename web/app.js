// The web UI (spec §6-3): a hash-routed single page over `/ui/api`.
import { adminRoutes } from './admin.js';
import { ApiError, api, session } from './api.js';
import { action, copy, describeError, h, mount, toast } from './dom.js';
import { lang, switchLang, t } from './i18n.js';
import { itemRoutes } from './item.js';

const main = document.getElementById('main');
const top = document.getElementById('top');

/** What the current token may do; refreshed on every navigation. */
export const state = { me: { kind: 'anonymous' }, repos: [] };

export const isAdmin = () => state.me.kind === 'admin';
export const repoAccess = (repoId) => state.repos.find((r) => r.id === repoId)?.access ?? 'none';
export const canWrite = (repoId) => repoAccess(repoId) === 'write';
export const repoLabel = (repo) => (repo ? repo.aliases[0] || repo.description || repo.id.slice(0, 8) : '?');
export const repoById = (id) => state.repos.find((r) => r.id === id);

export function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

/** Comma-separated aliases ↔ list. Aliases may contain spaces but never commas (spec §4-1). */
export const splitList = (text) =>
  text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// --- header -----------------------------------------------------------------------------------------

function renderHeader() {
  const me = state.me;
  const who =
    me.kind === 'admin'
      ? 'admin'
      : me.kind === 'project'
        ? t('project {name} ({access})', {
            name: me.project?.aliases[0] || me.project_id.slice(0, 8),
            access: me.access,
          })
        : t('anonymous (public only)');
  mount(
    top,
    h(
      'nav',
      h('a.brand', { href: '#/' }, 'Harness contents'),
      h('a', { href: '#/' }, t('Browse')),
      isAdmin() && [
        h('a', { href: '#/admin/projects' }, t('Projects')),
        h('a', { href: '#/admin/repos' }, t('Repositories')),
        h('a', { href: '#/admin/tokens' }, t('Tokens')),
        h('a', { href: '#/admin/deleted' }, t('Deleted')),
      ],
      h('span.spacer'),
      h('span.who', who),
      h(
        'button.link',
        { lang: lang === 'ko' ? 'en' : 'ko', onclick: () => switchLang(lang === 'ko' ? 'en' : 'ko') },
        lang === 'ko' ? 'English' : '한국어',
      ),
      session.token
        ? h(
            'button.link',
            {
              onclick: () => {
                session.clear();
                navigate('#/login');
              },
            },
            t('Log out'),
          )
        : h('a', { href: '#/login' }, t('Log in')),
    ),
  );
}

// --- login ------------------------------------------------------------------------------------------

function loginView() {
  const password = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const token = h('input', { type: 'password', autocomplete: 'off', placeholder: 'hcs_…', required: true });
  const adminForm = h(
    'form.card',
    {
      onsubmit: action(async (event) => {
        event.preventDefault();
        try {
          const { data } = await api('/admin/login', {
            method: 'POST',
            body: { password: password.value },
            token: null,
          });
          session.set(data.token, 'admin');
          password.value = '';
          navigate('#/');
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) throw new Error(t('Login failed.'));
          throw error;
        }
      }),
    },
    h('h2', t('Admin')),
    h('label', t('Password'), password),
    h('button.primary', { type: 'submit' }, t('Log in')),
    h('p.muted', t('The admin session lasts 12 hours.')),
  );
  const projectForm = h(
    'form.card',
    {
      onsubmit: action(async (event) => {
        event.preventDefault();
        const value = token.value.trim();
        try {
          const { data } = await api('/me', { token: value });
          if (data.kind !== 'project') throw new Error(t('Use the admin form for admin logins.'));
          session.set(value, 'project');
          token.value = '';
          navigate('#/');
        } catch (error) {
          if (error instanceof ApiError && error.status === 404)
            throw new Error(t('Unknown, expired or revoked token.'));
          throw error;
        }
      }),
    },
    h('h2', t('Project token')),
    h('label', t('Token'), token),
    h('button.primary', { type: 'submit' }, t('Use token')),
    h('p.muted', t('Kept in this tab only (sessionStorage); never in a cookie.')),
  );
  return h(
    'section.login',
    h('h1', t('Log in')),
    h('div.cards', adminForm, projectForm),
    h('p', h('a', { href: '#/' }, t('Continue without a token')), t(' to read public repositories.')),
  );
}

// --- browse -----------------------------------------------------------------------------------------

const KINDS = ['skill', 'reference', 'guidance'];

/** The search form and result list; `fixedRepo` narrows it to one repository. */
function searchPanel(query, fixedRepo) {
  const alias = h('input', { name: 'alias', value: query.get('alias') ?? '', placeholder: t('alias') });
  const tag = h('input', { name: 'tag', value: query.get('tag') ?? '', placeholder: t('tag') });
  const kind = h(
    'select',
    { name: 'kind' },
    h('option', { value: '' }, t('any kind')),
    KINDS.map((k) => h('option', { value: k, selected: query.get('kind') === k }, k)),
  );
  const results = h('div', h('p.muted', t('Searching…')));
  const base = fixedRepo ? `#/repo/${fixedRepo}` : '#/';
  const form = h(
    'form.search',
    {
      onsubmit: (event) => {
        event.preventDefault();
        const params = new URLSearchParams();
        for (const [k, el] of [
          ['alias', alias],
          ['tag', tag],
          ['kind', kind],
        ]) {
          if (el.value.trim()) params.set(k, el.value.trim());
        }
        navigate(`${base}?${params}`);
      },
    },
    alias,
    tag,
    kind,
    h('button', { type: 'submit' }, t('Search')),
  );

  const params = new URLSearchParams();
  for (const k of ['alias', 'tag', 'kind']) if (query.get(k)) params.set(k, query.get(k));
  if (fixedRepo) params.set('repository', fixedRepo);
  api(`/items?${params}`)
    .then(({ data }) => {
      if (data.items.length === 0) return mount(results, h('p.muted', t('No items.')));
      mount(
        results,
        h(
          'table.list',
          h(
            'thead',
            h(
              'tr',
              h('th', t('Aliases')),
              h('th', t('Kind')),
              h('th', t('Version')),
              h('th', t('Rev')),
              !fixedRepo && h('th', t('Repository')),
            ),
          ),
          h(
            'tbody',
            data.items.map((item) =>
              h(
                'tr',
                h(
                  'td',
                  h(
                    'a',
                    { href: `#/item/${item.repository_id}/${item.item_id}` },
                    item.aliases.join(', ') || item.item_id,
                  ),
                ),
                h('td', item.kind),
                h('td', item.version ?? '—'),
                h('td', String(item.rev)),
                !fixedRepo &&
                  h('td', h('a', { href: `#/repo/${item.repository_id}` }, repoLabel(repoById(item.repository_id)))),
              ),
            ),
          ),
        ),
      );
    })
    .catch((error) => mount(results, h('p.error', describeError(error))));
  return h('section', form, results);
}

function homeView(_params, query) {
  const repos = state.repos;
  return h(
    'section',
    h('h1', t('Content')),
    h('h2', t('Repositories')),
    repos.length === 0
      ? h('p.muted', t('No readable repositories.'))
      : h(
          'table.list',
          h(
            'thead',
            h(
              'tr',
              h('th', t('Repository')),
              h('th', t('Visibility')),
              h('th', t('Your access')),
              h('th', t('Description')),
            ),
          ),
          h(
            'tbody',
            repos.map((repo) =>
              h(
                'tr',
                h('td', h('a', { href: `#/repo/${repo.id}` }, repoLabel(repo))),
                h('td', repo.visibility),
                h('td', repo.access),
                h('td', repo.description),
              ),
            ),
          ),
        ),
    h('h2', t('Search')),
    searchPanel(query),
  );
}

function repoView({ rid }, query) {
  const repo = repoById(rid);
  return h(
    'section',
    h('p.crumbs', h('a', { href: '#/' }, t('Content')), ' / ', repoLabel(repo)),
    h('h1', repoLabel(repo)),
    h(
      'p',
      h('code', rid),
      ' ',
      h('button.link', { onclick: () => copy(rid) }, t('copy')),
      repo && ` · ${repo.visibility} · ${t('your access: {access}', { access: repo.access })}`,
    ),
    repo?.description && h('p', repo.description),
    canWrite(rid) && h('p', h('a.button.primary', { href: `#/new/${rid}` }, t('New item'))),
    isAdmin() && h('p', h('a', { href: `#/admin/repo/${rid}` }, t('Manage repository'))),
    searchPanel(query, rid),
  );
}

// --- routing ----------------------------------------------------------------------------------------

const routes = [
  [/^\/login$/, loginView],
  [/^\/$/, homeView],
  [/^\/repo\/(?<rid>[0-9a-f-]{36})$/, repoView],
  ...itemRoutes,
  ...adminRoutes,
];

let generation = 0;

async function refreshSession() {
  try {
    state.me = (await api('/me')).data;
    state.repos = (await api('/repos')).data.repositories;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && session.token) {
      // Expired or revoked: drop it and continue anonymously.
      session.clear();
      toast(t('Your token is no longer valid; log in again.'), 'error');
      state.me = (await api('/me')).data;
      state.repos = (await api('/repos')).data.repositories;
    } else {
      throw error;
    }
  }
}

async function render() {
  const mine = ++generation;
  const raw = location.hash.replace(/^#/, '') || '/';
  const [path, search = ''] = raw.split('?');
  const query = new URLSearchParams(search);
  try {
    await refreshSession();
  } catch (error) {
    mount(main, h('p.error', describeError(error)));
    return;
  }
  if (mine !== generation) return;
  renderHeader();
  if (!session.token && path === '/' && !query.has('anon') && !sessionStorage.getItem('hcs.anon')) {
    sessionStorage.setItem('hcs.anon', '1');
    navigate('#/login');
    return;
  }
  for (const [pattern, view] of routes) {
    const match = pattern.exec(path);
    if (!match) continue;
    try {
      const content = await view(match.groups ?? {}, query);
      if (mine === generation) mount(main, content);
    } catch (error) {
      if (mine === generation) mount(main, h('p.error', describeError(error)));
    }
    return;
  }
  mount(main, h('p.error', t('No such page.')));
}

mount(main, h('p.muted', t('Loading…')));
window.addEventListener('hashchange', render);
render();
