// makefun-diff 1.0.0 exact-output implementation, written for speed.
// The public contract is run(input) -> the patch string for { old, new }.

import { readFileSync } from 'node:fs';

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// The hot exact implementation is a small freestanding WebAssembly module
// (diffwasm.c in this repository). It works on newline-inclusive ASCII bytes.
// Anything it declines — non-ASCII text, an oversized case, or an unusually
// deep edit graph — falls through to the exact JavaScript implementation below.
const wasmInstance = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(new URL('./diffwasm.wasm', import.meta.url))),
);
const wasm = wasmInstance.exports;
const wasmMemory = new Uint8Array(wasm.memory.buffer);
const wasmEncoder = new TextEncoder();
const wasmDecoder = new TextDecoder();
const wasmOld = wasm.input_old_ptr();
const wasmNew = wasm.input_new_ptr();
const wasmOut = wasm.output_ptr();
const wasmInputCap = wasm.input_capacity();

function runWasm(input) {
  // Three UTF-8 bytes per code unit is the worst case; this bound also keeps
  // encodeInto's truncation impossible before the wasm scanner sees every byte.
  if (input.old.length > (wasmInputCap / 3) || input.new.length > (wasmInputCap / 3)) return undefined;
  const a = wasmEncoder.encodeInto(input.old, wasmMemory.subarray(wasmOld, wasmOld + wasmInputCap));
  const b = wasmEncoder.encodeInto(input.new, wasmMemory.subarray(wasmNew, wasmNew + wasmInputCap));
  if (a.written > wasmInputCap || b.written > wasmInputCap) return undefined;
  const len = wasm.solve_case(a.written, b.written);
  if (len <= 0) return undefined;
  return wasmDecoder.decode(wasmMemory.subarray(wasmOut, wasmOut + len));
}

// Scratch is shared between calls. The search itself is single-threaded, and retaining
// these buffers avoids a large allocation for every case.
let metaRows = 1024; // rows 0..1023 fit in meta
let meta = new Uint32Array((metaRows * (metaRows + 1)) >>> 1);
let xa = new Int32Array(1 << 17);
let xb = new Int32Array(1 << 17);

function ensureSearch(n, m, row) {
  const width = 2 * (n + m) + 3;
  if (xa.length < width) {
    let size = xa.length;
    while (size < width) size <<= 1;
    xa = new Int32Array(size);
    xb = new Int32Array(size);
  }
  if (row >= metaRows) {
    let rows = metaRows;
    while (row >= rows) rows <<= 1;
    const next = new Uint32Array((rows * (rows + 1)) >>> 1);
    next.set(meta.subarray(0, (metaRows * (metaRows + 1)) >>> 1));
    meta = next;
    metaRows = rows;
  }
}

function growInterner(intern) {
  const oldKeys = intern.keys;
  const oldSize = intern.size;
  intern.size <<= 1;
  intern.mask = intern.size - 1;
  intern.keys = new Uint32Array(intern.size);
  for (let i = 0; i < oldSize; i++) {
    const key = oldKeys[i];
    if (key === 0) continue;
    const u = key - 1;
    let at = intern.hashes[u] & intern.mask;
    while (intern.keys[at] !== 0) at = (at + 1) & intern.mask;
    intern.keys[at] = key;
  }
}

function mix32(x) {
  x = Math.imul(x ^ (x >>> 16), 2246822519);
  x = Math.imul(x ^ (x >>> 13), 3266489917);
  return (x ^ (x >>> 16)) >>> 0;
}

// A line hash samples a fixed handful of code units rather than walking the
// whole line. Exactness never depends on it: every same-length hit is checked
// with JavaScript's exact string equality below. The samples only make false
// probes rare; newline-ness is part of the key because it is part of a line.
function lineHash(line, newline) {
  const len = line.length;
  let h = Math.imul(len + newline * 65536, 2654435761);
  if (len !== 0) {
    h ^= Math.imul(line.charCodeAt(0), 2246822519);
    h ^= Math.imul(line.charCodeAt(len - 1), 3266489917);
    h ^= Math.imul(line.charCodeAt(len >> 1), 668265263);
    if (len > 7) h ^= Math.imul(line.charCodeAt((len * 3) >> 2), 374761393);
    if (len > 15) {
      h ^= Math.imul(line.charCodeAt(len >> 3), 2246822519);
      h ^= Math.imul(line.charCodeAt((len * 5) >> 3), 3266489917);
    }
  }
  return mix32(h);
}

function internLine(intern, line, newline) {
  if ((intern.count + 1) * 2 > intern.size) growInterner(intern);
  const hash = lineHash(line, newline);
  let at = hash & intern.mask;
  for (;;) {
    const key = intern.keys[at];
    if (key === 0) {
      const u = intern.count++;
      if (u >= intern.hashes.length) {
        const cap = intern.hashes.length << 1;
        const nh = new Uint32Array(cap);
        const nf = new Uint8Array(cap);
        nh.set(intern.hashes);
        nf.set(intern.newlines);
        intern.hashes = nh;
        intern.newlines = nf;
        intern.lines.length = cap;
      }
      intern.keys[at] = u + 1;
      intern.hashes[u] = hash;
      intern.newlines[u] = newline;
      intern.lines[u] = line;
      return u;
    }
    const u = key - 1;
    if (intern.hashes[u] === hash && intern.newlines[u] === newline && intern.lines[u] === line) return u;
    at = (at + 1) & intern.mask;
  }
}

function growLineArrays(side) {
  const cap = side.cap << 1;
  const ns = new Uint32Array(cap);
  const nl = new Uint32Array(cap);
  const ne = new Uint8Array(cap);
  const ni = new Uint32Array(cap);
  ns.set(side.starts); nl.set(side.lens); ne.set(side.newlines); ni.set(side.ids);
  side.cap = cap;
  side.starts = ns; side.lens = nl; side.newlines = ne; side.ids = ni;
}

function scanLines(text, intern) {
  // indexOf delegates the newline scan to V8's native string code. Starts and
  // lengths describe the line body only; `newlines` records whether the line's
  // own terminating "\n" was present, which is significant for equality.
  const side = {
    text,
    cap: Math.max(16, Math.ceil(text.length / 24) + 4),
    count: 0,
    starts: null,
    lens: null,
    newlines: null,
    ids: null,
  };
  side.starts = new Uint32Array(side.cap);
  side.lens = new Uint32Array(side.cap);
  side.newlines = new Uint8Array(side.cap);
  side.ids = new Uint32Array(side.cap);

  let start = 0;
  for (;;) {
    const at = text.indexOf('\n', start);
    if (at < 0) break;
    if (side.count === side.cap) growLineArrays(side);
    const len = at - start;
    side.starts[side.count] = start;
    side.lens[side.count] = len;
    side.newlines[side.count] = 1;
    side.ids[side.count] = internLine(intern, text.slice(start, at), 1);
    side.count++;
    start = at + 1;
  }
  if (start < text.length) {
    if (side.count === side.cap) growLineArrays(side);
    side.starts[side.count] = start;
    side.lens[side.count] = text.length - start;
    side.newlines[side.count] = 0;
    side.ids[side.count] = internLine(intern, text.slice(start), 0);
    side.count++;
  }
  if (side.count + 1 >= side.cap) growLineArrays(side);
  return side;
}

function prepare(oldText, newText) {
  // Size the open-addressed table for the expected line count so rehashing is
  // rare. A false estimate costs only probing correctness never does.
  let size = 1024;
  const estimate = Math.ceil((oldText.length + newText.length) / 24) + 4;
  while (size < estimate * 2) size <<= 1;
  const intern = {
    size,
    mask: size - 1,
    keys: new Uint32Array(size),
    count: 0,
    hashes: new Uint32Array(4096),
    newlines: new Uint8Array(4096),
    lines: new Array(4096),
  };
  const a = scanLines(oldText, intern);
  const b = scanLines(newText, intern);
  return { a, b, intern };
}

// Myers's greedy forward search in consumed-line coordinates, recording each
// step's exact snake length and whether its edit was a deletion or insertion.
// Bits in meta: low two bits are 1 for deletion and 2 for insertion; the rest
// are the exact length of the diagonal snake after that edit.
function search(aIds, bIds, a0, b0, n, m) {
  if (n === 0 && m === 0) { meta[0] = 0; return { finalD: 0, finalK: 0, endX: 0 }; }
  const maxEdit = n + m;
  const offset = maxEdit + 1;
  ensureSearch(n, m, 1023);
  const width = 2 * maxEdit + 3;
  let prev = xa;
  let curr = xb;

  // Distinct sentinels at the core ends let the snake loop test equality alone:
  // at most one side can be at its sentinel, and the two sentinels never match.
  aIds[a0 + n] = 0xfffffffe;
  bIds[b0 + m] = 0xffffffff;
  let x = 0;
  let y = 0;
  let snake = 0;
  while (aIds[a0 + x] === bIds[b0 + y]) {
    x++; y++; snake++;
  }
  meta[0] = snake << 2;
  if (x >= n && y >= m) return { finalD: 0, finalK: 0, endX: x };
  prev[offset] = x;

  for (let d = 1; d <= maxEdit; d++) {
    if (d >= metaRows) ensureSearch(n, m, d);
    const row = (d * (d + 1)) >>> 1;
    for (let k = -d, j = 0; k <= d; k += 2, j++) {
      let choice = 0;
      x = -1;
      if (k === -d) {
        const xi = prev[offset + k + 1];
        if (xi >= 0 && xi - k <= m) {
          x = xi;
          choice = INSERT;
        }
      } else if (k === d) {
        const xr = prev[offset + k - 1];
        if (xr >= 0 && xr < n) {
          x = xr + 1;
          choice = DELETE;
        }
      } else {
        const xr = prev[offset + k - 1];
        const xi = prev[offset + k + 1];
        const canR = xr >= 0 && xr < n;
        const canI = xi >= 0 && xi - k <= m;
        if (canR && (!canI || xr + 1 >= xi)) {
          x = xr + 1;
          choice = DELETE;
        } else if (canI) {
          x = xi;
          choice = INSERT;
        }
      }

      if (x < 0) {
        curr[offset + k] = -1;
        continue;
      }
      y = x - k;
      snake = 0;
      while (aIds[a0 + x] === bIds[b0 + y]) {
        x++; y++; snake++;
      }
      curr[offset + k] = x;
      meta[row + j] = (snake << 2) | choice;
      if (x >= n && y >= m) {
        return { finalD: d, finalK: k, endX: x };
      }
    }
    const t = prev; prev = curr; curr = t;
  }
  throw new Error('makefun-diff: the search ended without reaching both ends');
}

function coreRuns(aIds, bIds, a0, b0, n, m) {
  const saveA = aIds[a0 + n];
  const saveB = bIds[b0 + m];
  const found = search(aIds, bIds, a0, b0, n, m);
  aIds[a0 + n] = saveA;
  bIds[b0 + m] = saveB;
  const revKind = [];
  const revCount = [];
  const pushRev = (kind, count) => {
    if (count === 0) return;
    const last = revKind.length - 1;
    if (last >= 0 && revKind[last] === kind) revCount[last] += count;
    else { revKind.push(kind); revCount.push(count); }
  };

  let d = found.finalD;
  let k = found.finalK;
  let x = n;
  let y = m;
  while (d > 0) {
    const row = (d * (d + 1)) >>> 1;
    const j = (k + d) >>> 1;
    const packed = meta[row + j];
    const s = packed >>> 2;
    const choice = packed & 3;
    x -= s;
    y -= s;
    pushRev(KEEP, s);
    if (choice === DELETE) {
      x--;
      k--;
      pushRev(DELETE, 1);
    } else if (choice === INSERT) {
      y--;
      k++;
      pushRev(INSERT, 1);
    } else {
      throw new Error('makefun-diff: backtracking reached an empty edge');
    }
    d--;
  }
  const initial = meta[0] >>> 2;
  if (initial > 0) pushRev(KEEP, initial);

  const kind = [];
  const count = [];
  for (let i = revKind.length - 1; i >= 0; i--) {
    const last = kind.length - 1;
    if (last >= 0 && kind[last] === revKind[i]) count[last] += revCount[i];
    else { kind.push(revKind[i]); count.push(revCount[i]); }
  }
  return { kind, count };
}

// A stable-anchor decomposition of the core. Lines occurring exactly once in
// each text form a chain; only diagonal runs of at least TRUST_RUN such lines
// are forced as keeps. A singleton unique line can still be ambiguous with a
// repeated boilerplate line in a swap, but a consecutive unique block is a
// much stronger witness. Every gap between those witnesses is still diffed by
// the exact deletion-first Myers search above.
const TRUST_RUN = 4;

function appendRunTo(kind, count, k, c) {
  if (c === 0) return;
  const last = kind.length - 1;
  if (last >= 0 && kind[last] === k) count[last] += c;
  else { kind.push(k); count.push(c); }
}

function anchoredCoreRuns(a, b, intern, a0, b0, cn, cm) {
  const kind = [];
  const count = [];
  if (cn === 0 && cm === 0) return { kind, count };

  const unique = intern.count;
  const oldUses = new Uint32Array(unique);
  const newUses = new Uint32Array(unique);
  const newPos = new Int32Array(unique);
  for (let i = 0; i < cn; i++) oldUses[a.ids[a0 + i]]++;
  for (let i = 0; i < cm; i++) {
    const id = b.ids[b0 + i];
    newUses[id]++;
    if (newUses[id] === 1) newPos[id] = i;
  }

  const capacity = Math.min(cn, cm);
  const pairA = new Int32Array(capacity);
  const pairB = new Int32Array(capacity);
  let pairCount = 0;
  for (let i = 0; i < cn; i++) {
    const id = a.ids[a0 + i];
    if (oldUses[id] === 1 && newUses[id] === 1) {
      pairA[pairCount] = i;
      pairB[pairCount] = newPos[id];
      pairCount++;
    }
  }

  // Longest increasing chain in the new positions. suffixLen[i] is the longest
  // chain starting at pair i; scanning left to right then chooses the earliest
  // old-side index that can complete each remaining length. That is the same
  // old-side-first tie shape as the reference search, and (just as important)
  // it avoids letting a smaller new position overwrite an earlier old anchor.
  const bit = new Int32Array(cm + 3);
  const suffixLen = new Int32Array(pairCount);
  let longest = 0;
  for (let i = pairCount - 1; i >= 0; i--) {
    const pos = pairB[i];
    const rev = cm + 1 - pos;
    let best = 0;
    for (let x = rev - 1; x > 0; x -= x & -x) if (bit[x] > best) best = bit[x];
    const len = best + 1;
    suffixLen[i] = len;
    for (let x = rev; x <= cm + 2; x += x & -x) if (len > bit[x]) bit[x] = len;
    if (len > longest) longest = len;
  }

  const anchorA = new Int32Array(longest);
  const anchorB = new Int32Array(longest);
  let anchorCount = 0;
  let need = longest;
  let lastPos = -1;
  for (let i = 0; i < pairCount && need > 0; i++) {
    const pos = pairB[i];
    if (pos > lastPos && suffixLen[i] >= need) {
      anchorA[anchorCount] = pairA[i];
      anchorB[anchorCount] = pos;
      anchorCount++;
      lastPos = pos;
      need--;
    }
  }

  let prevA = 0;
  let prevB = 0;
  let z = 0;
  const diffGap = (endA, endB) => {
    const ga = endA - prevA;
    const gb = endB - prevB;
    if (ga === 0 && gb === 0) return;
    const r = coreRuns(a.ids, b.ids, a0 + prevA, b0 + prevB, ga, gb);
    for (let i = 0; i < r.kind.length; i++) appendRunTo(kind, count, r.kind[i], r.count[i]);
  };

  while (z < anchorCount) {
    let end = z + 1;
    while (end < anchorCount && anchorA[end] === anchorA[end - 1] + 1 && anchorB[end] === anchorB[end - 1] + 1) end++;
    const runLen = end - z;
    if (runLen >= TRUST_RUN) {
      diffGap(anchorA[z], anchorB[z]);
      appendRunTo(kind, count, KEEP, runLen);
      prevA = anchorA[end - 1] + 1;
      prevB = anchorB[end - 1] + 1;
    }
    z = end;
  }
  diffGap(cn, cm);
  return { kind, count };
}

function lineOf(side, index) {
  const body = side.text.slice(side.starts[index], side.starts[index] + side.lens[index]);
  return side.newlines[index] === 1 ? `${body}\n` : body;
}

function pushWritten(out, op, side, index) {
  const start = side.starts[index];
  const body = side.text.slice(start, start + side.lens[index]);
  if (side.newlines[index] === 1) out.push(op, body, '\n');
  else out.push(op, body, '\n%\n');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const fast = runWasm(input);
  if (fast !== undefined) return fast;

  const { a, b, intern } = prepare(input.old, input.new);
  const n = a.count;
  const m = b.count;

  let prefix = 0;
  while (prefix < n && prefix < m && a.ids[prefix] === b.ids[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix &&
         a.ids[n - 1 - suffix] === b.ids[m - 1 - suffix]) suffix++;

  const cn = n - prefix - suffix;
  const cm = m - prefix - suffix;
  const core = coreRuns(a.ids, b.ids, prefix, prefix, cn, cm);
  const kind = [];
  const count = [];
  const appendRun = (k, c) => appendRunTo(kind, count, k, c);
  appendRun(KEEP, prefix);
  for (let i = 0; i < core.kind.length; i++) appendRun(core.kind[i], core.count[i]);
  appendRun(KEEP, suffix);

  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < kind.length; i++) {
    const k = kind[i];
    const c = count[i];
    if (k === KEEP) {
      o += c;
      p += c;
      continue;
    }
    let ch = changes.length === 0 ? undefined : changes[changes.length - 1];
    if (ch === undefined || ch.o + ch.dels !== o || ch.p + ch.ins !== p) {
      ch = { o, p, dels: 0, ins: 0 };
      changes.push(ch);
    }
    if (k === DELETE) {
      ch.dels += c;
      o += c;
      deleted += c;
    } else {
      ch.ins += c;
      p += c;
      inserted += c;
    }
  }

  const hunks = [];
  for (const c of changes) {
    const h = hunks.length === 0 ? undefined : hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) pushWritten(out, '=', a, at);
      for (let i = 0; i < c.dels; i++) pushWritten(out, '-', a, c.o + i);
      for (let i = 0; i < c.ins; i++) pushWritten(out, '+', b, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) pushWritten(out, '=', a, at);
  }
  return out.join('');
}

// Test/benchmark access to the implementation pieces; not used by run().
export const _internals = { prepare, coreRuns, lineOf };
