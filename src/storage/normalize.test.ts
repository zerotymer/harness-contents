import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ValidationError } from './errors.ts';
import {
  foldKey,
  normalizeAlias,
  normalizeFilePath,
  normalizeScriptLang,
  normalizeTag,
  normalizeUuid,
  normalizeVersionTag,
  uniqueNames,
} from './normalize.ts';

const rejects = (fn: () => unknown, code: string) =>
  assert.throws(fn, (e: unknown) => e instanceof ValidationError && e.code === code);

test('UUIDs are lower-cased and validated', () => {
  assert.equal(normalizeUuid(' 0BFE4D92-DF24-4BBE-83A6-27DB47E0C49E '), '0bfe4d92-df24-4bbe-83a6-27db47e0c49e');
  rejects(() => normalizeUuid('not-a-uuid'), 'invalid_uuid');
});

test('aliases: NFC, trimmed, case-insensitive key', () => {
  const decomposed = '\u{1112}\u{1161}\u{11ab} \u{1100}\u{1173}\u{11af}'; // "한 글" in conjoining jamo
  const name = normalizeAlias(`  ${decomposed}  `);
  assert.equal(name.display, '한 글');
  assert.equal(normalizeAlias('Code-Review').key, normalizeAlias('code-review').key);
  assert.equal(foldKey('ABC'), 'abc');
});

test('aliases and tags: allowed characters and length', () => {
  for (const ok of ['코드 리뷰', 'code_review', 'v1.2', 'C++', 'C#', 'a(b)', 'x'.repeat(64)]) {
    assert.doesNotThrow(() => normalizeAlias(ok), ok);
  }
  for (const bad of ['', '   ', 'x'.repeat(65), 'a/b', 'a@b', 'emoji😀', 'tab\tx', 'ü']) {
    rejects(() => normalizeAlias(bad), 'invalid_alias');
  }
  rejects(() => normalizeTag('a/b'), 'invalid_tag');
});

test('version tags forbid spaces, all-digit names and latest', () => {
  assert.equal(normalizeVersionTag('1.2.0').display, '1.2.0');
  assert.equal(normalizeVersionTag('v2').display, 'v2');
  rejects(() => normalizeVersionTag('1 2'), 'invalid_version_tag');
  rejects(() => normalizeVersionTag('7'), 'invalid_version_tag');
  rejects(() => normalizeVersionTag('LATEST'), 'reserved_version_tag');
});

test('file paths: relative, no traversal, case-insensitive key', () => {
  const p = normalizeFilePath('Scripts/Run.js');
  assert.equal(p.display, 'Scripts/Run.js');
  assert.equal(p.key, 'scripts/run.js');
  for (const bad of [
    '',
    '/etc/passwd',
    'C:/x',
    '../a',
    'a/../b',
    'a//b',
    'a/./b',
    'a\\b',
    'a\u{0}b',
    ' a',
    'a/',
    'x'.repeat(256),
  ]) {
    rejects(() => normalizeFilePath(bad), 'invalid_path');
  }
});

test('script languages are lower-cased labels', () => {
  assert.equal(normalizeScriptLang(' JS '), 'js');
  assert.equal(normalizeScriptLang('c++'), 'c++');
  rejects(() => normalizeScriptLang('java script'), 'invalid_script_lang');
  rejects(() => normalizeScriptLang(''), 'invalid_script_lang');
});

test('uniqueNames drops case-insensitive duplicates, keeping the first spelling', () => {
  assert.deepEqual(
    uniqueNames(['Review', 'review', 'Lint'], normalizeTag).map((n) => n.display),
    ['Review', 'Lint'],
  );
});
