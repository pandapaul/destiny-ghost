import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weaponMasterworkFromSockets } from '../src/bungie/profile.js';

/** Y2 weapon masterwork socket type (same constant as profile.ts). */
const MW_SOCKET = 2218962841;
const OTHER_SOCKET = 1282012138; // kill tracker / etc.

const PLUGS: Record<
  number,
  { name?: string; investmentStats?: Array<{ statTypeHash: number; value: number }> }
> = {
  // Live Triple Laureate example: Tier 1 Stability
  1590375901: {
    name: 'Tier 1: Stability',
    investmentStats: [{ statTypeHash: 155624089, value: 1 }],
  },
  // Fully masterworked Range
  1001: {
    name: 'Masterwork',
    investmentStats: [{ statTypeHash: 1240592695, value: 10 }],
  },
  // Name-only fallback (no investmentStats)
  1002: {
    name: 'Tier 7: Handling',
    investmentStats: [],
  },
  // Kill tracker — should be ignored (wrong socket type)
  2302094943: {
    name: 'Kill Tracker',
    investmentStats: [],
  },
};

const STATS: Record<number, string> = {
  155624089: 'Stability',
  1240592695: 'Range',
  943549884: 'Handling',
};

const resolvePlug = (h: number) => PLUGS[h];
const resolveStat = (h: number) => STATS[h];

test('weaponMasterworkFromSockets reads Tier N + investmentStats from the Y2 MW socket', () => {
  const entries = [{ socketTypeHash: 1 }, { socketTypeHash: MW_SOCKET }, { socketTypeHash: OTHER_SOCKET }];
  const live = [{ plugHash: 99 }, { plugHash: 1590375901 }, { plugHash: 2302094943 }];
  const mw = weaponMasterworkFromSockets(entries, live, resolvePlug, resolveStat);
  assert.deepEqual(mw, { stat: 'Stability', tier: 1 });
});

test('weaponMasterworkFromSockets uses investment value for a fully masterworked plug', () => {
  const entries = [{ socketTypeHash: MW_SOCKET }];
  const live = [{ plugHash: 1001 }];
  const mw = weaponMasterworkFromSockets(entries, live, resolvePlug, resolveStat);
  assert.deepEqual(mw, { stat: 'Range', tier: 10 });
});

test('weaponMasterworkFromSockets parses Tier N: Stat from the plug name when investment is empty', () => {
  const entries = [{ socketTypeHash: MW_SOCKET }];
  const live = [{ plugHash: 1002 }];
  const mw = weaponMasterworkFromSockets(entries, live, resolvePlug, resolveStat);
  assert.deepEqual(mw, { stat: 'Handling', tier: 7 });
});

test('weaponMasterworkFromSockets returns undefined when there is no MW socket', () => {
  const mw = weaponMasterworkFromSockets(
    [{ socketTypeHash: OTHER_SOCKET }],
    [{ plugHash: 2302094943 }],
    resolvePlug,
    resolveStat,
  );
  assert.equal(mw, undefined);
});

test('weaponMasterworkFromSockets returns undefined when the MW socket has no plug', () => {
  const mw = weaponMasterworkFromSockets([{ socketTypeHash: MW_SOCKET }], [{}], resolvePlug, resolveStat);
  assert.equal(mw, undefined);
});
