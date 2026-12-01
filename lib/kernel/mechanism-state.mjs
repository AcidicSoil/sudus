import { sha256, canonicalize, parseStrict } from '../canon.mjs';
import { validatePath, classify, matchGlob } from '../paths.mjs';
import { readdir, readFile } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { layoutOf } from '../layout.mjs';
import { readSpec } from '../spec.mjs';
import { git } from '../gitx.mjs';


export const MECHANISMS_DIR = '.sudus/mechanisms';
export class MechanismError extends Error {}
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REQ_ID = /^[A-Z][A-Z0-9]*-[0-9]{3,}$/;
const SECRET = /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL)/i;
const DEF_KEYS = ['command', 'cwd', 'inputs', 'documents', 'requirements', 'results', 'identity'];
const ID_KEYS = ['tools', 'env', 'image'];
// classify() subdivides the single "reserved paths" set the spec defines (section 2:
// ".sudus/**, docs/spec/**, docs/decisions.jsonl, AGENTS.md") into finer, mutually exclusive
// labels ('protected' for developer-owned paths like .sudus/settings.json, 'kernel-managed' for
// .sudus/mechanisms and docs/decisions.jsonl, 'output' for .sudus/output/**) with only the
// residual matched by RESERVED and none of the others left labelled 'reserved'. A mechanism input
// must be refused across the whole reserved set, not just the residual bucket, so every one of
// these four classify() outcomes counts here.
const KERNEL_OWNED = new Set(['reserved', 'protected', 'kernel-managed', 'output']);

export const definitionDigest = (def) => sha256(canonicalize(def));
// What decides what a check detects (spec revision 10): its command, working directory and
// results mode. Inputs, documents, the execution identity and the requirement list decide only
// when a receipt is current, so changing them leaves a mechanism review bound.
export const detectionDigest = (def) => sha256(canonicalize({ command: def.command, cwd: def.cwd, results: def.results }));

// Whether a requirement's review metadata binds the entry's definition. A review written before
// revision 10 carries only the full definition digest and binds that exact definition.
export function reviewHolds(rv, entry, REQ) {
  if (!rv || !entry.definition.requirements.includes(REQ)) return false;
  return rv.detectionDigest !== undefined ? rv.detectionDigest === detectionDigest(entry.definition) : rv.definitionDigest === entry.definitionDigest;
}

// The reviews a redeclare keeps: each that still holds under the new definition. A review from
// before revision 10 that bound the old definition first gains the old detection digest, so an
// unchanged command keeps it too.
export function carriedReviews(existing, definition) {
  if (!existing) return {};
  const next = { definition, definitionDigest: definitionDigest(definition) };
  const kept = {};
  for (const [REQ, rv] of Object.entries(existing.review)) {
    const known = rv.detectionDigest === undefined && rv.definitionDigest === existing.definitionDigest ? { ...rv, detectionDigest: detectionDigest(existing.definition) } : rv;
    if (reviewHolds(known, next, REQ)) kept[REQ] = known;
  }
  return kept;
}
export const reviewDigest = (review) => sha256(canonicalize(review));
const uniqSorted = (xs) => [...new Set(xs)].sort();
export const fail = (m) => { throw new MechanismError(m); };
export const path = (p) => { try { return validatePath(p); } catch (e) { fail(`invalid path ${JSON.stringify(p)}: ${e.message}`); } };
// Fix round 1 finding 3 (Important), and the carried obligation from plan 02's review the original
// Task 1 implementation missed: an inputs or documents entry names a literal path or a directory,
// never a glob. Without this, 'src/*.mjs' was silently accepted as a literal (nonexistent) path
// name, so the input snapshot it named covered nothing -- the declared "input" never actually
// matched the source files the developer meant.
const GLOB_CHARS = /[*?[]/;
const noGlob = (p) => { if (GLOB_CHARS.test(p)) fail(`glob metacharacter in path ${JSON.stringify(p)}: inputs and documents are literal paths, not globs`); return p; };

export function normalizeDefinition(raw, settings) {
  if (raw === null || typeof raw !== 'object') fail('definition must be an object');
  for (const k of Object.keys(raw)) if (!DEF_KEYS.includes(k)) fail(`unknown definition key ${k}`);
  if (typeof raw.command !== 'string' || raw.command.trim() === '') fail('command must be a non-empty string');
  const cwd = raw.cwd == null ? null : path(raw.cwd);
  const inputs = uniqSorted((raw.inputs ?? []).map(path).map(noGlob));
  if (inputs.length === 0) fail('inputs must name at least one path');
  const documents = uniqSorted((raw.documents ?? []).map(path).map(noGlob));
  for (const p of inputs) {
    if (KERNEL_OWNED.has(classify(p, settings))) fail(`reserved path ${p} cannot be an input`);
    if (settings.outside.some((g) => matchGlob(g, p))) fail(`outside path ${p} cannot be an input`);
  }
  for (const d of documents) {
    if (!inputs.includes(d)) fail(`document ${d} must also be an input`);
    if (settings.source.some((g) => matchGlob(g, d))) fail(`document ${d} lies below a source root`);
  }
  const requirements = uniqSorted(raw.requirements ?? []);
  if (requirements.length === 0) fail('requirements must name at least one requirement');
  for (const r of requirements) if (!REQ_ID.test(r)) fail(`${r} is not a requirement identifier`);
  const results = raw.results ?? null;
  if (results !== null && results !== 'per-requirement') fail('results is "per-requirement" or absent');
  const id = raw.identity ?? { tools: {}, env: [], image: null };
  for (const k of Object.keys(id)) if (!ID_KEYS.includes(k)) fail(`unknown identity key ${k}`);
  const tools = {};
  for (const [n, c] of Object.entries(id.tools ?? {})) {
    if (typeof c !== 'string' || !c) fail(`tool ${n} needs a version command`);
    if (SECRET.test(n)) fail(`secret-shaped tool name ${n}`);
    tools[n] = c;
  }
  const env = uniqSorted(id.env ?? []);
  for (const n of env) { if (typeof n !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) fail(`bad env name ${n}`); if (SECRET.test(n)) fail(`secret-shaped env name ${n}`); }
  const image = id.image ?? null;
  if (image !== null && typeof image !== 'string') fail('image is a string or null');
  return { command: raw.command, cwd, inputs, documents, requirements, results, identity: { tools, env, image } };
}

// Fix round 1 finding 9 (Minor): readMechanisms used to trust the JSON structurally (right top
// keys, `definition` and `review` present) without ever checking the definition's own closed
// shape, so a hand-edited or corrupted `.sudus/mechanisms/*.json` (a kernel-managed path: only
// `declare`/`reviewMechanism` may write it) with e.g. `"definition": {}` would flow straight into
// callers like check()/identitiesNow that assume a valid shape, and fail somewhere downstream with
// an unrelated error instead of the actual problem: this file breaches its own schema. This is a
// structural check only (closed key sets, basic types); it does not repeat normalizeDefinition's
// settings-dependent semantic checks (reserved/outside/source), which need a settings object this
// read-only function does not have.
function validDefinitionShape(def) {
  if (def === null || typeof def !== 'object' || Array.isArray(def)) return false;
  if (Object.keys(def).length !== DEF_KEYS.length || DEF_KEYS.some((k) => !Object.hasOwn(def, k))) return false;
  if (typeof def.command !== 'string' || def.command.trim() === '') return false;
  if (def.cwd !== null && typeof def.cwd !== 'string') return false;
  if (!Array.isArray(def.inputs) || def.inputs.length === 0 || !def.inputs.every((p) => typeof p === 'string')) return false;
  if (!Array.isArray(def.documents) || !def.documents.every((p) => typeof p === 'string')) return false;
  if (!Array.isArray(def.requirements) || def.requirements.length === 0 || !def.requirements.every((r) => typeof r === 'string' && REQ_ID.test(r))) return false;
  if (def.results !== null && def.results !== 'per-requirement') return false;
  const id = def.identity;
  if (id === null || typeof id !== 'object' || Array.isArray(id)) return false;
  if (Object.keys(id).length !== ID_KEYS.length || ID_KEYS.some((k) => !Object.hasOwn(id, k))) return false;
  if (id.tools === null || typeof id.tools !== 'object' || Array.isArray(id.tools) || !Object.values(id.tools).every((c) => typeof c === 'string')) return false;
  if (!Array.isArray(id.env) || !id.env.every((n) => typeof n === 'string')) return false;
  if (id.image !== null && typeof id.image !== 'string') return false;
  return true;
}

export async function readMechanisms(cwd) {
  let files;
  try { files = await readdir(join(cwd, layoutOf(cwd).mechanisms)); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
  const out = {};
  for (const f of files.filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort()) {
    const name = basename(f, '.json');
    let obj;
    try { obj = parseStrict(await readFile(join(cwd, layoutOf(cwd).mechanisms, f), 'utf8')); } catch (e) { fail(`${layoutOf(cwd).mechanisms}/${f} is not canonical JSON: ${e.message}`); }
    // Fix round 2 finding 2 (Minor): this message used to start with the literal word "sudus:"
    // itself; lib/cli.mjs's main() always prepends its own "sudus: " to whatever a command throws,
    // so a caller that let this MechanismError reach main() unwrapped printed a doubled "sudus:
    // sudus: ..." line. Every other refusal in this module (and the parallel fix in lib/cli.mjs's
    // decisionsCommand from plan 04's own Fix round 1 finding 10) is plain for the same reason.
    if (!NAME.test(name) || obj.schema !== 1 || !obj.definition || !obj.review || Object.keys(obj).length !== 3 || !validDefinitionShape(obj.definition)) {
      fail(`${layoutOf(cwd).mechanisms}/${f} is not a valid mechanism entry (kernel-managed path breach)`);
    }
    out[name] = { definition: obj.definition, definitionDigest: definitionDigest(obj.definition), review: obj.review, reviewDigest: reviewDigest(obj.review) };
  }
  return out;
}

// Review of 3.8.2: this picked domain files by a `^Prefix:` sniff and its own sort, so a byte
// order mark before the header hid a file's blocks from check while readSpec, which the frozen
// set and lint read, still had them. The block is the one readSpec resolves.
export async function requirementDigest(cwd, REQ) {
  const block = (await readSpec(cwd)).blocks.get(REQ);
  if (!block) fail(`${REQ} is not in docs/spec`);
  return { textDigest: block.textDigest, agreed: block.status?.kind === 'Agreed' };
}

export function reviewBinds(entry, REQ, textDigest) {
  const m = entry.review[REQ];
  return reviewHolds(m, entry, REQ) && m.textDigest === textDigest;
}

// Issue #31: the detection digest of the definition a receipt ran under. A receipt names only its
// definition digest, so the definition is found where the kernel wrote it: the entry itself, a
// review accepted against it, or the mechanism file's committed history. A history version counts
// only when its own digest equals the receipt's. Null when none holds it.
export async function receiptDetection(cwd, name, entry, digest) {
  if (digest === entry.definitionDigest) return detectionDigest(entry.definition);
  const known = Object.values(entry.review ?? {}).find((rv) => rv.definitionDigest === digest && rv.detectionDigest);
  if (known) return known.detectionDigest;
  const file = `${layoutOf(cwd).mechanisms}/${name}.json`;
  const commits = await git(['log', '--format=%H', '--', file], { cwd, expect: [0, 128] });
  if (commits.code !== 0) return null;
  for (const c of commits.stdout.split('\n').filter(Boolean)) {
    const shown = await git(['show', `${c}:${file}`], { cwd, expect: [0, 128] });
    if (shown.code !== 0) continue;
    let def;
    try { def = parseStrict(shown.stdout).definition; } catch { continue; }
    if (def && definitionDigest(def) === digest) return detectionDigest(def);
  }
  return null;
}

// Issue #31: the latest fail receipt for REQ that review mechanism accepts: a ran receipt of a
// mechanism in `names` that declares REQ, recording fail for REQ at `textDigest`, whose definition
// has that mechanism's current detection digest. `any` says whether REQ has a fail receipt at all.
export async function usableFailReceipt(cwd, log, mechanisms, REQ, textDigest, names = Object.keys(mechanisms)) {
  const fails = log.filter((r) => r.kind === 'receipt' && r.payload.status === 'ran' && r.payload.results.some((x) => x.requirement === REQ && x.result === 'fail'));
  const known = new Map();
  for (const r of [...fails].reverse()) {
    const name = r.payload.mechanism, entry = mechanisms[name];
    if (!names.includes(name) || !entry || !entry.definition.requirements.includes(REQ)) continue;
    if (r.payload.results.find((x) => x.requirement === REQ).text_digest !== textDigest) continue;
    const key = `${name} ${r.payload.definition_digest}`;
    if (!known.has(key)) known.set(key, await receiptDetection(cwd, name, entry, r.payload.definition_digest));
    if (known.get(key) === detectionDigest(entry.definition)) return { sha: r.sha, any: true };
  }
  return { sha: null, any: fails.length > 0 };
}
