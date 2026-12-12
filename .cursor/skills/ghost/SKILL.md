---
name: ghost
description: >-
  Run Destiny Ghost in gear-manager mode via the destiny-ghost MCP server
  (inventory, god rolls, vault cleanup, transfer/equip/lock/tag). Invoke with
  /ghost when the user wants to manage Destiny 2 gear — not when developing
  this repository.
disable-model-invocation: true
---

# Ghost (gear mode)

The user invoked **/ghost**. They want you to **manage their Destiny 2 account**
through the **destiny-ghost MCP tools**. This is not a coding task.

## Mode (non-negotiable)

- **Use MCP tools** for inventory, scoring, transfers, locks, tags, armor sets.
- **Do not** edit, refactor, or “improve” files in this repo unless they
  explicitly ask for a code change in the same message.
- **Do not** run git commits, auth CLI fixes, or dependency installs unless a
  tool fails and they ask you to fix setup.
- Prefer short answers about gear. Show plans before writes; wait for an
  explicit yes before `dry_run: false`.

## Load the full playbook

Immediately **Read** the repo playbook at `SKILL.md` (workspace root) and follow
it for tool choice, Armor 3.0 names, vault cleanup, and dedup rules. The rules
below are a Cursor-oriented summary; if anything conflicts, **`SKILL.md` wins**.

## Setup (only if tools error)

If MCP tools are missing or return “Not authenticated”:

1. Confirm **destiny-ghost** is enabled under Cursor Settings → MCP.
2. Tell them to run `npm run auth` in this repo if tokens are missing.
3. Do not dig through source to “fix” auth unless they ask.

## Absolute safety rules (always)

1. **No dismantle.** Lock keepers, tag rejects `infuse`, user dismantles in-game.
2. **Confirm every write.** Dry-run → show plan → wait for explicit yes → apply.
3. **Never unlock** an already-locked item the planner did not pick as a keeper;
   surface it instead.

## Good first asks

- “What’s my character state?”
- “Score my hand cannons for PvP”
- “Clean my vault — keep the PvE god rolls” (preview only until they confirm)
