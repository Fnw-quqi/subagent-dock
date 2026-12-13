#!/usr/bin/env node
/**
 * subagent-dock (`sadock`) CLI entry point.
 *
 * Project scaffold initialized from docs/PRD.md (v1.0).
 * v0.1 implementation will be developed in phased milestones.
 */

export const VERSION = '0.0.1';

if (import.meta.url === `file://${process.argv[1]}`) {
  console.log(`subagent-dock (sadock) v${VERSION} — scaffold ready. See docs/PRD.md.`);
}
