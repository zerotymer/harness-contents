// Admin screens (spec §6-3): projects, repositories, grants, tokens and deleted items. A newly issued token
// value is shown once, in the page only; it is not kept anywhere and cannot be shown again.
import { api } from './api.js';
import { isAdmin, navigate, repoLabel, splitList } from './app.js';
import { action, copy, fmtTime, h, mount, toast } from './dom.js';
import { t } from './i18n.js';

const UUID = '[0-9a-f-]{36}';

function requireAdmin() {
  if (!isAdmin()) throw new Error(t('Admin only. Log in as the admin.'));
}

const projectLabel = (p) => p.aliases[0] || p.description || p.id.slice(0, 8);

async function allRepos(includeDeleted = true) {
  return (await api(`/admin/repos${includeDeleted ? '?include_deleted=true' : ''}`)).data.repositories;
}

const accessSelect = (value = 'read') =>
  h(
    'select',
    ['read', 'write'].map((a) => h('option', { value: a, selected: a === value }, a)),
  );

// --- token issuing (shared by the project page and the token list) ----------------------------------------

/** A form that issues a project token and shows its value once. */
function issueTokenForm(projects, fixedProject) {
  const project = fixedProject
    ? null
    : h(
        'select',
        projects.map((p) => h('option', { value: p.id }, projectLabel(p))),
      );
  const access = accessSelect('read');
  const label = h('input', { placeholder: t('label, e.g. ci or agent name') });
  const expires = h('input', { type: 'date' });
  const result = h('div');
  const form = h(
    'form.card',
    {
      onsubmit: action(async (event) => {
        event.preventDefault();
        let expiresAt = null;
        if (expires.value) {
          // End of the chosen day, local time.
          const day = new Date(`${expires.value}T23:59:59`);
          expiresAt = day.toISOString();
        }
        const { data } = await api('/admin/tokens', {
          method: 'POST',
          body: {
            project_id: fixedProject ?? project.value,
            access: access.value,
            label: label.value,
            expires_at: expiresAt,
          },
        });
        const valueBox = h('input.token-value', {
          value: data.value,
          readOnly: true,
          onfocus: (e) => e.target.select(),
        });
        mount(
          result,
          h(
            'div.once',
            h('strong', t('Copy this token now. It is shown only once and cannot be retrieved later.')),
            h('div.row', valueBox, h('button', { type: 'button', onclick: () => copy(data.value) }, t('Copy'))),
            h('button.link', { type: 'button', onclick: () => mount(result) }, t('I have stored it — hide')),
          ),
        );
        label.value = '';
        expires.value = '';
        toast(t('Token issued.'));
        form.dispatchEvent(new CustomEvent('issued', { detail: data.token }));
      }),
    },
    h('h3', t('Issue a project token')),
    project && h('label', t('Project'), project),
    h('label', t('Access'), access),
    h('label', t('Label'), label),
    h('label', t('Expires (end of day; empty = never)'), expires),
    h(
      'p.muted',
      t('The expiry is fixed at issuance and cannot be changed. Tokens are never rotated; issue a new one.'),
    ),
    h('button.primary', { type: 'submit' }, t('Issue')),
    result,
  );
  return form;
}

function tokenTable(tokens, projectsById, onChange) {
  if (tokens.length === 0) return h('p.muted', t('No tokens.'));
  const now = Date.now();
  const status = (token) =>
    token.revoked_at
      ? 'revoked'
      : token.expires_at && new Date(token.expires_at).getTime() <= now
        ? 'expired'
        : 'active';
  const statusText = { active: t('active'), revoked: t('revoked'), expired: t('expired') };
  return h(
    'table.list',
    h(
      'thead',
      h(
        'tr',
        h('th', t('Label')),
        h('th', t('Project')),
        h('th', t('Access')),
        h('th', t('Status')),
        h('th', t('Created')),
        h('th', t('Expires')),
        h('th', t('Last used')),
        h('th', ''),
      ),
    ),
    h(
      'tbody',
      tokens.map((token) =>
        h(
          'tr',
          { class: status(token) === 'active' ? '' : 'dim' },
          h('td', token.label || '—'),
          h(
            'td',
            token.scope === 'admin'
              ? t('admin login')
              : h(
                  'a',
                  { href: `#/admin/project/${token.project_id}` },
                  projectsById.get(token.project_id) ?? token.project_id.slice(0, 8),
                ),
          ),
          h('td', token.access ?? 'admin'),
          h('td', statusText[status(token)]),
          h('td', fmtTime(token.created_at)),
          h('td', token.expires_at ? fmtTime(token.expires_at) : t('never')),
          h('td', fmtTime(token.last_used_at)),
          h(
            'td',
            status(token) === 'active' &&
              h(
                'button.small.danger',
                {
                  onclick: action(async () => {
                    if (
                      !confirm(
                        t('Revoke token "{name}"? Clients using it stop working at once.', {
                          name: token.label || token.id,
                        }),
                      )
                    )
                      return;
                    await api(`/admin/tokens/${token.id}/revoke`, { method: 'POST' });
                    toast(t('Revoked.'));
                    onChange();
                  }),
                },
                t('Revoke'),
              ),
          ),
        ),
      ),
    ),
  );
}

// --- projects ------------------------------------------------------------------------------------------

async function projectsView() {
  requireAdmin();
  const { data } = await api('/admin/projects');
  const description = h('input', { placeholder: t('description, e.g. the target Git repository') });
  const aliases = h('input', { placeholder: t('aliases, comma-separated') });
  return h(
    'section',
    h('h1', t('Projects')),
    data.projects.length === 0
      ? h('p.muted', t('No projects yet.'))
      : h(
          'table.list',
          h('thead', h('tr', h('th', t('Project')), h('th', t('Description')), h('th', t('Created')))),
          h(
            'tbody',
            data.projects.map((p) =>
              h(
                'tr',
                h('td', h('a', { href: `#/admin/project/${p.id}` }, projectLabel(p))),
                h('td', p.description),
                h('td', fmtTime(p.created_at)),
              ),
            ),
          ),
        ),
    h(
      'form.card',
      {
        onsubmit: action(async (event) => {
          event.preventDefault();
          const { data: created } = await api('/admin/projects', {
            method: 'POST',
            body: { description: description.value, aliases: splitList(aliases.value) },
          });
          toast(t('Project created with its default repository.'));
          navigate(`#/admin/project/${created.project.id}`);
        }),
      },
      h('h3', t('New project')),
      h('p.muted', t('Creates the project and its own private default repository, granted with write.')),
      h('label', t('Description'), description),
      h('label', t('Aliases'), aliases),
      h('button.primary', { type: 'submit' }, t('Create')),
    ),
  );
}

async function projectView({ pid }) {
  requireAdmin();
  const [{ data }, repos, { data: tokenData }] = await Promise.all([
    api(`/admin/projects/${pid}`),
    allRepos(),
    api(`/admin/tokens?project=${pid}`),
  ]);
  const { project, grants } = data;
  const reposById = new Map(repos.map((r) => [r.id, r]));
  const reload = () => navigate(location.hash);

  const description = h('input', { value: project.description });
  const aliases = h('input', { value: project.aliases.join(', ') });
  const grantRepo = h(
    'select',
    repos
      .filter((r) => !r.deleted_at && !grants.some((g) => g.repository_id === r.id))
      .map((r) => h('option', { value: r.id }, `${repoLabel(r)} (${r.visibility})`)),
  );
  const grantAccess = accessSelect('read');
  const issue = issueTokenForm([], pid);
  const tokensBox = h('div', tokenTable(tokenData.tokens, new Map([[pid, projectLabel(project)]]), reload));
  issue.addEventListener('issued', async () => {
    const { data: fresh } = await api(`/admin/tokens?project=${pid}`);
    mount(tokensBox, tokenTable(fresh.tokens, new Map([[pid, projectLabel(project)]]), reload));
  });

  return h(
    'section',
    h('p.crumbs', h('a', { href: '#/admin/projects' }, t('Projects')), ' / ', projectLabel(project)),
    h('h1', projectLabel(project)),
    h('p', h('code', project.id), ' ', h('button.link', { onclick: () => copy(project.id) }, t('copy'))),
    h(
      'form.card',
      {
        onsubmit: action(async (event) => {
          event.preventDefault();
          await api(`/admin/projects/${pid}`, {
            method: 'PATCH',
            body: { description: description.value, aliases: splitList(aliases.value) },
          });
          toast(t('Saved.'));
          reload();
        }),
      },
      h('h3', t('Details')),
      h('label', t('Description'), description),
      h('label', t('Aliases'), aliases),
      h(
        'p',
        t('Default repository: '),
        h(
          'a',
          { href: `#/admin/repo/${project.default_repository_id}` },
          repoLabel(reposById.get(project.default_repository_id)),
        ),
      ),
      h('button.primary', { type: 'submit' }, t('Save')),
    ),
    h('h2', t('Grants')),
    grants.length === 0
      ? h('p.muted', t('No grants.'))
      : h(
          'table.list',
          h('thead', h('tr', h('th', t('Repository')), h('th', t('Visibility')), h('th', t('Access')), h('th', ''))),
          h(
            'tbody',
            grants.map((g) => {
              const repo = reposById.get(g.repository_id);
              const select = accessSelect(g.access);
              select.addEventListener(
                'change',
                action(async () => {
                  await api(`/admin/grants/${pid}/${g.repository_id}`, {
                    method: 'PUT',
                    body: { access: select.value },
                  });
                  toast(t('Access changed.'));
                }),
              );
              return h(
                'tr',
                h(
                  'td',
                  h('a', { href: `#/admin/repo/${g.repository_id}` }, repoLabel(repo)),
                  repo?.deleted_at && h('span.badge.danger', t('deleted')),
                  g.repository_id === project.default_repository_id && h('span.badge', t('default')),
                ),
                h('td', repo?.visibility ?? '?'),
                h('td', select),
                h(
                  'td',
                  h(
                    'button.small.danger',
                    {
                      onclick: action(async () => {
                        const warning =
                          g.repository_id === project.default_repository_id
                            ? t(' This is the project’s default repository: it will no longer be able to write there.')
                            : '';
                        if (!confirm(t('Remove this grant?') + warning)) return;
                        await api(`/admin/grants/${pid}/${g.repository_id}`, { method: 'DELETE' });
                        toast(t('Grant removed.'));
                        reload();
                      }),
                    },
                    t('Remove'),
                  ),
                ),
              );
            }),
          ),
        ),
    grantRepo.options.length > 0 &&
      h(
        'form.inline-form',
        {
          onsubmit: action(async (event) => {
            event.preventDefault();
            await api(`/admin/grants/${pid}/${grantRepo.value}`, {
              method: 'PUT',
              body: { access: grantAccess.value },
            });
            toast(t('Grant added.'));
            reload();
          }),
        },
        t('Grant '),
        grantRepo,
        grantAccess,
        h('button', { type: 'submit' }, t('Add')),
      ),
    h('h2', t('Tokens')),
    tokensBox,
    issue,
  );
}

// --- repositories -------------------------------------------------------------------------------------

async function reposView(_params, query) {
  requireAdmin();
  const showDeleted = query.get('deleted') === '1';
  const repos = await allRepos(showDeleted);
  const visibility = h(
    'select',
    h('option', { value: 'private' }, 'private'),
    h('option', { value: 'public' }, t('public (anyone can read)')),
  );
  const description = h('input');
  const aliases = h('input', { placeholder: t('comma-separated') });
  return h(
    'section',
    h('h1', t('Repositories')),
    h(
      'label.inline',
      h('input', {
        type: 'checkbox',
        checked: showDeleted,
        onchange: (e) => navigate(`#/admin/repos${e.target.checked ? '?deleted=1' : ''}`),
      }),
      t(' show deleted'),
    ),
    h(
      'table.list',
      h(
        'thead',
        h('tr', h('th', t('Repository')), h('th', t('Visibility')), h('th', t('Description')), h('th', t('Created'))),
      ),
      h(
        'tbody',
        repos.map((r) =>
          h(
            'tr',
            { class: r.deleted_at ? 'dim' : '' },
            h(
              'td',
              h('a', { href: `#/admin/repo/${r.id}` }, repoLabel(r)),
              r.deleted_at && h('span.badge.danger', t('deleted')),
            ),
            h('td', r.visibility),
            h('td', r.description),
            h('td', fmtTime(r.created_at)),
          ),
        ),
      ),
    ),
    h(
      'form.card',
      {
        onsubmit: action(async (event) => {
          event.preventDefault();
          const { data } = await api('/admin/repos', {
            method: 'POST',
            body: { visibility: visibility.value, description: description.value, aliases: splitList(aliases.value) },
          });
          toast(t('Repository created.'));
          navigate(`#/admin/repo/${data.repository.id}`);
        }),
      },
      h('h3', t('New repository')),
      h('label', t('Visibility'), visibility),
      h('label', t('Description'), description),
      h('label', t('Aliases'), aliases),
      h('button.primary', { type: 'submit' }, t('Create')),
    ),
  );
}

async function repoAdminView({ rid }) {
  requireAdmin();
  const [{ data }, { data: projectData }] = await Promise.all([api(`/admin/repos/${rid}`), api('/admin/projects')]);
  const { repository: repo, grants } = data;
  const projects = new Map(projectData.projects.map((p) => [p.id, p]));
  const reload = () => navigate(location.hash);
  const visibility = h(
    'select',
    ['private', 'public'].map((v) => h('option', { value: v, selected: v === repo.visibility }, v)),
  );
  const description = h('input', { value: repo.description });
  const aliases = h('input', { value: repo.aliases.join(', ') });
  const defaultOf = [...projects.values()].filter((p) => p.default_repository_id === rid);

  return h(
    'section',
    h('p.crumbs', h('a', { href: '#/admin/repos' }, t('Repositories')), ' / ', repoLabel(repo)),
    h('h1', repoLabel(repo), repo.deleted_at && h('span.badge.danger', t('deleted'))),
    h('p', h('code', repo.id), ' ', h('button.link', { onclick: () => copy(repo.id) }, t('copy'))),
    !repo.deleted_at && h('p', h('a', { href: `#/repo/${rid}` }, t('Browse items'))),
    defaultOf.length > 0 &&
      h('p.muted', t('Default repository of: {projects}', { projects: defaultOf.map(projectLabel).join(', ') })),
    h(
      'form.card',
      {
        onsubmit: action(async (event) => {
          event.preventDefault();
          if (visibility.value === 'public' && repo.visibility !== 'public') {
            if (!confirm(t('Make this repository public? Anyone, without a token, will be able to read it.'))) return;
          }
          await api(`/admin/repos/${rid}`, {
            method: 'PATCH',
            body: { visibility: visibility.value, description: description.value, aliases: splitList(aliases.value) },
          });
          toast(t('Saved.'));
          reload();
        }),
      },
      h('h3', t('Details')),
      h('label', t('Visibility'), visibility),
      h('label', t('Description'), description),
      h('label', t('Aliases'), aliases),
      h('button.primary', { type: 'submit' }, t('Save')),
    ),
    h('h2', t('Granted to')),
    grants.length === 0
      ? h('p.muted', t('No project has a grant. Add grants from a project’s page.'))
      : h(
          'ul',
          grants.map((g) =>
            h(
              'li',
              h(
                'a',
                { href: `#/admin/project/${g.project_id}` },
                projects.has(g.project_id) ? projectLabel(projects.get(g.project_id)) : g.project_id,
              ),
              ` — ${g.access}`,
            ),
          ),
        ),
    h(
      'div.actions',
      repo.deleted_at
        ? h(
            'button.primary',
            {
              onclick: action(async () => {
                await api(`/admin/repos/${rid}/restore`, { method: 'POST' });
                toast(t('Restored.'));
                reload();
              }),
            },
            t('Restore repository'),
          )
        : h(
            'button.danger',
            {
              onclick: action(async () => {
                const extra = defaultOf.length ? t(' It is a project’s default repository.') : '';
                if (
                  !confirm(
                    t('Delete this repository? Its items disappear for everyone but the admin; it can be restored.') +
                      extra,
                  )
                )
                  return;
                await api(`/admin/repos/${rid}`, { method: 'DELETE' });
                toast(t('Deleted.'));
                reload();
              }),
            },
            t('Delete repository'),
          ),
    ),
  );
}

// --- tokens, deleted items ----------------------------------------------------------------------------

async function tokensView() {
  requireAdmin();
  const [{ data }, { data: projectData }] = await Promise.all([api('/admin/tokens'), api('/admin/projects')]);
  const names = new Map(projectData.projects.map((p) => [p.id, projectLabel(p)]));
  const reload = () => navigate(location.hash);
  const projectTokens = data.tokens.filter((t) => t.scope === 'project');
  const issue = projectData.projects.length
    ? issueTokenForm(projectData.projects)
    : h('p.muted', t('Create a project first.'));
  const box = h('div', tokenTable(projectTokens, names, reload));
  issue.addEventListener?.('issued', async () => {
    const { data: fresh } = await api('/admin/tokens');
    mount(
      box,
      tokenTable(
        fresh.tokens.filter((t) => t.scope === 'project'),
        names,
        reload,
      ),
    );
  });
  return h('section', h('h1', t('Project tokens')), box, issue);
}

async function deletedView() {
  requireAdmin();
  const [{ data }, repos] = await Promise.all([api('/admin/items/deleted'), allRepos()]);
  const reposById = new Map(repos.map((r) => [r.id, r]));
  const deletedRepos = repos.filter((r) => r.deleted_at);
  return h(
    'section',
    h('h1', t('Deleted items')),
    data.items.length === 0
      ? h('p.muted', t('No deleted items.'))
      : h(
          'table.list',
          h(
            'thead',
            h(
              'tr',
              h('th', t('Item')),
              h('th', t('Kind')),
              h('th', t('Repository')),
              h('th', t('Deleted')),
              h('th', ''),
            ),
          ),
          h(
            'tbody',
            data.items.map((i) =>
              h(
                'tr',
                h(
                  'td',
                  h(
                    'a',
                    { href: `#/item/${i.repository_id}/${i.item_id}?deleted=1` },
                    i.aliases.join(', ') || i.item_id,
                  ),
                ),
                h('td', i.kind),
                h('td', repoLabel(reposById.get(i.repository_id))),
                h('td', fmtTime(i.deleted_at)),
                h(
                  'td',
                  h(
                    'button.small.primary',
                    {
                      onclick: action(async () => {
                        await api(`/admin/repos/${i.repository_id}/items/${i.item_id}/restore`, { method: 'POST' });
                        toast(t('Restored.'));
                        navigate(location.hash);
                      }),
                    },
                    t('Restore'),
                  ),
                ),
              ),
            ),
          ),
        ),
    h('h2', t('Deleted repositories')),
    deletedRepos.length === 0
      ? h('p.muted', t('None.'))
      : h(
          'ul',
          deletedRepos.map((r) =>
            h(
              'li',
              h('a', { href: `#/admin/repo/${r.id}` }, repoLabel(r)),
              t(' — deleted {time}', { time: fmtTime(r.deleted_at) }),
            ),
          ),
        ),
  );
}

export const adminRoutes = [
  [/^\/admin\/projects$/, projectsView],
  [new RegExp(`^/admin/project/(?<pid>${UUID})$`), projectView],
  [/^\/admin\/repos$/, reposView],
  [new RegExp(`^/admin/repo/(?<rid>${UUID})$`), repoAdminView],
  [/^\/admin\/tokens$/, tokensView],
  [/^\/admin\/deleted$/, deletedView],
];
