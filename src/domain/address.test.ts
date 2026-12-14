import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ValidationError } from '../storage/errors.ts';
import { ADDRESS_PATTERN, formatAddress, parseAddress, parseRef } from './address.ts';
import { etagOf, ifMatchSatisfied, ifNoneMatchHit } from './etag.ts';

const code = (c: string) => (e: unknown) => e instanceof ValidationError && e.code === c;
const REPO = '0b9e3ad9-509f-482b-a32b-9128db358166';
const ITEM = '17a5f632-a204-40d8-b4fa-680fa5a5a2af';

describe('addresses', () => {
  test('no @ means latest; UUIDs are lower-cased', () => {
    assert.deepEqual(parseAddress(`${REPO.toUpperCase()}/${ITEM}`), {
      repositoryId: REPO,
      itemId: ITEM,
      ref: { kind: 'latest' },
    });
    assert.deepEqual(parseAddress(`${REPO}/${ITEM}@LATEST`).ref, { kind: 'latest' });
  });

  test('digits select a revision; anything else a version tag', () => {
    assert.deepEqual(parseAddress(`${REPO}/${ITEM}@7`).ref, { kind: 'rev', rev: 7 });
    assert.deepEqual(parseAddress(`${REPO}/${ITEM}@1.2.0`).ref, { kind: 'tag', name: '1.2.0' });
    assert.deepEqual(parseRef('v2-베타'), { kind: 'tag', name: 'v2-베타' });
  });

  test('rejects malformed addresses and refs', () => {
    for (const bad of [
      `${REPO}`,
      `${REPO}/${ITEM}@`,
      `${REPO}/not-a-uuid`,
      `${REPO}/${ITEM}/x`,
      `${REPO}/${ITEM}@a@b`,
    ]) {
      assert.throws(
        () => parseAddress(bad),
        (e: unknown) => e instanceof ValidationError,
        bad,
      );
    }
    assert.throws(() => parseRef('0'), code('invalid_ref'));
    assert.throws(() => parseRef('has space'), code('invalid_ref'));
    assert.throws(() => parseRef('a/b'), code('invalid_ref'));
  });

  test('formatting round-trips and the pattern agrees', () => {
    const re = new RegExp(ADDRESS_PATTERN);
    for (const address of [
      formatAddress(REPO, ITEM),
      formatAddress(REPO, ITEM, 3),
      formatAddress(REPO, ITEM, { kind: 'tag', name: '1.2.0' }),
    ]) {
      assert.ok(re.test(address), address);
      assert.equal(formatAddress(REPO, ITEM, parseAddress(address).ref), address);
    }
    assert.equal(formatAddress(REPO, ITEM, { kind: 'latest' }), `${REPO}/${ITEM}`);
    assert.ok(!re.test(`${REPO}/${ITEM}@`));
  });
});

describe('etags', () => {
  const etag = etagOf(ITEM, 3);

  test('If-Match is strong and never accepts *', () => {
    assert.ok(ifMatchSatisfied(etag, etag));
    assert.ok(ifMatchSatisfied(`"x", ${etag}`, etag));
    assert.ok(!ifMatchSatisfied(`W/${etag}`, etag));
    assert.ok(!ifMatchSatisfied('*', etag));
    assert.ok(!ifMatchSatisfied(etagOf(ITEM, 2), etag));
  });

  test('If-None-Match is weak and accepts *', () => {
    assert.ok(ifNoneMatchHit(`W/${etag}`, etag));
    assert.ok(ifNoneMatchHit('*', etag));
    assert.ok(!ifNoneMatchHit(etagOf(ITEM, 4), etag));
  });
});
