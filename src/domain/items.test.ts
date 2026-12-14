import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MEMORY, openDatabase } from '../storage/db.ts';
import { ValidationError } from '../storage/errors.ts';
import { DEFAULT_LIMITS } from '../storage/limits.ts';
import { Store } from '../storage/store.ts';
import { formatAddress } from './address.ts';
import { etagOf } from './etag.ts';
import { ContentService, inferScriptLang } from './items.ts';

const code = (c: string) => (e: unknown) => e instanceof ValidationError && e.code === c;

function setup() {
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 10, 26, 0, 0, tick++)).toISOString();
  const store = new Store(openDatabase(MEMORY), { limits: { ...DEFAULT_LIMITS }, now });
  const content = new ContentService(store);
  const repo = store.createRepository().id;
  const other = store.createRepository().id;
  return { store, content, repo, other };
}

function skillMd(fields: Record<string, string>, body = '# Skill'): string {
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join('\n')}\n---\n${body}\n`;
}

const skill = (version?: string, extra: Record<string, string> = {}) => [
  {
    path: 'SKILL.md',
    body: skillMd({ name: 'pdf-tools', description: 'Work with PDFs', ...(version ? { version } : {}), ...extra }),
  },
  { path: 'scripts/run.js', body: 'console.log(1)\n' },
];

const doc = (front: string, body = 'text') => [{ path: 'guide.md', body: `---\n${front}\n---\n${body}\n` }];

describe('creating items', () => {
  test('issues a UUID, stores the first revision and registers the skill name as an alias', () => {
    const { content, repo } = setup();
    const saved = content.createItem({ repositoryId: repo, kind: 'skill', files: skill(), aliases: ['PDF'] });
    assert.match(saved.item.id, /^[0-9a-f-]{36}$/);
    assert.equal(saved.revision.rev, 1);
    assert.deepEqual(saved.item.aliases, ['PDF', 'pdf-tools']);
    assert.deepEqual(saved.revision.attributes, { name: 'pdf-tools', description: 'Work with PDFs' });
    assert.equal(saved.address, formatAddress(repo, saved.item.id, 1));
    assert.equal(saved.etag, etagOf(saved.item.id, 1));
  });

  test('script files keep their path and language (inferred from the extension unless given)', () => {
    const { content, repo } = setup();
    const files = [
      ...skill(),
      { path: 'scripts/Build.PS1', body: 'Write-Host 1' },
      { path: 'tools/x.tool', body: 'x', scriptLang: 'Lua' },
      { path: 'notes.txt', body: 'n' },
    ];
    const saved = content.createItem({ repositoryId: repo, kind: 'skill', files });
    const langs = Object.fromEntries(saved.revision.files.map((f) => [f.path, f.scriptLang]));
    assert.deepEqual(langs, {
      'notes.txt': null,
      'scripts/Build.PS1': 'ps1',
      'scripts/run.js': 'js',
      'SKILL.md': null,
      'tools/x.tool': 'lua',
    });
    assert.equal(inferScriptLang('a/b.md'), null);
    assert.equal(inferScriptLang('.bashrc'), null);
  });

  test('a skill needs SKILL.md with name and description', () => {
    const { content, repo } = setup();
    const create = (files: { path: string; body: string }[]) =>
      content.createItem({ repositoryId: repo, kind: 'skill', files });
    assert.throws(() => create([{ path: 'README.md', body: 'x' }]), code('skill_md_required'));
    assert.throws(
      () => create([{ path: 'sub/SKILL.md', body: skillMd({ name: 'a', description: 'b' }) }]),
      code('skill_md_required'),
    );
    assert.throws(() => create([{ path: 'SKILL.md', body: skillMd({ name: 'a' }) }]), code('invalid_skill'));
    assert.throws(() => create([{ path: 'SKILL.md', body: '# no frontmatter' }]), code('invalid_skill'));
    assert.throws(
      () => create([{ path: 'SKILL.md', body: skillMd({ name: 'a/b', description: 'd' }) }]),
      code('invalid_alias'),
    );
    const ok = create([{ path: 'skill.md', body: skillMd({ name: 'a', description: 'b' }) }]);
    assert.equal(ok.revision.files[0]?.path, 'skill.md');
  });

  test('references and guidance are exactly one .md file; frontmatter is optional', () => {
    const { content, repo } = setup();
    const ref = content.createItem({
      repositoryId: repo,
      kind: 'reference',
      files: [{ path: 'Spec.MD', body: '# x' }],
    });
    assert.deepEqual(ref.revision.attributes, {});
    assert.throws(
      () => content.createItem({ repositoryId: repo, kind: 'guidance', files: [{ path: 'a.txt', body: 'x' }] }),
      code('invalid_document'),
    );
    assert.throws(
      () =>
        content.createItem({
          repositoryId: repo,
          kind: 'reference',
          files: [
            { path: 'a.md', body: 'x' },
            { path: 'b.md', body: 'y' },
          ],
        }),
      code('invalid_document'),
    );
    assert.throws(
      () => content.createItem({ repositoryId: repo, kind: 'other' as 'skill', files: skill() }),
      code('invalid_kind'),
    );
  });

  test('unknown or deleted repositories are rejected and nothing is left behind', () => {
    const { store, content, repo } = setup();
    store.setRepositoryDeleted(repo, true);
    assert.throws(() => content.createItem({ repositoryId: repo, kind: 'skill', files: skill() }), code('not_found'));
    assert.equal((store.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 0);
  });
});

describe('saving revisions', () => {
  test('each save is a new revision; earlier revisions never change', () => {
    const { content, repo } = setup();
    const first = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('tags: [a]', 'one') });
    const key = { repositoryId: repo, itemId: first.item.id };
    const second = content.saveItem({ ...key, ifMatch: first.etag, files: doc('tags: [b]', 'two'), message: 'edit' });
    assert.equal(second.revision.rev, 2);
    assert.equal(content.getFile(`${repo}/${first.item.id}@1`, 'guide.md').file.body, '---\ntags: [a]\n---\none\n');
    assert.deepEqual(content.getItem(`${repo}/${first.item.id}@1`).revision.tags, ['a']);
    assert.deepEqual(content.getItem(`${repo}/${first.item.id}`).revision.tags, ['b']);
    assert.deepEqual(
      content.listRevisions(key).map((r) => [r.rev, r.message]),
      [
        [2, 'edit'],
        [1, ''],
      ],
    );
  });

  test('If-Match is required and must name the latest revision', () => {
    const { content, repo } = setup();
    const first = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('a: 1') });
    const key = { repositoryId: repo, itemId: first.item.id };
    assert.throws(
      () => content.saveItem({ ...key, ifMatch: undefined, files: doc('a: 2') }),
      code('precondition_required'),
    );
    assert.throws(() => content.saveItem({ ...key, ifMatch: ' ', files: doc('a: 2') }), code('precondition_required'));
    const second = content.saveItem({ ...key, ifMatch: first.etag, files: doc('a: 2') });
    assert.throws(
      () => content.saveItem({ ...key, ifMatch: first.etag, files: doc('a: 3') }),
      code('precondition_failed'),
    );
    assert.throws(() => content.saveItem({ ...key, ifMatch: '*', files: doc('a: 3') }), code('precondition_failed'));
    assert.equal(content.saveItem({ ...key, ifMatch: second.etag, files: doc('a: 3') }).revision.rev, 3);
  });

  test('the item must be addressed through its own repository', () => {
    const { content, repo, other } = setup();
    const first = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('a: 1') });
    assert.throws(() => content.getItem(`${other}/${first.item.id}`), code('not_found'));
    assert.throws(
      () => content.saveItem({ repositoryId: other, itemId: first.item.id, ifMatch: first.etag, files: doc('a: 2') }),
      code('not_found'),
    );
  });
});

describe('version tags', () => {
  test('like docker tags: every save with version X points tag X at the new revision', () => {
    const { content, store, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'skill', files: skill('1.0.0') });
    const id = r1.item.id;
    const key = { repositoryId: repo, itemId: id };
    assert.deepEqual(r1.versionTag, { name: '1.0.0', previousRev: null });
    const r2 = content.saveItem({ ...key, ifMatch: r1.etag, files: skill('1.0.0', { note: 'typo fix' }) });
    assert.deepEqual(r2.versionTag, { name: '1.0.0', previousRev: 1 }, 're-saving a version moves its tag');
    const r3 = content.saveItem({ ...key, ifMatch: r2.etag, files: skill('1.1.0') });
    assert.deepEqual(r3.versionTag, { name: '1.1.0', previousRev: null });
    const r4 = content.saveItem({
      ...key,
      ifMatch: r3.etag,
      files: [{ path: 'SKILL.md', body: '---\nname: pdf-tools\ndescription: d\n---\n' }],
    });
    assert.equal(r4.versionTag, null, 'no version, no tag');
    assert.deepEqual(
      store.listVersionTags(id).map((t) => [t.name, t.rev]),
      [
        ['1.0.0', 2],
        ['1.1.0', 3],
      ],
    );
    assert.equal(content.getItem(`${repo}/${id}`).revision.rev, 4);
    assert.equal(content.getItem(`${repo}/${id}@latest`).revision.rev, 4);
    assert.equal(content.getItem(`${repo}/${id}@1.0.0`).revision.rev, 2);
    assert.equal(content.getItem(`${repo}/${id}@1.1.0`).etag, etagOf(id, 3));
    assert.equal(content.getItem(`${repo}/${id}@1`).revision.rev, 1, 'revision numbers are immutable refs');
    assert.deepEqual(
      content.listRevisions(key).map((r) => [r.rev, r.version, r.versionTags]),
      [
        [4, null, []],
        [3, '1.1.0', ['1.1.0']],
        [2, '1.0.0', ['1.0.0']],
        [1, '1.0.0', []],
      ],
    );
  });

  test('going back to an earlier version moves its tag; names compare case-insensitively', () => {
    const { content, store, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'skill', files: skill('1.0.0-RC') });
    const key = { repositoryId: repo, itemId: r1.item.id };
    const r2 = content.saveItem({ ...key, ifMatch: r1.etag, files: skill('1.1.0') });
    const r3 = content.saveItem({ ...key, ifMatch: r2.etag, files: skill('1.0.0-rc') });
    assert.deepEqual(r3.versionTag, { name: '1.0.0-rc', previousRev: 1 });
    assert.deepEqual(
      store.listVersionTags(r1.item.id).map((t) => [t.name, t.rev]),
      [
        ['1.1.0', 2],
        ['1.0.0-rc', 3],
      ],
    );
  });

  test('version labels follow the version-tag rules', () => {
    const { content, repo } = setup();
    for (const [version, err] of [
      ['latest', 'reserved_version_tag'],
      ['2', 'invalid_version_tag'],
      ['"1 0"', 'invalid_version_tag'],
      ['a/b', 'invalid_version_tag'],
    ] as const) {
      assert.throws(
        () => content.createItem({ repositoryId: repo, kind: 'reference', files: doc(`version: ${version}`) }),
        code(err),
        version,
      );
    }
  });

  test('unknown refs are not found', () => {
    const { content, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('a: 1') });
    assert.throws(() => content.getItem(`${repo}/${r1.item.id}@9`), code('not_found'));
    assert.throws(() => content.getItem(`${repo}/${r1.item.id}@9.9`), code('not_found'));
    assert.throws(() => content.getFile(`${repo}/${r1.item.id}`, 'missing.md'), code('not_found'));
  });
});

describe('revert', () => {
  test('creates a new revision with the content of an earlier one', () => {
    const { content, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('tags: [old]', 'v1') });
    const key = { repositoryId: repo, itemId: r1.item.id };
    const r2 = content.saveItem({ ...key, ifMatch: r1.etag, files: doc('tags: [new]', 'v2') });
    const r3 = content.revertItem({ ...key, ifMatch: r2.etag, to: '1' });
    assert.equal(r3.revision.rev, 3);
    assert.equal(r3.revision.message, 'revert to revision 1');
    assert.deepEqual(r3.revision.tags, ['old']);
    assert.deepEqual(
      r3.revision.files.map((f) => f.sha256),
      content.getItem(`${repo}/${r1.item.id}@1`).revision.files.map((f) => f.sha256),
    );
    assert.throws(() => content.revertItem({ ...key, ifMatch: r2.etag, to: '1' }), code('precondition_failed'));
  });

  test('reverting to a tagged version moves that tag to the new revision', () => {
    const { content, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'skill', files: skill('1.0.0') });
    const key = { repositoryId: repo, itemId: r1.item.id };
    const r2 = content.saveItem({ ...key, ifMatch: r1.etag, files: skill('1.1.0') });
    const r3 = content.revertItem({ ...key, ifMatch: r2.etag, to: '1.0.0' });
    assert.deepEqual(r3.versionTag, { name: '1.0.0', previousRev: 1 });
    assert.equal(content.getItem(`${repo}/${r1.item.id}@1.0.0`).revision.rev, 3);
    assert.equal(content.getItem(`${repo}/${r1.item.id}@1.1.0`).revision.rev, 2);
  });
});

describe('search', () => {
  function seed() {
    const ctx = setup();
    const { content, repo, other } = ctx;
    const a = content.createItem({
      repositoryId: repo,
      kind: 'skill',
      files: skill('1.0.0', { lang: 'ko', tags: '[Pdf, Docs]' }),
      aliases: ['문서'],
    });
    const b = content.createItem({
      repositoryId: repo,
      kind: 'reference',
      files: doc('tags: [pdf]\nlang: [en, ko]\nlevel: 2'),
      aliases: ['문서'],
    });
    const c = content.createItem({ repositoryId: other, kind: 'guidance', files: doc('tags: [pdf]') });
    return { ...ctx, a: a.item.id, b: b.item.id, c: c.item.id };
  }
  const ids = (list: { itemId: string }[]) => list.map((x) => x.itemId);

  test('filters by alias, tags, kind and attributes within the given repositories', () => {
    const { content, repo, other, a, b, c } = seed();
    const both = [repo, other];
    assert.deepEqual(new Set(ids(content.searchItems({ repositoryIds: both, tags: ['PDF'] }))), new Set([a, b, c]));
    assert.deepEqual(ids(content.searchItems({ repositoryIds: [repo], tags: ['pdf'] })).sort(), [a, b].sort());
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, aliases: ['문서'] })).sort(), [a, b].sort());
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, aliases: ['PDF-TOOLS'] })), [a]);
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, kind: 'reference' })), [b]);
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, tags: ['pdf', 'docs'] })), [a]);
    assert.deepEqual(
      ids(content.searchItems({ repositoryIds: both, attributes: { lang: 'ko' } })).sort(),
      [a, b].sort(),
    );
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, attributes: { level: '2' } })), [b]);
    assert.deepEqual(ids(content.searchItems({ repositoryIds: both, attributes: { version: '1.0.0' } })), [a]);
    assert.deepEqual(content.searchItems({ repositoryIds: both, attributes: { missing: 'x' } }), []);
    assert.deepEqual(content.searchItems({ repositoryIds: [] }), []);
  });

  test('results carry copyable addresses and only the latest revision counts', () => {
    const { content, repo, a } = seed();
    const [hit] = content.searchItems({ repositoryIds: [repo], aliases: ['pdf-tools'] });
    assert.equal(hit?.address, `${repo}/${a}`);
    assert.equal(hit?.version, '1.0.0');
    const etag = content.getItem(`${repo}/${a}`).etag;
    content.saveItem({ repositoryId: repo, itemId: a, ifMatch: etag, files: skill('1.0.0') });
    assert.deepEqual(ids(content.searchItems({ repositoryIds: [repo], tags: ['docs'] })), []);
  });
});

describe('soft delete', () => {
  test('deleted items drop out of reads and search; admin reads still see them; restore brings them back', () => {
    const { content, store, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('tags: [x]') });
    const key = { repositoryId: repo, itemId: r1.item.id };
    content.deleteItem(key);
    assert.throws(() => content.getItem(`${repo}/${r1.item.id}`), code('not_found'));
    assert.throws(() => content.saveItem({ ...key, ifMatch: r1.etag, files: doc('a: 1') }), code('not_found'));
    assert.throws(() => content.deleteItem(key), code('not_found'));
    assert.deepEqual(content.searchItems({ repositoryIds: [repo], tags: ['x'] }), []);
    assert.equal(content.searchItems({ repositoryIds: [repo], includeDeleted: true }).length, 1);
    assert.ok(content.getItem(`${repo}/${r1.item.id}`, { includeDeleted: true }).item.deletedAt);
    content.restoreItem(key);
    assert.equal(content.getItem(`${repo}/${r1.item.id}`).item.deletedAt, null);
    assert.equal(content.searchItems({ repositoryIds: [repo], tags: ['x'] }).length, 1);

    store.setRepositoryDeleted(repo, true);
    assert.throws(() => content.getItem(`${repo}/${r1.item.id}`), code('not_found'));
    assert.deepEqual(content.searchItems({ repositoryIds: [repo] }), []);
  });
});

describe('fork', () => {
  test('copies a revision into a new item with a new UUID and records the origin', () => {
    const { content, repo, other } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'skill', files: skill('1.0.0'), aliases: ['PDF'] });
    const key = { repositoryId: repo, itemId: r1.item.id };
    const r2 = content.saveItem({ ...key, ifMatch: r1.etag, files: skill('1.1.0') });

    const fork = content.fork({ source: `${repo}/${r1.item.id}@1.0.0`, repositoryId: other });
    assert.notEqual(fork.item.id, r1.item.id);
    assert.equal(fork.item.repositoryId, other);
    assert.equal(fork.revision.rev, 1);
    assert.deepEqual(fork.item.forkedFrom, { repositoryId: repo, itemId: r1.item.id, rev: 1 });
    assert.deepEqual(fork.item.aliases, ['PDF', 'pdf-tools']);
    assert.deepEqual(fork.versionTag, { name: '1.0.0', previousRev: null }, 'the fork has its own version tags');
    assert.equal(fork.revision.message, `fork of ${repo}/${r1.item.id}@1`);
    assert.deepEqual(
      fork.revision.files.map((f) => [f.path, f.sha256, f.scriptLang]),
      content.getItem(`${repo}/${r1.item.id}@1`).revision.files.map((f) => [f.path, f.sha256, f.scriptLang]),
    );

    const forkKey = { repositoryId: other, itemId: fork.item.id };
    assert.deepEqual(content.forkStatus(forkKey), {
      origin: { repositoryId: repo, itemId: r1.item.id, rev: 1 },
      originLatestRev: 2,
      originDeleted: false,
      behind: 1,
    });
    content.saveItem({ ...key, ifMatch: r2.etag, files: skill('1.2.0') });
    assert.equal(content.forkStatus(forkKey)?.behind, 2);
    content.deleteItem(key);
    assert.deepEqual(content.forkStatus(forkKey)?.originDeleted, true);
    assert.equal(content.forkStatus(key, { includeDeleted: true }), null, 'an original is not a fork');
  });

  test('deleted sources and unknown targets cannot be forked', () => {
    const { content, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('a: 1') });
    assert.throws(
      () => content.fork({ source: `${repo}/${r1.item.id}`, repositoryId: '00000000-0000-4000-8000-000000000000' }),
      code('not_found'),
    );
    content.deleteItem({ repositoryId: repo, itemId: r1.item.id });
    assert.throws(() => content.fork({ source: `${repo}/${r1.item.id}`, repositoryId: repo }), code('not_found'));
  });
});

describe('aliases', () => {
  test('a skill keeps its name as an alias when aliases are replaced', () => {
    const { content, repo } = setup();
    const r1 = content.createItem({ repositoryId: repo, kind: 'skill', files: skill() });
    const key = { repositoryId: repo, itemId: r1.item.id };
    assert.deepEqual(content.setItemAliases({ ...key, aliases: ['one', 'ONE'] }), ['one', 'pdf-tools']);
    const ref = content.createItem({ repositoryId: repo, kind: 'reference', files: doc('a: 1'), aliases: ['x'] });
    assert.deepEqual(content.setItemAliases({ repositoryId: repo, itemId: ref.item.id, aliases: [] }), []);
  });
});
