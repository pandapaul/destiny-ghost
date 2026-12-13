/**
 * Find instanced items the caller hasn't indexed yet. Pure (no network) so the
 * filtering and ordering can be unit-tested.
 *
 * The caller keeps its own list of seen item instance ids (outside this repo).
 * That list is the authority: an item is unindexed iff its id is not in it.
 * DIM tags are NOT consulted — tags can be set by hand, cleared, or predate the
 * index, so "untagged" and "unindexed" don't always agree.
 *
 * Instance ids are int64 decimal strings. Bungie appears to allocate them in
 * increasing order (newer drop = bigger id), but that is not documented, so the
 * optional high-water mark is only a hint for "what's new since last time" and
 * never decides whether an item is unindexed. Ids are compared as BigInt —
 * they exceed Number.MAX_SAFE_INTEGER.
 */

export type ItemKind = 'weapon' | 'armor' | 'all';

const WEAPON_SLOTS = new Set(['Kinetic Weapons', 'Energy Weapons', 'Power Weapons']);
const ARMOR_SLOTS = new Set(['Helmet', 'Gauntlets', 'Chest Armor', 'Leg Armor', 'Class Armor']);

/** Minimal item shape this module needs (a GhostItem satisfies it). */
export interface IndexableItem {
  itemInstanceId?: string;
  itemHash: number;
  name: string;
  slot?: string;
}

export function kindOf(item: Pick<IndexableItem, 'slot'>): 'weapon' | 'armor' | 'other' {
  if (item.slot && WEAPON_SLOTS.has(item.slot)) return 'weapon';
  if (item.slot && ARMOR_SLOTS.has(item.slot)) return 'armor';
  return 'other';
}

/** Parse an int64 instance id; undefined if it isn't a plain non-negative integer string. */
export function parseInstanceId(id: string | undefined): bigint | undefined {
  if (!id || !/^\d+$/.test(id)) return undefined;
  return BigInt(id);
}

/** Newest-first comparator on instance ids (BigInt, never Number). */
export function compareInstanceIdsDesc(a: string, b: string): number {
  const x = parseInstanceId(a) ?? -1n;
  const y = parseInstanceId(b) ?? -1n;
  return x === y ? 0 : x > y ? -1 : 1;
}

export interface UnindexedGroup {
  itemHash: number;
  name: string;
  unindexedCopies: number;
  /** Newest unindexed copy's instance id. */
  newestInstanceId: string;
}

export interface UnindexedResult<T extends IndexableItem> {
  /** Unindexed items of the requested kind, newest first, capped at `limit`. */
  items: Array<T & { aboveHighWaterMark?: boolean }>;
  /** Every unindexed item grouped by itemHash (not capped), most copies first. */
  groups: UnindexedGroup[];
  totals: {
    /** Instanced items of the requested kind in the inventory. */
    inventoryOfKind: number;
    /** Of those, ids found in seenInstanceIds. */
    indexed: number;
    unindexed: number;
    returned: number;
    /** Unindexed items above the high-water mark (only when a mark was given). */
    aboveHighWaterMark?: number;
    /** seenInstanceIds no longer in the inventory (dismantled or otherwise gone). */
    seenButMissing: number;
  };
  /** Largest instance id among ALL instanced items (any kind) — store as the next mark. */
  maxInstanceId?: string;
  /** seenInstanceIds not found in the inventory (capped at `limit`). */
  seenButMissingIds: string[];
}

export function findUnindexed<T extends IndexableItem>(
  inventory: T[],
  opts: { seenInstanceIds: Iterable<string>; highWaterMark?: string; kind?: ItemKind; limit?: number },
): UnindexedResult<T> {
  const kind = opts.kind ?? 'weapon';
  const limit = opts.limit ?? 500;
  const seen = new Set(opts.seenInstanceIds);
  const mark = parseInstanceId(opts.highWaterMark);
  if (opts.highWaterMark !== undefined && mark === undefined) {
    throw new Error(`highWaterMark must be a decimal instance id, got ${JSON.stringify(opts.highWaterMark)}`);
  }

  let max: bigint | undefined;
  const present = new Set<string>();
  const ofKind: T[] = [];
  for (const it of inventory) {
    const id = parseInstanceId(it.itemInstanceId);
    if (id === undefined) continue; // non-instanced (currencies, materials, ...)
    present.add(it.itemInstanceId!);
    if (max === undefined || id > max) max = id;
    if (kind === 'all' || kindOf(it) === kind) ofKind.push(it);
  }

  const unindexed = ofKind
    .filter((it) => !seen.has(it.itemInstanceId!))
    .sort((a, b) => compareInstanceIdsDesc(a.itemInstanceId!, b.itemInstanceId!));

  const byHash = new Map<number, UnindexedGroup>();
  for (const it of unindexed) {
    const g = byHash.get(it.itemHash);
    if (g) g.unindexedCopies++;
    else byHash.set(it.itemHash, { itemHash: it.itemHash, name: it.name, unindexedCopies: 1, newestInstanceId: it.itemInstanceId! });
  }
  const groups = [...byHash.values()].sort(
    (a, b) => b.unindexedCopies - a.unindexedCopies || a.name.localeCompare(b.name) || a.itemHash - b.itemHash,
  );

  const items = unindexed.slice(0, limit).map((it) =>
    mark === undefined ? { ...it } : { ...it, aboveHighWaterMark: parseInstanceId(it.itemInstanceId)! > mark },
  );
  const missing = [...seen].filter((id) => !present.has(id)).sort(compareInstanceIdsDesc);

  return {
    items,
    groups,
    totals: {
      inventoryOfKind: ofKind.length,
      indexed: ofKind.length - unindexed.length,
      unindexed: unindexed.length,
      returned: items.length,
      ...(mark === undefined ? {} : { aboveHighWaterMark: unindexed.filter((it) => parseInstanceId(it.itemInstanceId)! > mark).length }),
      seenButMissing: missing.length,
    },
    maxInstanceId: max?.toString(),
    seenButMissingIds: missing.slice(0, limit),
  };
}
