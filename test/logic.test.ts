import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notFoundBecauseAlreadyMoved, planTransfer, transferProgress, type TransferStep } from '../src/bungie/actions.js';
import { rememberItemLocation, type GhostItem } from '../src/bungie/profile.js';

function item(overrides: Partial<GhostItem>): GhostItem {
  return {
    itemInstanceId: '111',
    itemHash: 999,
    name: 'Fatebringer',
    itemType: 'Hand Cannon',
    tierType: 'Legendary',
    locked: false,
    equipped: false,
    location: { kind: 'vault' },
    plugHashes: [],
    perkColumns: [],
    classType: 3,
    ...overrides,
  };
}

test('planTransfer: vault→character is a single unvault step', () => {
  const steps = planTransfer(item({ location: { kind: 'vault' } }), 'charA');
  assert.equal(steps.length, 1);
  assert.equal(steps[0].action, 'unvault');
  assert.equal(steps[0].characterId, 'charA');
});

test('planTransfer: char→char routes through the vault (two steps)', () => {
  const steps = planTransfer(item({ location: { kind: 'character', characterId: 'charA' } }), 'charB');
  assert.equal(steps.length, 2);
  assert.equal(steps[0].action, 'vault');
  assert.equal(steps[0].characterId, 'charA');
  assert.equal(steps[1].action, 'unvault');
  assert.equal(steps[1].characterId, 'charB');
});

test('planTransfer: already at destination is a no-op', () => {
  assert.equal(planTransfer(item({ location: { kind: 'vault' } }), 'vault').length, 0);
  assert.equal(
    planTransfer(item({ location: { kind: 'character', characterId: 'charA' } }), 'charA').length,
    0,
  );
});

test('planTransfer: equipped item to vault vaults from its character', () => {
  const steps = planTransfer(item({ location: { kind: 'equipped', characterId: 'charA' } }), 'vault');
  assert.equal(steps.length, 1);
  assert.equal(steps[0].action, 'vault');
});

test('transferProgress: a finished vault pull is not planned again', () => {
  const gun = item({ location: { kind: 'vault' } });
  const first = transferProgress(gun, 'charA', []).next;
  assert.equal(first?.action, 'unvault');
  const again = transferProgress(gun, 'charA', [first as TransferStep]);
  assert.equal(again.next, undefined);
});

test('notFoundBecauseAlreadyMoved ignores 1623 only after that destination was confirmed', () => {
  rememberItemLocation('moved-laureate', { kind: 'character', characterId: 'hunter' });
  assert.equal(
    notFoundBecauseAlreadyMoved(1623, 'moved-laureate', { kind: 'character', characterId: 'hunter' }),
    true,
  );
  assert.equal(
    notFoundBecauseAlreadyMoved(1623, 'moved-laureate', { kind: 'vault' }),
    false,
  );
  assert.equal(
    notFoundBecauseAlreadyMoved(1623, 'never-moved', { kind: 'character', characterId: 'hunter' }),
    false,
  );
  assert.equal(
    notFoundBecauseAlreadyMoved(1642, 'moved-laureate', { kind: 'character', characterId: 'hunter' }),
    false,
  );
});

test('transferProgress: char→char vaults once, then pulls once', () => {
  const gun = item({ location: { kind: 'character', characterId: 'charA' }, equipped: true });
  const vaulted = transferProgress(gun, 'charB', []).next;
  assert.equal(vaulted?.action, 'vault');
  const pulled = transferProgress(gun, 'charB', [vaulted as TransferStep]).next;
  assert.equal(pulled?.action, 'unvault');
  assert.equal(pulled?.characterId, 'charB');
  const done = transferProgress(gun, 'charB', [vaulted as TransferStep, pulled as TransferStep]);
  assert.equal(done.next, undefined);
});
