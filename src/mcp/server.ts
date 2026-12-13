import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ensureManifest } from '../bungie/manifest.js';
import { getInventory, type GhostItem } from '../bungie/profile.js';
import {
  equipOne,
  executeTransfer,
  planTransfer,
  pullPostmaster,
  setLock,
} from '../bungie/actions.js';
import { scoreRoll, type RollTag } from '../scoring/wishlist.js';
import { getAnnotations, setTags, type TagValue } from '../dimsync/client.js';
import { findPlayers, getPlayerLoadout, matchPlayerLoadout, recentMatch, describeBungieError, MODE_IDS, type MatchMode } from '../bungie/players.js';
import { findUnindexed } from '../scoring/unindexed.js';
import { solveLoadout, slotOf, type LoadoutPiece, type LoadoutTarget } from '../scoring/loadout-planner.js';

/**
 * Destiny Ghost MCP server. Exposes the Bungie read/write operations as tools
 * for an MCP client (Claude) to call. The confirmation gate now lives in the
 * CLIENT: write tools default to dry_run=true (return a plan, mutate nothing);
 * the Skill instructs the model to preview, get the user's explicit yes, then
 * call again with dry_run=false. There is no dismantle tool — the API has none.
 */

const text = (s: string) => ({ content: [{ type: 'text' as const, text: s }] });

/**
 * Read tools cache the account snapshot for ~30s. A move confirmed in the last
 * minute is kept even when `fresh: true` refetches, because GetProfile keeps
 * serving the pre-move bucket for ~30–40s. Use fresh when you suspect the
 * snapshot drifted for a reason other than a move this process just made.
 */
const FRESH = z
  .boolean()
  .default(false)
  .describe(
    'Force a Bungie refetch. Locations confirmed by a transfer in the last minute are kept even if the refetch still shows the old bucket.',
  );

function locationLabel(item: GhostItem): string {
  const loc = item.location;
  if (loc.kind === 'vault') return 'vault';
  if (loc.kind === 'postmaster') return `postmaster (${loc.characterId})`;
  return `${loc.kind} (${loc.characterId})`;
}

function summarize(item: GhostItem): Record<string, unknown> {
  return {
    itemInstanceId: item.itemInstanceId,
    itemHash: item.itemHash,
    name: item.name,
    type: item.itemType,
    tier: item.tierType,
    slot: item.slot,
    element: item.element,
    power: item.powerLevel,
    locked: item.locked,
    equipped: item.equipped,
    location: locationLabel(item),
    stats: item.stats,
    energyCapacity: item.energyCapacity,
    gearTier: item.gearTier,
    masterworkStat: item.masterworkStat,
    masterworkTier: item.masterworkTier,
    masterworked: item.masterworked,
  };
}

const matchesText = (item: GhostItem, q: string): boolean => {
  const hay = `${item.name} ${item.itemType} ${item.tierType} ${item.element ?? ''} ${item.slot ?? ''}`.toLowerCase();
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((tok) => hay.includes(tok));
};

async function requireItem(id: string): Promise<GhostItem> {
  // Use the cached snapshot. A forced GetProfile right after a lock or transfer
  // still shows the pre-write state for ~30s and would wipe the local patch.
  const inv = await getInventory();
  const item = inv.items.find((i) => i.itemInstanceId === id);
  if (!item) throw new Error(`No item with instance id ${id} in inventory.`);
  return item;
}

const server = new McpServer({ name: 'destiny-ghost', version: '0.2.0' });

// ─────────────────────────────── READ TOOLS ───────────────────────────────

server.registerTool(
  'get_character_state',
  {
    description:
      "List the player's characters (class, power, id), vault free-space, and per-character item + postmaster counts. Call before equipping to get the right characterId. Note: equips only succeed in orbit/social/offline, never mid-activity — the API doesn't expose activity state, so warn the user.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const inv = await getInventory();
    const vaultCount = inv.items.filter((i) => i.location.kind === 'vault').length;
    const characters = inv.characters.map((c) => ({
      ...c,
      itemsOnCharacter: inv.items.filter(
        (i) => (i.location.kind === 'character' || i.location.kind === 'equipped') && 'characterId' in i.location && i.location.characterId === c.characterId,
      ).length,
      postmasterItems: inv.items.filter(
        (i) => i.location.kind === 'postmaster' && i.location.characterId === c.characterId,
      ).length,
    }));
    return text(JSON.stringify({ player: inv.membership.displayName, vaultItems: vaultCount, characters }, null, 2));
  },
);

server.registerTool(
  'search_inventory',
  {
    description:
      "Resolve a natural-language gear description ('void hand cannons in the vault', 'my hunter exotics') into a small ranked list of concrete items with their itemInstanceId. Call this before any write tool to get the exact item to act on. Returns only the matching items, by name — never the whole inventory.",
    inputSchema: {
      query: z.string().describe('Free-text gear description, e.g. "arc sniper" or "exotic warlock chest".'),
      characterId: z.string().optional().describe('Optional: scope to one character.'),
      location: z.enum(['vault', 'character', 'equipped', 'postmaster', 'any']).default('any'),
      limit: z.number().int().min(1).max(25).default(10),
      fresh: FRESH,
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, characterId, location, limit, fresh }) => {
    const inv = await getInventory({ force: fresh });
    let items = inv.items.filter((i) => matchesText(i, query));
    if (location !== 'any') items = items.filter((i) => i.location.kind === location);
    if (characterId) items = items.filter((i) => 'characterId' in i.location && i.location.characterId === characterId);
    items.sort((a, b) => (b.powerLevel ?? 0) - (a.powerLevel ?? 0));
    const limited = items.slice(0, limit);
    return text(JSON.stringify({ matched: items.length, returned: limited.length, items: limited.map(summarize) }, null, 2));
  },
);

server.registerTool(
  'score_items',
  {
    description:
      "Grade weapons against the DIM community god-roll wishlist (the source Destiny Recipes uses), tagged for PvE or PvP. Use for 'is this a good roll?', 'what should I keep?', vault triage. Returns per-item tier (S/A/B/C/D/F or 'unrated'), matched-perk score, and the wishlist version so verdicts are grounded, not invented.",
    inputSchema: {
      itemInstanceIds: z.array(z.string()).describe('Weapons to score (from search_inventory).'),
      activity: z.enum(['pve', 'pvp', 'any']).default('any'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ itemInstanceIds, activity }) => {
    const inv = await getInventory();
    const results = [];
    for (const id of itemInstanceIds) {
      const item = inv.items.find((i) => i.itemInstanceId === id);
      if (!item) {
        results.push({ itemInstanceId: id, error: 'not found' });
        continue;
      }
      const s = await scoreRoll(item.itemHash, item.plugHashes, activity as RollTag);
      results.push({
        itemInstanceId: id,
        name: item.name,
        type: item.itemType,
        locked: item.locked,
        tier: s.tier,
        score: Number(s.score.toFixed(2)),
        matchedRolls: s.matchedRolls,
        hasWishlist: s.hasWishlist,
        wishlistVersion: s.wishlistVersion,
      });
    }
    return text(JSON.stringify({ results }, null, 2));
  },
);

server.registerTool(
  'inspect_rolls',
  {
    description:
      "Show the FULL rolled perks of specific weapons — every selectable option in each perk column, not just the equipped one. This is the ONLY correct basis for dedup/keeper decisions: on modern gear-tier weapons a trait column usually has 2–3 selectable perks, so ONE copy covers MULTIPLE rolls. Never decide what to lock/dismantle from the equipped perk alone (search_inventory/score_items don't show swap options) — call this first. Returns per-copy power, lock state, location, weapon masterwork (stat + tier 1–10), and each column's {selected, options}.",
    inputSchema: {
      itemInstanceIds: z.array(z.string()).describe('Weapon instances to inspect (from search_inventory).'),
      fresh: FRESH,
    },
    annotations: { readOnlyHint: true },
  },
  async ({ itemInstanceIds, fresh }) => {
    const inv = await getInventory({ force: fresh });
    const items = itemInstanceIds.map((id) => {
      const item = inv.items.find((i) => i.itemInstanceId === id);
      if (!item) return { itemInstanceId: id, error: 'not found' };
      return {
        itemInstanceId: id,
        name: item.name,
        power: item.powerLevel,
        locked: item.locked,
        location: locationLabel(item),
        masterworkStat: item.masterworkStat,
        masterworkTier: item.masterworkTier,
        masterworked: item.masterworked,
        columns: item.perkColumns.map((c) => ({ selected: c.selected, options: c.options })),
      };
    });
    return text(JSON.stringify({ items }, null, 2));
  },
);

server.registerTool(
  'get_tags',
  {
    description:
      "Read the player's DIM tags (favorite/keep/infuse/junk/archive) and notes. These live in DIM Sync, DIM's own cloud store — NOT the Bungie API — so they are separate from lock state. Use to see how items are already triaged in DIM before locking or dismantling.",
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    const tags = await getAnnotations();
    return text(JSON.stringify({ count: tags.length, tags }, null, 2));
  },
);

server.registerTool(
  'list_unindexed_items',
  {
    description:
      "Find every instanced item you haven't indexed yet, in ONE call with no 25-result cap. Pass the instance ids you've already indexed (seenInstanceIds); the tool loads the whole inventory once (vault + characters + equipped + postmaster, labeled by location) and returns the items of the requested kind whose ids are NOT in that list, newest first. The seen list is the authority — DIM tags are not consulted. Instance ids appear to be allocated in increasing order (not officially documented by Bungie), so the optional highWaterMark is only a speed hint: items above it are flagged aboveHighWaterMark, but older unseen items are still returned. Also returns a per-itemHash summary of unindexed copies (uncapped), totals, seen ids no longer in the inventory (dismantled), and maxInstanceId across all instanced items to store as the next mark. Read-only — moves, locks and tags nothing.",
    inputSchema: {
      seenInstanceIds: z.array(z.string()).default([]).describe('Instance ids already indexed. Anything not in this list is unindexed.'),
      highWaterMark: z.string().regex(/^\d+$/).optional().describe('Optional: the largest instance id from the last check (a previous maxInstanceId). Only labels items; never hides them.'),
      itemKind: z.enum(['weapon', 'armor', 'all']).default('weapon').describe("Which items to consider: weapons (default), armor, or every instanced item."),
      limit: z.number().int().min(1).max(5000).default(500).describe('Max items in the item list. groups and totals always cover everything.'),
      fresh: FRESH,
    },
    annotations: { readOnlyHint: true },
  },
  async ({ seenInstanceIds, highWaterMark, itemKind, limit, fresh }) => {
    const inv = await getInventory({ force: fresh });
    const r = findUnindexed(inv.items, { seenInstanceIds, highWaterMark, kind: itemKind, limit });
    return text(
      JSON.stringify(
        {
          itemKind,
          totals: r.totals,
          maxInstanceId: r.maxInstanceId,
          highWaterMark,
          groups: r.groups,
          items: r.items.map((i) => ({
            itemInstanceId: i.itemInstanceId,
            itemHash: i.itemHash,
            name: i.name,
            type: i.itemType,
            tier: i.tierType,
            slot: i.slot,
            element: i.element,
            power: i.powerLevel,
            gearTier: i.gearTier,
            locked: i.locked,
            location: locationLabel(i),
            ...(i.aboveHighWaterMark === undefined ? {} : { aboveHighWaterMark: i.aboveHighWaterMark }),
          })),
          seenButMissingIds: r.seenButMissingIds,
        },
        null,
        2,
      ),
    );
  },
);

// ───────────────────────── OTHER PLAYERS (read-only) ──────────────────────

const MODE = z
  .enum(Object.keys(MODE_IDS) as [MatchMode, ...MatchMode[]])
  .default('pvp')
  .describe("Activity mode filter: pvp (all Crucible, default), quickplay, competitive, trials, iron_banner, pve, gambit, or any.");

/** Run a player-lookup tool and turn Bungie failures into a clear message instead of a stack trace. */
async function playerTool(fn: () => Promise<unknown>) {
  try {
    return text(JSON.stringify(await fn(), null, 2));
  } catch (e) {
    throw new Error(describeBungieError(e));
  }
}

server.registerTool(
  'find_player',
  {
    description:
      "Look up ANY Destiny 2 player by Bungie name. 'Name#1234' is an exact lookup; a bare display name searches Bungie's global-name index (prefix match) and may return several players. Returns membershipType, membershipId, Bungie name, and their characters (class, light, last played). Read-only; works on other people's accounts. Use the result's membershipType/membershipId (as 'type:id') with get_player_loadout.",
    inputSchema: {
      bungie_name: z.string().describe('"Name#1234" for an exact match, or just a display name.'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ bungie_name }) =>
    playerTool(async () => {
      const players = await findPlayers(bungie_name);
      return { query: bungie_name, matched: players.length, players };
    }),
);

server.registerTool(
  'get_player_loadout',
  {
    description:
      "Read another player's CURRENTLY EQUIPPED weapons and armor: for each weapon the equipped perk in every column, the masterwork (stat + tier) and intrinsic; for armor the six stats, energy and mods; plus their subclass (super, aspects, fragments, abilities). Only the selected perk per column is visible on other players, not swap options. Fails clearly if the player's profile or equipment is private. 'player' is 'Name#1234', a bare unique-ish name, or 'membershipType:membershipId'. characterId defaults to the character they played most recently. This is current gear, not necessarily what they used in a past match.",
    inputSchema: {
      player: z.string().describe('"Name#1234", a bare display name, or "membershipType:membershipId" from find_player.'),
      characterId: z.string().optional().describe('Optional character id (from find_player). Defaults to the most recently played.'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ player, characterId }) => playerTool(() => getPlayerLoadout(player, characterId)),
);

server.registerTool(
  'recent_match',
  {
    description:
      "Your own most recent match: pulls your activity history across all your characters, then the post-game carnage report. Returns the map, time (ET), team scores, and EVERY player's name, Bungie name, team, kills, deaths, assists, score, and the weapons they got kills with (by name, with precision kills). mode defaults to pvp; index 0 = most recent, 1 = the one before, etc. Read-only.",
    inputSchema: {
      mode: MODE,
      index: z.number().int().min(0).max(24).default(0).describe('0 = most recent match, 1 = the previous one, ...'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ mode, index }) => playerTool(() => recentMatch(mode, index)),
);

server.registerTool(
  'match_player_loadout',
  {
    description:
      "Convenience: find a player by (fuzzy) name in your most recent match's post-game report, then return their current equipped loadout (same decoding as get_player_loadout, using the character they played in that match). Also returns the weapons they actually got kills with in that match. NOTE: the loadout is their current gear and may differ from what they used mid-match; weaponsUsedInMatch is the ground truth for that match. Errors if the name is ambiguous.",
    inputSchema: {
      name: z.string().describe('Player name as seen in the match; case, spaces and the #code are ignored.'),
      mode: MODE,
      index: z.number().int().min(0).max(24).default(0).describe('0 = most recent match.'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ name, mode, index }) => playerTool(() => matchPlayerLoadout(name, mode, index)),
);

// ─────────────────────────────── WRITE TOOLS ──────────────────────────────
// dry_run defaults to true: preview the plan, mutate nothing. The Skill tells
// the model to show the plan, get an explicit yes, then re-call dry_run=false.

const DRY_RUN = z
  .boolean()
  .default(true)
  .describe('When true (default), return the plan without mutating. Set false only after the user has explicitly confirmed.');

const STAT_ENUM = z.enum(['Weapons', 'Health', 'Class', 'Grenade', 'Super', 'Melee']);

server.registerTool(
  'find_armor_set',
  {
    description:
      "Armor 3.0 loadout feasibility oracle. Given a character, target stat minimums, an exotic constraint, and optional fragment stat deltas, searches ALL of the player's armor (vault + inventory + equipped, every slot) for a 5-piece set that can hit the targets with stat mods. Answers: 'YES, here are the pieces + the mod plan' or 'NO, you need to farm' — in which case it names the bottleneck stat, the weakest slot, the shortfall, and the archetype(s) to farm. Armor 3.0 stats are Weapons/Health/Class/Grenade/Super/Melee (NOT the old Mobility/Resilience/...). Stat mods: minor +5 (1 energy) / major +10 (3 energy); artifice is excluded. Masterwork/upgrade state is honored per-piece (not assumed). Read-only — previews sets, moves nothing.",
    inputSchema: {
      characterId: z.string().describe('The character to build for (from get_character_state). Determines the class.'),
      target: z.record(STAT_ENUM, z.number()).describe('Minimum desired per stat. Only the stats you care about, e.g. {Health:100, Class:90, Grenade:80}.'),
      exotic: z.string().default('any').describe("Exotic constraint: a specific exotic name (must match exactly, e.g. 'Heart of Innermost Light'), 'any' (at most one exotic), or 'none' (legendaries only)."),
      fragments: z.record(STAT_ENUM, z.number()).optional().describe('Fragment stat deltas, e.g. {Health:10, Weapons:-5}. Positive = bonus, negative = penalty.'),
      setConstraints: z
        .array(
          z.object({
            name: z.string().describe("A substring matched against piece names, e.g. 'Smoke Jumper' or 'Thunderhead'."),
            minCount: z.number().int().min(0).describe('Minimum number of pieces in the 5-set whose name contains `name` (e.g. 2 for a 2-piece set bonus).'),
          }),
        )
        .optional()
        .describe('Named-set count constraints, e.g. require 2 Smoke Jumper + 2 Thunderhead pieces. A piece matches if its name contains the substring.'),
      fresh: FRESH,
    },
    annotations: { readOnlyHint: true },
  },
  async ({ characterId, target, exotic, fragments, setConstraints, fresh }) => {
    const inv = await getInventory({ force: fresh });
    const character = inv.characters.find((c) => c.characterId === characterId);
    if (!character) {
      return text(`No character with id ${characterId}. Call get_character_state for the valid ids.`);
    }
    const pieces: LoadoutPiece[] = [];
    for (const it of inv.items) {
      const slot = slotOf(it.itemType);
      if (!slot || !it.stats) continue;
      // Armor must match the character's class (or be class-agnostic, classType 3).
      if (it.classType !== character.classType && it.classType !== 3) continue;
      pieces.push({
        itemInstanceId: it.itemInstanceId ?? '',
        name: it.name,
        slot,
        isExotic: it.tierType === 'Exotic',
        classType: it.classType,
        stats: it.stats,
        energyCapacity: it.energyCapacity ?? 0,
        plugHashes: it.plugHashes,
        gearTier: it.gearTier,
      });
    }
    const req: LoadoutTarget = {
      classType: character.classType,
      target: target as LoadoutTarget['target'],
      exotic: exotic as LoadoutTarget['exotic'],
      fragments: fragments as LoadoutTarget['fragments'],
      setConstraints: setConstraints as LoadoutTarget['setConstraints'],
    };
    const result = solveLoadout(pieces, req);
    return text(JSON.stringify(result, null, 2));
  },
);

server.registerTool(
  'transfer_item',
  {
    description:
      'Move an item to the vault or a specific character. Char-to-char is not one call — it routes through the vault, so this may be multiple steps. dry_run=true previews the plan.',
    inputSchema: {
      itemInstanceId: z.string(),
      destination: z.string().describe("'vault' or a target characterId."),
      dry_run: DRY_RUN,
    },
    annotations: { destructiveHint: true },
  },
  async ({ itemInstanceId, destination, dry_run }) => {
    const item = await requireItem(itemInstanceId);
    const steps = planTransfer(item, destination);
    if (steps.length === 0) return text(`${item.name} is already at the requested destination — nothing to do.`);
    const plan = steps.map((s) => s.description);
    if (dry_run) return text(`PLAN (not executed) — move ${item.name}:\n- ${plan.join('\n- ')}`);
    const done = await executeTransfer(itemInstanceId, destination);
    return text(`Executed:\n- ${done.join('\n- ')}`);
  },
);

server.registerTool(
  'equip_item',
  {
    description:
      'Equip a single item on the character it currently sits on. Fails mid-activity. dry_run=true previews.',
    inputSchema: { itemInstanceId: z.string(), dry_run: DRY_RUN },
    annotations: { destructiveHint: true },
  },
  async ({ itemInstanceId, dry_run }) => {
    const item = await requireItem(itemInstanceId);
    const loc = item.location;
    if (loc.kind === 'vault') return text(`${item.name} is in the vault — transfer it to a character first.`);
    if (!('characterId' in loc)) return text(`Cannot determine which character holds ${item.name}.`);
    if (dry_run) return text(`PLAN (not executed): equip ${item.name} on character ${loc.characterId} (must not be mid-activity).`);
    await equipOne(item, loc.characterId);
    return text(`Equipped ${item.name}.`);
  },
);

server.registerTool(
  'set_lock',
  {
    description:
      "Lock or unlock an item. The vault-cleanup primitive: lock keepers, unlock rejects so the user can bulk-dismantle in-game. Reversible. This does NOT dismantle — the API has no delete endpoint; the user always does the final dismantle themselves. dry_run=true previews.",
    inputSchema: { itemInstanceId: z.string(), locked: z.boolean(), dry_run: DRY_RUN },
    annotations: { destructiveHint: true },
  },
  async ({ itemInstanceId, locked, dry_run }) => {
    const item = await requireItem(itemInstanceId);
    if (item.locked === locked) return text(`${item.name} is already ${locked ? 'locked' : 'unlocked'}.`);
    const inv = await getInventory();
    const loc = item.location;
    const characterId = 'characterId' in loc ? loc.characterId : inv.characters[0]?.characterId;
    if (!characterId) return text('No character available to perform the lock action.');
    const verb = locked ? 'Lock' : 'Unlock';
    if (dry_run) return text(`PLAN (not executed): ${verb} ${item.name}.`);
    await setLock(item, characterId, locked);
    return text(`${verb}ed ${item.name}.`);
  },
);

server.registerTool(
  'set_tag',
  {
    description:
      "Set (or clear) the DIM tag on one or more items — favorite/keep/infuse/junk/archive, or null to clear. Tags live in DIM Sync (DIM's cloud), NOT the Bungie API, so this is the DIM-visible complement to set_lock: lock keepers in-game, tag the rest 'infuse'/'junk' so DIM shows the triage. Bulk — pass many items in one call. dry_run=true previews.",
    inputSchema: {
      items: z
        .array(
          z.object({
            itemInstanceId: z.string(),
            tag: z.enum(['favorite', 'keep', 'infuse', 'junk', 'archive']).nullable(),
          }),
        )
        .describe('Items to tag. tag=null clears the tag.'),
      dry_run: DRY_RUN,
    },
    annotations: { destructiveHint: true },
  },
  async ({ items, dry_run }) => {
    const plan = items.map((i) => `${i.tag ?? 'clear'} — ${i.itemInstanceId}`);
    if (dry_run) return text(`PLAN (not executed) — set ${items.length} DIM tag(s):\n- ${plan.join('\n- ')}`);
    await setTags(items as Array<{ itemInstanceId: string; tag: TagValue | null }>);
    return text(`Set ${items.length} DIM tag(s):\n- ${plan.join('\n- ')}`);
  },
);

server.registerTool(
  'pull_postmaster',
  {
    description: 'Pull an item from the postmaster onto its character (needs a free slot). dry_run=true previews.',
    inputSchema: { itemInstanceId: z.string(), dry_run: DRY_RUN },
    annotations: { destructiveHint: true },
  },
  async ({ itemInstanceId, dry_run }) => {
    const item = await requireItem(itemInstanceId);
    if (item.location.kind !== 'postmaster') return text(`${item.name} is not in the postmaster.`);
    const characterId = item.location.characterId;
    if (dry_run) return text(`PLAN (not executed): pull ${item.name} from the postmaster onto character ${characterId}.`);
    await pullPostmaster(item, characterId);
    return text(`Pulled ${item.name} from the postmaster.`);
  },
);

// ─────────────────────────────── BOOT ─────────────────────────────────────

async function main() {
  // Warm the manifest so the first tool call is fast. Non-fatal on failure
  // (e.g. not yet authenticated) — the first real call will surface the error.
  await ensureManifest().catch(() => {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stdout is the MCP channel — log only to stderr.
  console.error('[destiny-ghost] MCP server ready on stdio.');
}

main().catch((err) => {
  console.error('[destiny-ghost] fatal:', err instanceof Error ? err.message : err);
  process.exit(1);
});
