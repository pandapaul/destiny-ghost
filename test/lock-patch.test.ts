import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyLocationPatch,
  applyLockPatch,
  reconcileProfileLag,
  type GhostInventory,
  type GhostItem,
  type LocationMemory,
} from '../src/bungie/profile.js';

function item(id: string, locked: boolean): GhostItem {
  return {
    itemInstanceId: id,
    itemHash: 1,
    name: 'Voltaic Shade',
    itemType: 'Scout Rifle',
    tierType: 'Legendary',
    locked,
    equipped: false,
    location: { kind: 'vault' },
    plugHashes: [],
    perkColumns: [],
    classType: 3,
  };
}

function inv(...items: GhostItem[]): GhostInventory {
  return {
    membership: { membershipType: 3, membershipId: '1', displayName: 'Guardian' },
    characters: [],
    items,
    fetchedAt: 0,
  };
}

test('applyLockPatch flips the cached lock state in place', () => {
  // Reproduces the Voltaic bug: a just-locked item read back from the cached
  // snapshot must reflect the new lock state, not the stale pre-lock value.
  const snapshot = inv(item('A', false), item('B', false));
  const ok = applyLockPatch(snapshot, 'A', true);
  assert.equal(ok, true);
  assert.equal(snapshot.items.find((i) => i.itemInstanceId === 'A')!.locked, true, 'A now reads locked');
  assert.equal(snapshot.items.find((i) => i.itemInstanceId === 'B')!.locked, false, 'B untouched');
});

test('applyLockPatch can also unlock', () => {
  const snapshot = inv(item('A', true));
  applyLockPatch(snapshot, 'A', false);
  assert.equal(snapshot.items[0].locked, false);
});

test('applyLockPatch returns false for an unknown item', () => {
  const snapshot = inv(item('A', false));
  assert.equal(applyLockPatch(snapshot, 'MISSING', true), false);
});

test('applyLocationPatch records a vault pull and clears equipped', () => {
  const snapshot = inv(item('A', true));
  snapshot.items[0].equipped = true;
  snapshot.items[0].location = { kind: 'equipped', characterId: 'charA' };
  const ok = applyLocationPatch(snapshot, 'A', { kind: 'character', characterId: 'hunter' });
  assert.equal(ok, true);
  assert.deepEqual(snapshot.items[0].location, { kind: 'character', characterId: 'hunter' });
  assert.equal(snapshot.items[0].equipped, false);
});

test('applyLocationPatch returns false for an unknown item', () => {
  const snapshot = inv(item('A', false));
  assert.equal(applyLocationPatch(snapshot, 'MISSING', { kind: 'vault' }), false);
});

test('reconcileProfileLag keeps a confirmed move over a stale vault read', () => {
  const snapshot = inv(item('A', false));
  const memories = new Map<string, LocationMemory>([
    ['A', { location: { kind: 'character', characterId: 'hunter' }, at: 1_000 }],
  ]);
  reconcileProfileLag(snapshot, memories, 1_000 + 30_000);
  assert.deepEqual(snapshot.items[0].location, { kind: 'character', characterId: 'hunter' });
  assert.equal(snapshot.items[0].equipped, false);
});

test('reconcileProfileLag drops a memory older than the profile lag', () => {
  const snapshot = inv(item('A', false));
  const memories = new Map<string, LocationMemory>([
    ['A', { location: { kind: 'character', characterId: 'hunter' }, at: 0 }],
  ]);
  reconcileProfileLag(snapshot, memories, 60_001);
  assert.deepEqual(snapshot.items[0].location, { kind: 'vault' });
  assert.equal(memories.has('A'), false);
});
