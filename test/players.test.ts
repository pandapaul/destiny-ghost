import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  entryToPlayer,
  formatBungieName,
  nameMatchScore,
  parseBungieName,
  parseMembershipRef,
  pickCharacter,
  primaryMembership,
  rankNameMatches,
  type PlayerCharacter,
} from '../src/bungie/players.js';

test('parseBungieName splits the #code and leaves bare names alone', () => {
  assert.deepEqual(parseBungieName('Example Player#1234'), { name: 'Example Player', code: 1234 });
  assert.deepEqual(parseBungieName('  Guardian#0042 '), { name: 'Guardian', code: 42 });
  assert.deepEqual(parseBungieName('Just A Name'), { name: 'Just A Name' });
  assert.deepEqual(parseBungieName('#1234'), { name: '#1234' });
});

test('formatBungieName zero-pads the code', () => {
  assert.equal(formatBungieName('Guardian', 42), 'Guardian#0042');
  assert.equal(formatBungieName('Guardian'), 'Guardian');
});

test('nameMatchScore ignores case, spaces, punctuation and #code', () => {
  assert.equal(nameMatchScore('example player', 'Example Player#1234'), 1);
  assert.equal(nameMatchScore('ExamplePlayer', 'Example_Player'), 1);
  assert.ok(nameMatchScore('Example', 'Example Player') > 0.9);
  assert.ok(nameMatchScore('Example Player', 'Unrelated-Name-83') < 0.4);
});

test('rankNameMatches puts the best match first and drops weak ones', () => {
  const players = [
    { name: 'Sample_-Handle', bungie: 'Example Player#1234' },
    { name: 'Example Playr', bungie: 'Other#1' },
    { name: 'Unrelated-Name-83', bungie: 'Unrelated-Name-83#9999' },
  ];
  const ranked = rankNameMatches('Example Player', players, (p) => [p.name, p.bungie]);
  assert.equal(ranked[0].candidate.name, 'Sample_-Handle'); // matches the Bungie name exactly
  assert.equal(ranked[0].score, 1);
  assert.equal(ranked[1].candidate.name, 'Example Playr'); // typo is still a close second
  assert.ok(!ranked.some((r) => r.candidate.name === 'Unrelated-Name-83'));
});

test('primaryMembership follows cross save and falls back to the first card', () => {
  const card = (membershipType: number, crossSaveOverride = 0) => ({ membershipType, membershipId: String(membershipType), crossSaveOverride }) as any;
  assert.equal(primaryMembership([card(1, 3), card(3, 3)])?.membershipType, 3);
  // The override points at a platform that isn't listed, so the first card wins.
  assert.equal(primaryMembership([card(1, 3), card(2)])?.membershipType, 1);
  assert.equal(primaryMembership([card(2)])?.membershipType, 2);
  assert.equal(primaryMembership([]), undefined);
});

test('parseMembershipRef accepts type:id only', () => {
  assert.deepEqual(parseMembershipRef('2:4611686018400000001'), { membershipType: 2, membershipId: '4611686018400000001' });
  assert.equal(parseMembershipRef('Name#1234'), undefined);
  assert.equal(parseMembershipRef('3:1'), undefined);
});

test('pickCharacter takes the requested character, else the most recently played', () => {
  const chars: PlayerCharacter[] = [
    { characterId: 'a', className: 'Titan', light: 500, lastPlayed: '2026-12-01T00:00:00Z' },
    { characterId: 'b', className: 'Hunter', light: 550, lastPlayed: '2026-12-12T00:00:00Z' },
  ];
  assert.equal(pickCharacter(chars).characterId, 'b');
  assert.equal(pickCharacter(chars, 'a').characterId, 'a');
  assert.throws(() => pickCharacter(chars, 'zzz'), /not found/);
  assert.throws(() => pickCharacter([]), /no characters/);
});

test('entryToPlayer reads names, team, K/D/A and sorts weapon kills by name', () => {
  const stat = (value: number, displayValue = String(value)) => ({ statId: 's', basic: { value, displayValue } });
  const entry: any = {
    characterId: 'c1',
    standing: 0,
    score: stat(46),
    player: {
      destinyUserInfo: {
        membershipType: 2,
        membershipId: '99',
        displayName: 'Sample_-Handle',
        bungieGlobalDisplayName: 'Example Player',
        bungieGlobalDisplayNameCode: 1234,
      },
      characterClass: 'Hunter',
      lightLevel: 550,
    },
    values: { kills: stat(27), deaths: stat(12), assists: stat(2), team: stat(19, ''), standing: stat(0, 'Victory') },
    extended: {
      weapons: [
        { referenceId: 2, values: { uniqueWeaponKills: stat(4), uniqueWeaponPrecisionKills: stat(4) } },
        { referenceId: 1, values: { uniqueWeaponKills: stat(15), uniqueWeaponPrecisionKills: stat(12) } },
      ],
    },
  };
  const names: Record<number, string> = { 1: 'The Summoner', 2: 'Eye of Sol' };
  const p = entryToPlayer(entry, '99', (h) => names[h]);
  assert.equal(p.bungieName, 'Example Player#1234');
  assert.equal(p.name, 'Sample_-Handle');
  assert.equal(p.team, 'Team 19');
  assert.deepEqual([p.kills, p.deaths, p.assists], [27, 12, 2]);
  assert.equal(p.isYou, true);
  assert.deepEqual(p.weapons, [
    { name: 'The Summoner', kills: 15, precisionKills: 12 },
    { name: 'Eye of Sol', kills: 4, precisionKills: 4 },
  ]);
});
