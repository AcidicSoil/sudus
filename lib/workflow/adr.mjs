import { acquireLock } from '../kernel/tx.mjs';
import { ulid, canonicalize } from '../canon.mjs';
import { prepareLine, ADR_PATH, AdrError } from '../kernel/adr-state.mjs';
import { readFile, mkdir, appendFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { guardKernelWrite } from './cycle.mjs';
import { recordManagedWrite } from '../kernel/managed-writes.mjs';
import { loadSettings } from '../settings.mjs';
import { classify, PathError } from '../paths.mjs';
import { writeWorkspaceSnapshot } from '../snapshots.mjs';


// Fix round 2 finding 1: this single append had no lock at all -- decide()/realize()/answer()/
// read() could interleave their own reads-then-appends with each other, or with a start/supersede/
// promote transaction's own {store:'append'} write to the same file, with nothing serializing
// them. Wrapped in the same repository-local transaction lock lib/tx.mjs's withTransaction itself
// takes, so this single-store append and any multi-store transaction's own append never race.
//
// Plan 08 task 24: guardKernelWrite runs before the append lands, checked as action 'decide' (the
// plan's own single insertion text for this module, unconditional on the actual writing command)
// so the liveness invariant refuses an append whose own bytes would create a scope or repair
// violation instead of writing it.
export async function appendDecision(cwd, line, { command }) {
  const release = await acquireLock(cwd, ulid());
  try {
    const obj = await prepareLine(cwd, line, { command });
    const existing = await readFile(join(cwd, ADR_PATH)).catch((e) => { if (e.code === 'ENOENT') return Buffer.alloc(0); throw e; });
    const appended = canonicalize(obj) + '\n';
    await guardKernelWrite(cwd, ADR_PATH, Buffer.concat([existing, Buffer.from(appended)]), { action: 'decide' });
    await mkdir(dirname(join(cwd, ADR_PATH)), { recursive: true });
    await appendFile(join(cwd, ADR_PATH), appended);
    await recordManagedWrite(cwd, ADR_PATH, await readFile(join(cwd, ADR_PATH)));   // fix round 1 item 2
    return obj.id;
  } finally { release(); }
}

// Fix round 1 finding 12 (Minor): classify() calls validatePath internally and throws the raw
// PathError from lib/paths.mjs on a malformed named_paths entry (a NUL byte, a backslash, an
// absolute path, ...) -- every other refusal from this module is an AdrError, and a caller
// catching AdrError specifically (as lib/commitment.mjs's supersede/promote/realize and this
// file's own appendDecision callers do) would let a malformed path slip past as an unwrapped
// exception of a different class.
// Fix (Minor, final-review.md, replacing a stale fix-round-3 comment naming the deleted
// escalateWithRoute/route mode): reads settings through plain loadSettings (lib/settings.mjs) --
// no calibration option, no route-mode gate; route mode is gone. decide() is not the only way a
// Consequential decision completes: it is called directly for the spec-phase deference shape
// (--title/--rests-on/--wrong-if/--body), and by decideConsequential (lib/escalate.mjs) for a
// measured work-loop draft once sudus measure has produced a current `outcome: composite`
// measurement -- decideConsequential refuses otherwise, routing the caller to
// escalateConsequential (sudus escalate --consequential) instead.
export async function decide(cwd, { title, rests_on, wrong_if, body, by = 'agent', evaluation = null, named_paths = [] }, command = 'decide') {
  const { settings } = await loadSettings(cwd);
  let interfaces;
  try { interfaces = named_paths.filter((p) => classify(p, settings) === 'interface').sort(); }
  catch (e) { if (e instanceof PathError) throw new AdrError(e.message); throw e; }
  const base_snap = await writeWorkspaceSnapshot(cwd);
  return appendDecision(cwd, { kind: 'decision', level: 'Consequential', by, title, rests_on, wrong_if, body, base_snap, evaluation, interfaces }, { command });
}

export async function supersedeDecision(cwd, of, by, cause) {
  return appendDecision(cwd, { kind: 'superseded', of, by, cause }, { command: 'decide' });
}
