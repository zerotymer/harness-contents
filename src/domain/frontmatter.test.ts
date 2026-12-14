import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ValidationError } from '../storage/errors.ts';
import { extractFrontmatter, parseFrontmatter } from './frontmatter.ts';

const code = (c: string) => (e: unknown) => e instanceof ValidationError && e.code === c;
const MAX = 64 * 1024;

describe('frontmatter', () => {
  test('documents without frontmatter have no attributes', () => {
    assert.equal(extractFrontmatter('# Title\n---\n'), null);
    assert.deepEqual(parseFrontmatter('# Title', MAX), { present: false, attributes: {}, tags: [], version: null });
  });

  test('splits fixed attributes from free ones; CRLF, BOM and "..." are accepted', () => {
    const body = '﻿---\r\nname: pdf\r\ntags: [a, B]\r\nversion: 1.10\r\nlevel: 3\r\nmeta: {x: [1, 2]}\r\n...\r\n# Body';
    assert.deepEqual(parseFrontmatter(body, MAX), {
      present: true,
      attributes: { name: 'pdf', level: 3, meta: { x: [1, 2] } },
      tags: ['a', 'B'],
      version: '1.10',
    });
  });

  test('tags may be a single value; version may be a number or empty', () => {
    const fm = parseFrontmatter('---\ntags: solo\nversion: 2\n---\n', MAX);
    assert.deepEqual([fm.tags, fm.version], [['solo'], '2']);
    assert.equal(parseFrontmatter('---\nversion:\n---\n', MAX).version, null);
    assert.deepEqual(parseFrontmatter('---\n---\nbody', MAX).attributes, {});
  });

  test('rejects malformed frontmatter', () => {
    assert.throws(() => parseFrontmatter('---\nname: x\n', MAX), code('invalid_frontmatter'));
    assert.throws(() => parseFrontmatter('---\n- a\n- b\n---\n', MAX), code('invalid_frontmatter'));
    assert.throws(() => parseFrontmatter('---\na: 1\na: 2\n---\n', MAX), code('invalid_frontmatter'));
    assert.throws(() => parseFrontmatter('---\na: [unclosed\n---\n', MAX), code('invalid_frontmatter'));
    assert.throws(() => parseFrontmatter('---\ntags: [[a]]\n---\n', MAX), code('invalid_frontmatter'));
    assert.throws(() => parseFrontmatter('---\nversion: [1]\n---\n', MAX), code('invalid_frontmatter'));
  });

  test('enforces the frontmatter size limit', () => {
    assert.throws(() => parseFrontmatter(`---\nx: ${'a'.repeat(100)}\n---\n`, 50), code('limit_exceeded'));
  });
});
