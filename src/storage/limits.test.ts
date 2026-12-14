import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ValidationError } from './errors.ts';
import { checkRevisionSize, DEFAULT_LIMITS, type Limits, loadLimits } from './limits.ts';

test('defaults follow spec §7-1', () => {
  assert.deepEqual(loadLimits({}), {
    maxFileBytes: 1024 * 1024,
    warnFileBytes: 256 * 1024,
    maxItemBytes: 5 * 1024 * 1024,
    maxFilesPerItem: 100,
    maxFrontmatterBytes: 64 * 1024,
    maxTagsPerItem: 32,
    maxAliasesPerTarget: 16,
    maxRequestBytes: 6 * 1024 * 1024,
  });
});

test('limits can be overridden by environment variables', () => {
  assert.equal(loadLimits({ HCS_MAX_FILE_BYTES: '2048' }).maxFileBytes, 2048);
  assert.throws(() => loadLimits({ HCS_MAX_FILE_BYTES: '0' }));
  assert.throws(() => loadLimits({ HCS_MAX_ITEM_BYTES: '1.5' }));
});

test('checkRevisionSize enforces file, item and count limits (UTF-8 bytes)', () => {
  const small: Limits = { ...DEFAULT_LIMITS, maxFileBytes: 10, warnFileBytes: 4, maxItemBytes: 15, maxFilesPerItem: 2 };
  assert.deepEqual(checkRevisionSize([{ path: 'a', body: 'abc' }], small), []);
  assert.equal(checkRevisionSize([{ path: 'a', body: 'abcde' }], small).length, 1);
  const tooBig = (e: unknown) => e instanceof ValidationError && e.code === 'limit_exceeded';
  assert.throws(() => checkRevisionSize([{ path: 'a', body: '가나다라' }], small), tooBig); // 12 bytes
  assert.throws(
    () =>
      checkRevisionSize(
        [
          { path: 'a', body: '0123456789' },
          { path: 'b', body: '012345' },
        ],
        small,
      ),
    tooBig,
  );
  assert.throws(
    () =>
      checkRevisionSize(
        [
          { path: 'a', body: '' },
          { path: 'b', body: '' },
          { path: 'c', body: '' },
        ],
        small,
      ),
    tooBig,
  );
});
