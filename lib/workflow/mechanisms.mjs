import { join } from 'node:path';
import { layoutOf } from '../layout.mjs';
import { mkdir, writeFile, rename } from 'node:fs/promises';
import { canonicalize } from '../canon.mjs';
import { guardKernelWrite } from './cycle.mjs';
import { recordManagedWrite } from '../kernel/managed-writes.mjs';
import { NAME, fail, normalizeDefinition, readMechanisms, definitionDigest, carriedReviews, receiptDetection, detectionDigest, requirementDigest, path } from '../kernel/mechanism-state.mjs';
import { loadSettings } from '../settings.mjs';
import { readLog, decodeRecord } from '../records.mjs';
import { catCommit } from '../gitx.mjs';
import { isDeclared } from '../kernel/declared-paths.mjs';


// Fix round 1 item 2: records the exact bytes this write produced in the managed-write ledger,
// the one hook shared by declare() and reviewMechanism() (both call writeEntry as their only file
// write) and, transitively, by applyTouch (which writes only by calling declare()).
//
// Plan 08 task 24: guardKernelWrite runs before the write lands, so a mutation whose own
// bookkeeping would create a Sudus violation of equal or higher precedence than declare's is
// refused (the liveness invariant) instead of written. Both writeEntry callers (declare and
// reviewMechanism) are checked as action 'declare', per the plan's own single insertion text for
// this module -- both are the one kernel-managed write this module makes.
async function writeEntry(cwd, name, entry) {
  const dir = join(cwd, layoutOf(cwd).mechanisms);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.${name}.json.tmp`);
  const bytes = canonicalize(entry);
  await guardKernelWrite(cwd, `${layoutOf(cwd).mechanisms}/${name}.json`, bytes, { action: 'declare' });
  await writeFile(tmp, bytes);
  await rename(tmp, join(dir, `${name}.json`));
  await recordManagedWrite(cwd, `${layoutOf(cwd).mechanisms}/${name}.json`, bytes);
}

export async function declare(cwd, name, rawDefinition) {
  if (!NAME.test(name)) fail(`invalid mechanism name ${name}`);
  const { settings } = await loadSettings(cwd);
  const definition = normalizeDefinition(rawDefinition, settings);
  const existing = (await readMechanisms(cwd))[name];
  const digest = definitionDigest(definition);
  const review = existing && existing.definitionDigest === digest ? existing.review : carriedReviews(existing, definition);
  await writeEntry(cwd, name, { schema: 1, definition, review });
  return { definitionDigest: digest };
}

export async function reviewMechanism(cwd, name, REQ, failReceiptSha) {
  const entry = (await readMechanisms(cwd))[name];
  if (!entry) fail(`no mechanism named ${name}`);
  if (!entry.definition.requirements.includes(REQ)) fail(`${name} does not declare ${REQ}`);
  const log = await readLog(cwd);
  if (!log.some((r) => r.sha === failReceiptSha)) fail(`${failReceiptSha} is not a record on ${layoutOf(cwd).log}`);
  const rec = decodeRecord(await catCommit(cwd, failReceiptSha));
  if (rec.kind !== 'receipt') fail(`${failReceiptSha} is a ${rec.kind} record, not a receipt`);
  const p = rec.payload;
  if (p.mechanism !== name) fail(`receipt names mechanism ${p.mechanism}, not ${name}`);
  if (p.status !== 'ran') fail('an error receipt never counts as the violating example');
  // Issue #31: the review binds the detection digest (spec revision 10), so the fail receipt needs
  // the current command, working directory and results mode, not the exact definition: a redeclare
  // that only added a requirement used to make every older fail receipt unusable.
  const det = await receiptDetection(cwd, name, entry, p.definition_digest);
  if (det !== detectionDigest(entry.definition)) fail(`receipt ${failReceiptSha} ran under ${det === null ? `definition ${p.definition_digest}, which neither ${name}'s review metadata nor its committed history holds` : `another command, working directory or results mode than ${name} declares now`}; make ${REQ}'s violating example fail, run sudus check ${REQ}, then review mechanism ${REQ} with that receipt`);
  const r = p.results.find((x) => x.requirement === REQ);
  if (!r || r.result !== 'fail') fail(`receipt does not record fail for ${REQ}`);
  const { textDigest } = await requirementDigest(cwd, REQ);
  if (r.text_digest !== textDigest) fail(`receipt text digest ${r.text_digest} is not the current ${textDigest} for ${REQ}`);
  const review = { ...entry.review, [REQ]: { definitionDigest: entry.definitionDigest, detectionDigest: detectionDigest(entry.definition), textDigest, failReceipt: failReceiptSha } };
  await writeEntry(cwd, name, { schema: 1, definition: entry.definition, review });
}

// Fix round 1 findings 2, 4 and 7 (all on this function; 12 corrects a wrong claim my Task 7
// report made about it):
//
// Finding 2 (Critical): a module-level `onEnd(applyTouch)` call registered this function as a
// hook on lib/lease.mjs's own end() -- but bin/sudus.mjs's actual command wiring (lib/cli.mjs)
// never imports lib/mechanisms.mjs at all, only lib/lease.mjs's runEnd, so that side effect never
// ran in the shipped binary and `sudus end` never wrote a touched path into any definition. The
// registration is gone; lib/cli.mjs's endCommand (the smallest edit that could wire this in
// without touching lib/lease.mjs, which is plan 04's fix round's file right now) now calls
// applyTouch explicitly after the lease is gone.
//
// Finding 7 (Important): applyTouch used to recompute "changed" itself, comparing tree entries
// under each touched path between the lease's start snapshot and a fresh writeTreeFromPaths --
// a second, different rule for the same question lib/lease.mjs's touchOutcome (a single blob's
// git-hash-object, before vs. now) already answers. applyTouch now takes that outcome as a
// parameter and only classifies each of lease.touch by it; it computes nothing of its own.
//
// Finding 12 (Minor): my Task 7 report justified the old design by claiming it, unlike
// touchOutcome, supported a directory-shaped touch entry. That was wrong on inspection:
// writeTreeFromPaths lstat-s each path itself and throws on a directory (the exact defect finding
// 1 named for mechanism inputs), so the old applyTouch would have thrown a GitError for a
// directory touch path, not resolved it. Neither function ever supported one; the claim in the
// report is corrected in the "Fix round 1" section rather than edited in place, since the
// original text is the record of what was actually built and reviewed.
//
// Finding 4 (Important): when lease.target names no mechanism, or more than one, applyTouch used
// to throw, which -- now that end() removes the lease ref before running hooks -- would lose the
// change silently: the lease is already gone, so a caller catching the throw has nothing left to
// retry against. It now reports every such path as `unclaimed: [{path, reason}]` instead, and
// still writes the definition for whatever it *can* claim; the caller (lib/cli.mjs's endCommand)
// prints one `sudus: touch <path> not written: <reason>` line per unclaimed path and lets the
// command finish. `declare REQ`'s own predicate (plan 08) names the still-undeclared path later.
//
// Issue #14: a changed path that a declared input already covers (the input `src` covers
// `src/new.rs`) changes nothing the mechanism reads. Declaring it again only changed the
// definition digest, which made every receipt of the mechanism stale and left a file to commit,
// so it is reported as `covered: [{path, by}]` and the definition is written only for new paths.
export async function applyTouch(cwd, lease, outcome) {
  if (!lease || !Array.isArray(lease.touch) || lease.touch.length === 0) return { added: [], dropped: [], unclaimed: [], covered: [] };
  const dropped = [...outcome.unchanged];
  const changed = [...outcome.changed];
  if (changed.length === 0) return { added: [], dropped, unclaimed: [], covered: [] };
  const all = await readMechanisms(cwd);
  const names = Object.keys(all).filter((n) => all[n].definition.requirements.includes(lease.target)).sort();
  if (names.length !== 1) {
    const reason = names.length === 0 ? `no mechanism declares ${lease.target}` : `${names.length} mechanisms declare ${lease.target}: ${names.join(', ')}`;
    return { added: [], dropped, unclaimed: changed.map((path) => ({ path, reason })), covered: [] };
  }
  const name = names[0];
  const inputs = all[name].definition.inputs;
  const covered = changed.flatMap((path) => { const by = inputs.find((d) => isDeclared(path, [d])); return by ? [{ path, by }] : []; });
  const added = changed.filter((path) => !isDeclared(path, inputs));
  if (added.length) await declare(cwd, name, { ...all[name].definition, inputs: [...inputs, ...added] });
  return { added, dropped, unclaimed: [], covered };
}
