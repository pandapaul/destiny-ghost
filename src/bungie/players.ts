import {
  DestinyComponentType,
  getActivityHistory,
  getDestinyEntityDefinition,
  getPostGameCarnageReport,
  getProfile,
  searchDestinyPlayerByBungieName,
  type DestinyPostGameCarnageReportData,
  type DestinyPostGameCarnageReportEntry,
  type DestinyProfileResponse,
} from 'bungie-api-ts/destiny2';
import { searchByGlobalNamePost, type UserInfoCard } from 'bungie-api-ts/user';
import { authedHttp, BungieError } from './client.js';
import {
  bucketDef,
  damageTypeDef,
  ensureManifest,
  itemDef,
  itemName,
  statDef,
} from './manifest.js';
import {
  columnsFromSockets,
  resolveMembership,
  weaponMasterworkFromSockets,
  WEAPON_PERKS_CATEGORY,
  armorStatsFromComponent,
  type ArmorStats,
  type DestinyMembership,
  type WeaponMasterwork,
} from './profile.js';

/**
 * Read-only "look at other players" support: player lookup, another player's
 * equipped loadout, and the signed-in player's recent match (post-game carnage report). Reuses
 * the same Bungie client, manifest, and perk/masterwork decoding that the
 * inventory tools use. Nothing here writes to the game.
 */

// ───────────────────────────── name handling ─────────────────────────────

export interface ParsedBungieName {
  name: string;
  /** The four-digit Bungie name code after the "#", if given. */
  code?: number;
}

/** Split "Name#1234" into name + code. A bare name has no code. */
export function parseBungieName(input: string): ParsedBungieName {
  const trimmed = input.trim();
  const m = trimmed.match(/^(.*)#(\d{1,4})$/);
  if (m && m[1].trim()) return { name: m[1].trim(), code: Number(m[2]) };
  return { name: trimmed };
}

/** Format a Bungie global name with its zero-padded code, e.g. "Name#0042". */
export function formatBungieName(name: string, code?: number): string {
  if (!code && code !== 0) return name;
  return name + '#' + String(code).padStart(4, '0');
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, '');

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)] as number[]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

/**
 * Score how well a candidate player name matches what the user typed, 0..1.
 * Ignores case, spaces, punctuation and the "#code" suffix. 1 = identical,
 * ~0.9 = one contains the other, otherwise an edit-distance similarity.
 */
export function nameMatchScore(query: string, candidate: string): number {
  const q = norm(parseBungieName(query).name);
  const c = norm(parseBungieName(candidate).name);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.startsWith(q) || q.startsWith(c)) return 0.92;
  if (c.includes(q) || q.includes(c)) return 0.88;
  return Math.max(0, 1 - editDistance(q, c) / Math.max(q.length, c.length));
}

/** Rank candidates by nameMatchScore (best first), dropping anything below minScore. */
export function rankNameMatches<T>(
  query: string,
  candidates: T[],
  names: (c: T) => string[],
  minScore = 0.5,
): Array<{ candidate: T; score: number }> {
  return candidates
    .map((candidate) => ({ candidate, score: Math.max(0, ...names(candidate).map((n) => nameMatchScore(query, n))) }))
    .filter((r) => r.score >= minScore)
    .sort((a, b) => b.score - a.score);
}

// ─────────────────────────────── find_player ──────────────────────────────

export interface PlayerRef {
  membershipType: number;
  membershipId: string;
}

export interface PlayerCharacter {
  characterId: string;
  className: string;
  light: number;
  lastPlayed?: string;
}

export interface FoundPlayer extends PlayerRef {
  bungieName: string;
  displayName: string;
  platformsPlayed: number[];
  characters?: PlayerCharacter[];
  charactersError?: string;
}

const CLASS_NAMES = ['Titan', 'Hunter', 'Warlock'];

/**
 * A Bungie account can list several platform memberships. With cross save,
 * crossSaveOverride names the one that holds the real data; use it. Otherwise
 * the card's own platform is the one to read.
 */
export function primaryMembership(cards: UserInfoCard[]): UserInfoCard | undefined {
  if (!cards.length) return undefined;
  const override = cards.find((c) => c.crossSaveOverride && c.crossSaveOverride === c.membershipType);
  if (override) return override;
  const overridden = cards.find((c) => c.crossSaveOverride);
  if (overridden) {
    const target = cards.find((c) => c.membershipType === overridden.crossSaveOverride);
    if (target) return target;
  }
  return cards[0];
}

function cardToPlayer(card: UserInfoCard, all: UserInfoCard[]): FoundPlayer {
  const display = card.bungieGlobalDisplayName || card.displayName;
  return {
    membershipType: card.membershipType,
    membershipId: card.membershipId,
    bungieName: formatBungieName(display, card.bungieGlobalDisplayNameCode),
    displayName: card.displayName,
    platformsPlayed: all.map((c) => c.membershipType),
  };
}

/** Public character list for a player (needs no private components). */
export async function listCharacters(ref: PlayerRef): Promise<PlayerCharacter[]> {
  const res = (
    await getProfile(authedHttp, {
      destinyMembershipId: ref.membershipId,
      membershipType: ref.membershipType,
      components: [DestinyComponentType.Characters],
    })
  ).Response;
  return charactersFrom(res);
}

function charactersFrom(res: DestinyProfileResponse): PlayerCharacter[] {
  return Object.values(res.characters?.data ?? {})
    .map((c) => ({
      characterId: c.characterId,
      className: CLASS_NAMES[c.classType] ?? 'Guardian',
      light: c.light,
      lastPlayed: c.dateLastPlayed,
    }))
    .sort((a, b) => (b.lastPlayed ?? '').localeCompare(a.lastPlayed ?? ''));
}

/** Pure: "type:id" (e.g. "3:4611686018400000000") membership reference. */
export function parseMembershipRef(input: string): PlayerRef | undefined {
  const m = input.trim().match(/^(\d{1,2}):(\d{10,20})$/);
  return m ? { membershipType: Number(m[1]), membershipId: m[2] } : undefined;
}

/**
 * Resolve a Bungie name to Destiny players. "Name#1234" is an exact lookup;
 * a bare name searches Bungie's global-name index (prefix match) and may
 * return several players.
 */
export async function findPlayers(query: string, opts: { withCharacters?: boolean; maxResults?: number } = {}): Promise<FoundPlayer[]> {
  const max = opts.maxResults ?? 8;
  const parsed = parseBungieName(query);
  let players: FoundPlayer[] = [];

  if (parsed.code !== undefined) {
    const cards = (
      await searchDestinyPlayerByBungieName(authedHttp, { membershipType: -1 }, { displayName: parsed.name, displayNameCode: parsed.code })
    ).Response;
    const best = primaryMembership(cards);
    if (best) players = [cardToPlayer(best, cards)];
  } else {
    const res = (await searchByGlobalNamePost(authedHttp, { page: 0 }, { displayNamePrefix: parsed.name })).Response;
    for (const r of res.searchResults ?? []) {
      const best = primaryMembership(r.destinyMemberships ?? []);
      if (!best) continue;
      const p = cardToPlayer(best, r.destinyMemberships);
      p.bungieName = formatBungieName(r.bungieGlobalDisplayName || p.displayName, r.bungieGlobalDisplayNameCode);
      players.push(p);
    }
    players = rankNameMatches(parsed.name, players, (p) => [p.bungieName, p.displayName], 0).map((r) => r.candidate);
  }

  players = players.slice(0, max);
  if (opts.withCharacters ?? true) {
    await Promise.all(
      players.map(async (p) => {
        try {
          p.characters = await listCharacters(p);
        } catch (e) {
          p.charactersError = describeBungieError(e);
        }
      }),
    );
  }
  return players;
}

/** Resolve the tool's "player" argument ("type:id", "Name#1234" or a bare name) to exactly one player. */
export async function resolvePlayer(player: string): Promise<PlayerRef & { bungieName?: string }> {
  const ref = parseMembershipRef(player);
  if (ref) return ref;
  const found = await findPlayers(player, { withCharacters: false });
  if (!found.length) throw new Error('No Destiny player found for "' + player + '". Try the full Bungie name with the #code.');
  const exact = found.filter((p) => norm(parseBungieName(p.bungieName).name) === norm(parseBungieName(player).name));
  if (exact.length === 1) return exact[0];
  if (found.length === 1 && nameMatchScore(player, found[0].bungieName) >= 0.8) return found[0];
  throw new Error(
    'More than one player matches "' + player + '": ' +
      found.map((p) => p.bungieName + ' (' + p.membershipType + ':' + p.membershipId + ')').join('; ') +
      '. Call again with the full Bungie name including #code, or the type:id.',
  );
}

export function describeBungieError(e: unknown): string {
  if (e instanceof BungieError) {
    if (e.errorCode === 1601) return 'Bungie has no Destiny account for that player (DestinyAccountNotFound).';
    if (e.errorCode === 1665) return 'That player has hidden their profile (privacy settings).';
    return e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

// ───────────────────────────── get_player_loadout ─────────────────────────

const BUCKETS = {
  kinetic: 1498876634,
  energy: 2465295065,
  power: 953998645,
  helmet: 3448274439,
  gauntlets: 3551918588,
  chest: 14239492,
  legs: 20886954,
  classItem: 1585787867,
  subclass: 3284755031,
} as const;

export interface DecodedWeapon {
  slot: string;
  name: string;
  type: string;
  element?: string;
  power?: number;
  masterwork?: WeaponMasterwork;
  /** Perk columns in socket order (barrel, magazine, traits, origin). Only the equipped perk per column is visible on other players. */
  perks: string[];
  intrinsic?: string;
}

export interface DecodedArmor {
  slot: string;
  name: string;
  exotic: boolean;
  power?: number;
  stats?: ArmorStats;
  energyCapacity?: number;
  gearTier?: number;
  mods: string[];
}

export interface DecodedSubclass {
  name: string;
  element?: string;
  super?: string;
  aspects: string[];
  fragments: string[];
  abilities: string[];
  other: string[];
}

export interface PlayerLoadout {
  player: PlayerRef & { name?: string };
  character: PlayerCharacter;
  otherCharacters: PlayerCharacter[];
  weapons: DecodedWeapon[];
  armor: DecodedArmor[];
  subclass?: DecodedSubclass;
  /** Weapons equipped on the player's OTHER characters (a weapon missing from the main character may be on one of these). */
  otherCharacterWeapons: Array<{ character: PlayerCharacter; weapons: DecodedWeapon[] }>;
  notes: string[];
}

const slotLabel = (bucketHash: number, def: any): string =>
  (Object.entries(BUCKETS).find(([, h]) => h === bucketHash)?.[0] ?? bucketDef(bucketHash)?.displayProperties?.name ?? def?.itemTypeDisplayName ?? 'unknown');

const isEmptyPlug = (name: string) => !name || /^(empty|default|no )/i.test(name) || /socket$/i.test(name);

/**
 * Decode one equipped item's sockets. Mirrors inspect_rolls for weapons: perk
 * columns come from the WEAPON PERKS socket category via columnsFromSockets,
 * masterwork via weaponMasterworkFromSockets. Other players only expose the
 * perk that is currently selected in each column, not the swap options.
 */
export function decodeEquipped(
  raw: { itemHash: number; itemInstanceId?: string; bucketHash: number },
  comps: {
    instance?: any;
    sockets?: Array<{ plugHash?: number; isEnabled?: boolean; isVisible?: boolean }>;
    stats?: { stats?: Record<number, { statHash: number; value: number }> };
  },
): { kind: 'weapon'; item: DecodedWeapon } | { kind: 'armor'; item: DecodedArmor } | { kind: 'subclass'; item: DecodedSubclass } | undefined {
  const def = itemDef(raw.itemHash);
  if (!def) return undefined;
  const socketList = comps.sockets ?? [];
  const label = slotLabel(raw.bucketHash, def);
  const plugName = (hash?: number) => (hash ? itemName(hash) : '');
  const enabledPlugs = socketList.filter((s) => s.plugHash && s.isEnabled !== false).map((s) => s.plugHash as number);

  if (raw.bucketHash === BUCKETS.subclass) {
    const out: DecodedSubclass = { name: def.displayProperties?.name ?? 'Subclass', aspects: [], fragments: [], abilities: [], other: [] };
    const dmg = comps.instance?.damageTypeHash ?? def.defaultDamageTypeHash;
    out.element = dmg ? damageTypeDef(dmg)?.displayProperties?.name : undefined;
    for (const h of enabledPlugs) {
      const pd = itemDef(h);
      const name = pd?.displayProperties?.name ?? '';
      if (isEmptyPlug(name)) continue;
      const cat: string = pd?.plug?.plugCategoryIdentifier ?? '';
      if (/\.supers$/.test(cat)) out.super = name;
      else if (/\.aspects$/.test(cat)) out.aspects.push(name);
      else if (/\.fragments$/.test(cat)) out.fragments.push(name);
      else if (/(class_abilities|melee|grenades|movement|\.abilities)/.test(cat)) out.abilities.push(name);
      else out.other.push(name);
    }
    return { kind: 'subclass', item: out };
  }

  const isWeapon = raw.bucketHash === BUCKETS.kinetic || raw.bucketHash === BUCKETS.energy || raw.bucketHash === BUCKETS.power;
  if (isWeapon) {
    const perkCat = (def.sockets?.socketCategories ?? []).find((c: any) => c.socketCategoryHash === WEAPON_PERKS_CATEGORY);
    const indexes: number[] = perkCat?.socketIndexes ?? [];
    const selected: Record<number, number | undefined> = {};
    for (const i of indexes) selected[i] = socketList[i]?.plugHash;
    const columns = columnsFromSockets(indexes, selected, {}, itemName);
    const perks = columns.map((c) => c.selected).filter((n): n is string => !!n && !isEmptyPlug(n));
    const mw = weaponMasterworkFromSockets(
      def.sockets?.socketEntries ?? [],
      socketList,
      (hash) => {
        const plug = itemDef(hash);
        if (!plug) return undefined;
        return { name: plug.displayProperties?.name, investmentStats: plug.investmentStats };
      },
      (statHash) => statDef(statHash)?.displayProperties?.name as string | undefined,
    );
    const intrinsicCat = (def.sockets?.socketCategories ?? []).find((c: any) => c.socketCategoryHash === 3956125808);
    const intrinsicIdx: number | undefined = intrinsicCat?.socketIndexes?.[0];
    const intrinsic = intrinsicIdx !== undefined ? plugName(socketList[intrinsicIdx]?.plugHash) : undefined;
    const dmg = comps.instance?.damageTypeHash;
    return {
      kind: 'weapon',
      item: {
        slot: label,
        name: def.displayProperties?.name ?? 'Item ' + raw.itemHash,
        type: def.itemTypeDisplayName ?? 'Weapon',
        element: dmg ? damageTypeDef(dmg)?.displayProperties?.name : undefined,
        power: comps.instance?.primaryStat?.value,
        masterwork: mw,
        perks,
        intrinsic: intrinsic || undefined,
      },
    };
  }

  const isArmor = [BUCKETS.helmet, BUCKETS.gauntlets, BUCKETS.chest, BUCKETS.legs, BUCKETS.classItem].includes(raw.bucketHash as any);
  if (!isArmor) return undefined;
  const mods = enabledPlugs
    .map((h) => ({ def: itemDef(h), h }))
    .filter(({ def: pd }) => /armor\.mods|enhancements|armor_mods|\.mods\./i.test(pd?.plug?.plugCategoryIdentifier ?? '') || /Mod$/.test(pd?.itemTypeDisplayName ?? ''))
    .map(({ h }) => itemName(h))
    .filter((n) => !isEmptyPlug(n));
  return {
    kind: 'armor',
    item: {
      slot: label,
      name: def.displayProperties?.name ?? 'Item ' + raw.itemHash,
      exotic: def.inventory?.tierTypeName === 'Exotic',
      power: comps.instance?.primaryStat?.value,
      stats: armorStatsFromComponent(comps.stats),
      energyCapacity: comps.instance?.energy?.energyCapacity,
      gearTier: comps.instance?.gearTier,
      mods,
    },
  };
}

const LOADOUT_COMPONENTS = [
  DestinyComponentType.Profiles,
  DestinyComponentType.Characters,
  DestinyComponentType.CharacterEquipment,
  DestinyComponentType.ItemInstances,
  DestinyComponentType.ItemPerks,
  DestinyComponentType.ItemStats,
  DestinyComponentType.ItemSockets,
];

/** Pure: pick which character to show — the requested one, else the most recently played. */
export function pickCharacter(chars: PlayerCharacter[], characterId?: string): PlayerCharacter {
  if (!chars.length) throw new Error('That player has no characters visible to the API.');
  if (characterId) {
    const c = chars.find((x) => x.characterId === characterId);
    if (!c) throw new Error('Character ' + characterId + ' not found for that player. Their characters: ' + chars.map((x) => x.className + ' ' + x.characterId).join(', ') + '.');
    return c;
  }
  return [...chars].sort((a, b) => (b.lastPlayed ?? '').localeCompare(a.lastPlayed ?? ''))[0];
}

export async function getPlayerLoadout(playerArg: string, characterId?: string): Promise<PlayerLoadout> {
  await ensureManifest();
  const ref = await resolvePlayer(playerArg);
  let res: DestinyProfileResponse;
  try {
    res = (
      await getProfile(authedHttp, {
        destinyMembershipId: ref.membershipId,
        membershipType: ref.membershipType,
        components: LOADOUT_COMPONENTS,
      })
    ).Response;
  } catch (e) {
    throw new Error(describeBungieError(e));
  }

  const chars = charactersFrom(res);
  if (!chars.length) {
    const priv = (res.characters as any)?.privacy;
    throw new Error(
      priv === 2
        ? 'That player has set their profile to private, so characters and gear are hidden.'
        : 'No characters were returned for that player (profile hidden or not a Destiny player).',
    );
  }
  const character = pickCharacter(chars, characterId);

  const equipComp = res.characterEquipment as any;
  const equipItems = equipComp?.data?.[character.characterId]?.items as Array<{ itemHash: number; itemInstanceId?: string; bucketHash: number }> | undefined;
  if (!equipItems?.length) {
    if (equipComp?.privacy === 2 || equipComp?.disabled) {
      throw new Error('That player hides their equipped gear (equipment privacy is set to private), so the loadout cannot be read.');
    }
    throw new Error('No equipment data came back for ' + character.className + ' ' + character.characterId + '. Their gear may be hidden or the character may be deleted.');
  }

  const instances = res.itemComponents?.instances?.data ?? {};
  const sockets = res.itemComponents?.sockets?.data ?? {};
  const stats = res.itemComponents?.stats?.data ?? {};
  const out: PlayerLoadout = {
    player: { membershipType: ref.membershipType, membershipId: ref.membershipId, name: (res.profile as any)?.data?.userInfo?.bungieGlobalDisplayName || ref.bungieName },
    character,
    otherCharacters: chars.filter((c) => c.characterId !== character.characterId),
    weapons: [],
    armor: [],
    otherCharacterWeapons: [],
    notes: [],
  };
  const socketsHidden = !res.itemComponents?.sockets?.data;
  const decodeItem = (raw: { itemHash: number; itemInstanceId?: string; bucketHash: number }) => {
    const id = raw.itemInstanceId;
    return decodeEquipped(raw, {
      instance: id ? instances[id] : undefined,
      sockets: id ? (sockets[id]?.sockets as any) : undefined,
      stats: id ? (stats[id] as any) : undefined,
    });
  };
  for (const raw of equipItems) {
    const decoded = decodeItem(raw);
    if (!decoded) continue;
    if (decoded.kind === 'weapon') out.weapons.push(decoded.item);
    else if (decoded.kind === 'armor') out.armor.push(decoded.item);
    else out.subclass = decoded.item;
  }
  for (const other of out.otherCharacters) {
    const items = equipComp?.data?.[other.characterId]?.items as Array<{ itemHash: number; itemInstanceId?: string; bucketHash: number }> | undefined;
    const weapons: DecodedWeapon[] = [];
    for (const raw of items ?? []) {
      const d = decodeItem(raw);
      if (d?.kind === 'weapon') weapons.push(d.item);
    }
    if (weapons.length) out.otherCharacterWeapons.push({ character: other, weapons });
  }
  if (socketsHidden) out.notes.push('Perk/socket data was not returned for this player, so perks, masterwork and subclass details are missing.');
  if (!out.subclass) out.notes.push('Subclass details were not available.');
  out.notes.push('This is what they have equipped right now. Other players only expose the selected perk in each column, not the swap options.');
  return out;
}

// ───────────────────────────────── recent_match ───────────────────────────

export const MODE_IDS = {
  pvp: 5,
  quickplay: 70,
  competitive: 69,
  trials: 84,
  iron_banner: 19,
  pve: 7,
  gambit: 63,
  any: 0,
} as const;
export type MatchMode = keyof typeof MODE_IDS;

/** Friendly names for common Crucible/Gambit mode ids in a PGCR's activityDetails.modes list. */
const MODE_LABELS: Record<number, string> = {
  5: 'All PvP', 10: 'Control', 12: 'Clash', 19: 'Iron Banner', 37: 'Survival', 63: 'Gambit', 69: 'Competitive',
  70: 'Quickplay', 73: 'Control (Quickplay)', 84: 'Trials of Osiris', 7: 'All PvE',
};

export interface MatchWeapon {
  name: string;
  kills: number;
  precisionKills: number;
}

export interface MatchPlayer {
  name: string;
  bungieName?: string;
  membershipType: number;
  membershipId: string;
  characterId: string;
  className: string;
  light?: number;
  team: string;
  kills: number;
  deaths: number;
  assists: number;
  score?: number;
  standing?: string;
  isYou: boolean;
  weapons: MatchWeapon[];
}

export interface RecentMatch {
  activityId: string;
  period: string;
  periodET: string;
  mode?: string;
  map?: string;
  teams: Array<{ team: string; score?: number; standing?: string }>;
  you?: string;
  players: MatchPlayer[];
}

const num = (v: { basic?: { value?: number } } | undefined): number => v?.basic?.value ?? 0;

export function etString(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'medium', timeStyle: 'short' }) + ' ET';
}

/** Pure: turn one PGCR entry into our player row. weaponName resolves a weapon hash to a name. */
export function entryToPlayer(e: DestinyPostGameCarnageReportEntry, myMembershipId: string, weaponName: (hash: number) => string): MatchPlayer {
  const info = e.player?.destinyUserInfo;
  const bungieName = info?.bungieGlobalDisplayName
    ? formatBungieName(info.bungieGlobalDisplayName, info.bungieGlobalDisplayNameCode)
    : undefined;
  const weapons: MatchWeapon[] = (e.extended?.weapons ?? [])
    .map((w) => ({
      name: weaponName(w.referenceId),
      kills: num(w.values?.uniqueWeaponKills),
      precisionKills: num(w.values?.uniqueWeaponPrecisionKills),
    }))
    .sort((a, b) => b.kills - a.kills);
  const team = e.values?.team;
  return {
    name: info?.displayName ?? bungieName ?? 'Unknown',
    bungieName,
    membershipType: info?.membershipType ?? 0,
    membershipId: info?.membershipId ?? '',
    characterId: e.characterId,
    className: e.player?.characterClass ?? '',
    light: e.player?.lightLevel,
    team: team ? team.basic.displayValue || 'Team ' + team.basic.value : 'n/a',
    kills: num(e.values?.kills),
    deaths: num(e.values?.deaths),
    assists: num(e.values?.assists),
    score: e.values?.score ? num(e.values.score) : e.score ? num(e.score) : undefined,
    standing: e.values?.standing?.basic?.displayValue,
    isYou: info?.membershipId === myMembershipId,
    weapons,
  };
}

const activityNameCache = new Map<number, string | undefined>();
async function activityName(hash: number | undefined): Promise<string | undefined> {
  if (!hash) return undefined;
  if (activityNameCache.has(hash)) return activityNameCache.get(hash);
  let name: string | undefined;
  try {
    const def: any = (await getDestinyEntityDefinition(authedHttp, { entityType: 'DestinyActivityDefinition', hashIdentifier: hash })).Response;
    name = def?.displayProperties?.name;
  } catch {
    name = undefined;
  }
  activityNameCache.set(hash, name);
  return name;
}

async function myMembership(): Promise<DestinyMembership> {
  return resolveMembership();
}

/** The signed-in player's PGCR for the Nth most recent activity in a mode, across all their characters. */
export async function fetchMatchReport(mode: MatchMode = 'pvp', index = 0): Promise<{ report: DestinyPostGameCarnageReportData; me: DestinyMembership }> {
  await ensureManifest();
  const me = await myMembership();
  const chars = await listCharacters(me);
  if (!chars.length) throw new Error('No characters found on your account.');
  const count = Math.min(Math.max(index + 1, 5), 25);
  const lists = await Promise.all(
    chars.map(async (c) =>
      (
        await getActivityHistory(authedHttp, {
          characterId: c.characterId,
          destinyMembershipId: me.membershipId,
          membershipType: me.membershipType,
          mode: MODE_IDS[mode] as any,
          count,
          page: 0,
        })
      ).Response?.activities ?? [],
    ),
  );
  const all = lists.flat().sort((a, b) => b.period.localeCompare(a.period));
  const pick = all[index];
  if (!pick) throw new Error('No ' + mode + ' activity found at index ' + index + ' (found ' + all.length + ' recent).');
  const report = (await getPostGameCarnageReport(authedHttp, { activityId: pick.activityDetails.instanceId })).Response;
  return { report, me };
}

export async function recentMatch(mode: MatchMode = 'pvp', index = 0): Promise<RecentMatch> {
  const { report, me } = await fetchMatchReport(mode, index);
  const weaponName = (hash: number) => itemName(hash);
  const players = report.entries.map((e) => entryToPlayer(e, me.membershipId, weaponName));
  players.sort((a, b) => a.team.localeCompare(b.team) || b.kills - a.kills);
  const modeNames = report.activityDetails.modes ?? [];
  return {
    activityId: report.activityDetails.instanceId,
    period: report.period,
    periodET: etString(report.period),
    mode: modeNames.length ? modeNames.map((m) => MODE_LABELS[m] ?? 'mode ' + m).join(', ') : undefined,
    map: await activityName(report.activityDetails.referenceId),
    teams: (report.teams ?? []).map((t) => ({ team: t.teamName || 'Team ' + t.teamId, score: t.score?.basic?.value, standing: t.standing?.basic?.displayValue })),
    you: players.find((p) => p.isYou)?.name,
    players,
  };
}

export interface MatchPlayerLoadout {
  match: { activityId: string; periodET: string; map?: string };
  matchedAs: { name: string; bungieName?: string; team: string; score: number; kills: number; deaths: number };
  weaponsUsedInMatch: MatchWeapon[];
  /** Weapons they got kills with in the match that are NOT equipped on that character right now. Their perks can't be read: the API only exposes equipped gear. */
  usedButNotEquippedNow: string[];
  loadout: PlayerLoadout | { error: string };
  note: string;
  otherCandidates: string[];
}

export async function matchPlayerLoadout(name: string, mode: MatchMode = 'pvp', index = 0): Promise<MatchPlayerLoadout> {
  const m = await recentMatch(mode, index);
  const ranked = rankNameMatches(name, m.players, (p) => [p.name, p.bungieName ?? ''], 0.5);
  if (!ranked.length) {
    throw new Error('Nobody in that match looks like "' + name + '". Players: ' + m.players.map((p) => p.name).join(', ') + '.');
  }
  const best = ranked[0];
  const tied = ranked.filter((r) => r.score === best.score);
  if (tied.length > 1) {
    throw new Error('More than one player matches "' + name + '" equally: ' + tied.map((r) => r.candidate.name + ' (' + r.candidate.team + ')').join('; ') + '. Be more specific.');
  }
  const p = best.candidate;
  let loadout: PlayerLoadout | { error: string };
  try {
    loadout = await getPlayerLoadout(p.membershipType + ':' + p.membershipId, p.characterId);
  } catch (e) {
    loadout = { error: e instanceof Error ? e.message : String(e) };
  }
  const used = p.weapons.map((w) => w.name);
  let usedButNotEquippedNow: string[] = [];
  if ('weapons' in loadout) {
    const equippedNow = new Set([
      ...loadout.weapons.map((w) => w.name),
      ...loadout.otherCharacterWeapons.flatMap((o) => o.weapons.map((w) => w.name)),
    ]);
    usedButNotEquippedNow = used.filter((n) => !equippedNow.has(n));
    if (usedButNotEquippedNow.length) {
      loadout.notes.push(
        'Not equipped anywhere right now, so its perks are NOT visible (Bungie only exposes equipped gear, never the vault or inventory): ' + usedButNotEquippedNow.join(', ') + '. Check again while they have it equipped.',
      );
    }
  }
  return {
    match: { activityId: m.activityId, periodET: m.periodET, map: m.map },
    matchedAs: { name: p.name, bungieName: p.bungieName, team: p.team, score: Number(best.score.toFixed(2)), kills: p.kills, deaths: p.deaths },
    weaponsUsedInMatch: p.weapons,
    usedButNotEquippedNow,
    loadout,
    note: 'The loadout is their CURRENT equipped gear and can differ from what they used mid-match. weaponsUsedInMatch (from the post-game report) is what they actually got kills with.',
    otherCandidates: ranked.slice(1, 4).map((r) => r.candidate.name + ' (' + r.score.toFixed(2) + ')'),
  };
}
