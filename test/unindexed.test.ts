import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareInstanceIdsDesc, findUnindexed, kindOf, type IndexableItem } from '../src/scoring/unindexed.js';

function item(id: string | undefined, name: string, slot = 'Energy Weapons', itemHash = name.length): IndexableItem {
  return { itemInstanceId: id, itemHash, name, slot };
}

// Synthetic int64-sized ids, beyond Number.MAX_SAFE_INTEGER, that differ only past double precision.
const OLD = '1000000000000000001';
const MID = '2000000000000000001';
const NEW = '2000000000000000002';

test('ids are compared as BigInt, not Number (precision-safe)', () => {
  assert.equal(Number(MID), Number(NEW)); // the trap
  assert.ok(compareInstanceIdsDesc(NEW, MID) < 0);
  assert.ok(compareInstanceIdsDesc(MID, NEW) > 0);
  assert.equal(compareInstanceIdsDesc(MID, MID), 0);
  // Length differences must not be compared lexically.
  assert.ok(compareInstanceIdsDesc('100', '99') < 0);
});

test('seen list is the authority: drops seen ids, returns the rest newest-first', () => {
  const inv = [item(OLD, 'Gun A'), item(NEW, 'Gun B'), item(MID, 'Gun C')];
  const r = findUnindexed(inv, { seenInstanceIds: [MID] });
  assert.deepEqual(r.items.map((i) => i.itemInstanceId), [NEW, OLD]);
  assert.equal(r.totals.unindexed, 2);
  assert.equal(r.totals.indexed, 1);
  assert.equal(r.items[0].aboveHighWaterMark, undefined);
});

test('high-water mark only labels items; old unseen items are still returned', () => {
  const inv = [item(OLD, 'Gun A'), item(NEW, 'Gun B')];
  const r = findUnindexed(inv, { seenInstanceIds: [], highWaterMark: MID });
  assert.deepEqual(
    r.items.map((i) => [i.itemInstanceId, i.aboveHighWaterMark]),
    [[NEW, true], [OLD, false]],
  );
  assert.equal(r.totals.aboveHighWaterMark, 1);
});

test('rejects a non-numeric high-water mark', () => {
  assert.throws(() => findUnindexed([], { seenInstanceIds: [], highWaterMark: '12abc' }));
});

test('kind filter: weapon by default, armor, all; non-instanced items are ignored', () => {
  const inv = [
    item('10', 'Gun', 'Kinetic Weapons'),
    item('11', 'Rocket', 'Power Weapons'),
    item('12', 'Helm', 'Helmet'),
    item('13', 'Cloak', 'Class Armor'),
    item('14', 'Shell', 'Ghost'),
    item(undefined, 'Glimmer', 'Consumables'),
  ];
  assert.deepEqual(findUnindexed(inv, { seenInstanceIds: [] }).items.map((i) => i.name), ['Rocket', 'Gun']);
  assert.deepEqual(findUnindexed(inv, { seenInstanceIds: [], kind: 'armor' }).items.map((i) => i.name), ['Cloak', 'Helm']);
  assert.equal(findUnindexed(inv, { seenInstanceIds: [], kind: 'all' }).items.length, 5);
  assert.equal(kindOf({ slot: undefined }), 'other');
});

test('maxInstanceId spans every instanced item, regardless of kind or seen state', () => {
  const inv = [item(MID, 'Gun', 'Energy Weapons'), item(NEW, 'Helm', 'Helmet')];
  const r = findUnindexed(inv, { seenInstanceIds: [MID] });
  assert.equal(r.maxInstanceId, NEW);
  assert.equal(r.items.length, 0);
  assert.equal(findUnindexed([], { seenInstanceIds: [] }).maxInstanceId, undefined);
});

test('groups count every unindexed copy by itemHash even past the limit', () => {
  const inv = [
    item('1', 'Scout', 'Energy Weapons', 7),
    item('2', 'Scout', 'Energy Weapons', 7),
    item('3', 'Scout', 'Energy Weapons', 7),
    item('4', 'Bow', 'Kinetic Weapons', 9),
  ];
  const r = findUnindexed(inv, { seenInstanceIds: [], limit: 2 });
  assert.deepEqual(r.items.map((i) => i.itemInstanceId), ['4', '3']);
  assert.equal(r.totals.returned, 2);
  assert.equal(r.totals.unindexed, 4);
  assert.deepEqual(
    r.groups.map((g) => [g.name, g.unindexedCopies, g.newestInstanceId]),
    [['Scout', 3, '3'], ['Bow', 1, '4']],
  );
});

test('reports seen ids that are no longer in the inventory', () => {
  const r = findUnindexed([item('5', 'Gun')], { seenInstanceIds: ['5', '3', '40'] });
  assert.deepEqual(r.seenButMissingIds, ['40', '3']);
  assert.equal(r.totals.seenButMissing, 2);
});
