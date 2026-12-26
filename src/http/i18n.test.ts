// The web UI's Korean dictionary (web/ko.js) must cover exactly the texts the UI uses and every API error code.
import assert from 'node:assert/strict';
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WEB_DIR } from './web.ts';

type Dict = Record<string, string>;
type I18n = {
  pickLang(stored: string | null, preferred?: string[]): string;
  translate(lang: string, text: string, vars?: Record<string, unknown>): string;
  translateError(lang: string, code: string | undefined, detail?: string): string | undefined;
};
const load = (name: string) => import(new URL(`../../web/${name}`, import.meta.url).href);
const { ko, koErrors } = (await load('ko.js')) as { ko: Dict; koErrors: Dict };
const { pickLang, translate, translateError } = (await load('i18n.js')) as I18n;

const uiSource = readdirSync(WEB_DIR)
  .filter((f) => f.endsWith('.js') && f !== 'i18n.js' && f !== 'ko.js')
  .map((f) => readFileSync(join(WEB_DIR, f), 'utf8'))
  .join('\n');

describe('web UI language', () => {
  test('every t() call has a literal text, and the dictionary has exactly those texts', () => {
    const calls = [...uiSource.matchAll(/(?<![\w.$])t\(/g)].length;
    const used = [...uiSource.matchAll(/(?<![\w.$])t\(\s*'([^'\\\n]+)'/g)].map((m) => m[1] as string);
    assert.equal(used.length, calls, 'a t() call without a plain string literal');
    assert.deepEqual([...new Set(used)].sort(), Object.keys(ko).sort());
  });

  test('translations keep the placeholders', () => {
    const names = (text: string) => [...text.matchAll(/\{\w+\}/g)].map((m) => m[0]).sort();
    for (const [en, text] of Object.entries(ko)) assert.deepEqual(names(text), names(en), en);
  });

  test('every API error code has a Korean text', () => {
    const src = fileURLToPath(new URL('..', import.meta.url));
    const codes = new Set(['internal_error']);
    for (const file of globSync('**/*.ts', { cwd: src })) {
      if (file.endsWith('.test.ts')) continue;
      for (const m of readFileSync(join(src, file), 'utf8').matchAll(/ValidationError\(\s*'([a-z_]+)'/g)) {
        codes.add(m[1] as string);
      }
    }
    assert.ok(codes.size > 20, `found ${codes.size} codes`);
    // Explained by dom.js itself, in both languages.
    for (const code of ['not_found', 'precondition_failed', 'precondition_required']) codes.delete(code);
    assert.deepEqual([...codes].sort(), Object.keys(koErrors).sort());
  });

  test('the stored choice wins, then the browser languages in order, then English', () => {
    assert.equal(pickLang('en', ['ko-KR']), 'en');
    assert.equal(pickLang(null, ['ko-KR', 'en-US']), 'ko');
    assert.equal(pickLang(null, ['fr-FR', 'ko', 'en']), 'ko');
    assert.equal(pickLang(null, ['en-GB', 'ko']), 'en');
    assert.equal(pickLang('xx', ['fr']), 'en');
  });

  test('placeholders are filled once, and unknown texts fall back to English', () => {
    assert.equal(translate('ko', 'Remove {path}?', { path: '{path}$&' }), '{path}$& 파일을 제거할까요?');
    assert.equal(translate('en', 'Remove {path}?', { path: 'a.md' }), 'Remove a.md?');
    assert.equal(translate('ko', 'not in the dictionary'), 'not in the dictionary');
  });

  test('errors are translated by code and keep the server detail', () => {
    assert.equal(translateError('ko', 'invalid_path', 'bad'), '파일 경로가 올바르지 않습니다. (bad)');
    assert.equal(translateError('ko', 'internal_error', 'internal_error'), '서버 오류가 발생했습니다.');
    assert.equal(translateError('en', 'invalid_path', 'bad'), undefined);
    assert.equal(translateError('ko', undefined, 'bad'), undefined);
  });
});
