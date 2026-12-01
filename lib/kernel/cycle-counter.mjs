import { gitPath } from '../gitx.mjs';
import { readFile, writeFile, rename } from 'node:fs/promises';
import { parseStrict, canonicalize } from '../canon.mjs';
import { randomBytes } from 'node:crypto';


export const BOUNDS = Object.freeze({ sameTarget: 4, total: 28 });
export const ADMIN = new Set(['repair', 'recover', 'reconcile', 'scope', 'record', 'commit', 'declare', 'review mechanism', 'capture']);
const EMPTY = () => ({ counts: {}, total: 0, last: null, progress: null });

const counterFile = (cwd) => gitPath(cwd, 'sudus-cycle.json');

// Fix round 1, item 11(c): a missing counter file (ENOENT: nothing has been counted yet) is the
// only case that legitimately means "start empty." Any other failure -- most importantly
// parseStrict's CanonError on a corrupted or hand-edited counter file -- used to be caught by the
// same blanket try/catch and silently treated as an empty counter too, quietly discarding a real
// cycle count instead of refusing. Only ENOENT is now swallowed; everything else propagates.
export async function readCounter(cwd) {
  const file = await counterFile(cwd);
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return EMPTY(); throw e; }
  try { return parseStrict(text); }
  catch (e) { throw new Error(`sudus: ${file} is corrupt: ${e.message}`); }
}

// Fix round 2 finding 15 (plan 09 re-review): a fixed `<file>.tmp` name let two concurrent
// writers collide -- whichever renamed second found its own .tmp already gone (ENOENT), even
// though its own write had just succeeded, so a concurrent state-changing command could write
// its record, print success, and still exit 1 on an unrelated rename failure. Unique per writer
// (a random suffix; pid alone is not enough since concurrent in-process callers, as in main()'s
// own withLoop, share one pid) so concurrent writers never step on each other's temp file. The
// final rename target is unchanged, so "last writer wins" for the counter's own value is
// unchanged too -- this only fixes the crash, not the counter's own best-effort race.
export async function writeCounter(cwd, counter) {
  const file = await counterFile(cwd);
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  await writeFile(tmp, canonicalize(counter));
  await rename(tmp, file);
}

export async function bump(cwd, actionClass, target) {
  const c = await readCounter(cwd);
  const key = `${actionClass}\t${target}`;
  c.counts[key] = (c.counts[key] || 0) + 1;
  c.total += 1;
  await writeCounter(cwd, c);
  const bound = c.counts[key] >= BOUNDS.sameTarget ? 'sameTarget' : c.total >= BOUNDS.total ? 'total' : null;
  return { sameTarget: c.counts[key], total: c.total, bound };
}

export async function resetOnProgress(cwd) {
  const c = await readCounter(cwd);
  await writeCounter(cwd, { ...c, counts: {}, total: 0 });
}
