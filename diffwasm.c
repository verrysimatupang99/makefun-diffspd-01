// WebAssembly core for the exact makefun-diff 1.0.0 algorithm.
// Freestanding C: the module exports memory plus solve_case(); solve.js copies
// one case's two UTF-8 texts in, calls solve_case, and decodes the patch bytes.

typedef unsigned char u8;
typedef unsigned int u32;
typedef int i32;
typedef unsigned long long u64;

#define KEEP 0
#define DELETE 1
#define INSERT 2

#define MAX_LINES 65536u
#define UNIQUE_CAP 131072u
#define TABLE_SIZE 262144u
#define TABLE_MASK (TABLE_SIZE - 1u)
#define ROWS 6144u
#define META_ENTRIES ((ROWS * (ROWS + 1u)) / 2u)
#define MAX_SEG 16384u
#define MAX_CHANGES 8192u

#define OLD_OFF 0x00100000u
#define OLD_CAP (6u * 1024u * 1024u)
#define NEW_OFF 0x00700000u
#define NEW_CAP (6u * 1024u * 1024u)
#define WORK_OFF 0x00d00000u
#define OUT_OFF 0x02000000u
#define OUT_CAP (12u * 1024u * 1024u)
#define META_OFF 0x03000000u
#define MEM_BYTES (META_OFF + META_ENTRIES * 4u + 4096u)

#define A_START (WORK_OFF)
#define A_LEN (A_START + MAX_LINES * 4u)
#define A_ID (A_LEN + MAX_LINES * 4u)
#define B_START (A_ID + MAX_LINES * 4u)
#define B_LEN (B_START + MAX_LINES * 4u)
#define B_ID (B_LEN + MAX_LINES * 4u)
#define KEYS (B_ID + MAX_LINES * 4u)
#define REP_OFF (KEYS + TABLE_SIZE * 4u)
#define REP_LEN (REP_OFF + UNIQUE_CAP * 4u)
#define REP_HASH (REP_LEN + UNIQUE_CAP * 4u)
#define XA (REP_HASH + UNIQUE_CAP * 4u)
#define XB (XA + (2u * (MAX_LINES + MAX_LINES) + 3u) * 4u)
#define RKIND (XB + (2u * (MAX_LINES + MAX_LINES) + 3u) * 4u)
#define RCOUNT (RKIND + MAX_SEG * 4u)
#define FKIND (RCOUNT + MAX_SEG * 4u)
#define FCOUNT (FKIND + MAX_SEG * 4u)
#define CHO (FCOUNT + MAX_SEG * 4u)
#define CHP (CHO + MAX_CHANGES * 4u)
#define CHD (CHP + MAX_CHANGES * 4u)
#define CHI (CHD + MAX_CHANGES * 4u)
#define HSTART (CHI + MAX_CHANGES * 4u)
#define HEND (HSTART + MAX_CHANGES * 4u)
#define WORK_END (HEND + MAX_CHANGES * 4u)
#define INTERN_COUNT_OFF WORK_END

static u8 *const mem = (u8 *)0;
static u32 fail;
static u32 outPos;

__attribute__((export_name("input_old_ptr")))
u32 input_old_ptr(void) { return OLD_OFF; }
__attribute__((export_name("input_new_ptr")))
u32 input_new_ptr(void) { return NEW_OFF; }
__attribute__((export_name("output_ptr")))
u32 output_ptr(void) { return OUT_OFF; }
__attribute__((export_name("input_capacity")))
u32 input_capacity(void) { return OLD_CAP; }
__attribute__((export_name("memory_bytes")))
u32 memory_bytes(void) { return MEM_BYTES; }

static u32 load32(u32 at) {
  return *(u32 *)(mem + at);
}

static void store32(u32 at, u32 v) {
  *(u32 *)(mem + at) = v;
}

static u32 mix32(u32 x) {
  x = (x ^ (x >> 16)) * 2246822519u;
  x = (x ^ (x >> 13)) * 3266489917u;
  return x ^ (x >> 16);
}

// A sampled hash. Equality is verified byte for byte on every hit, so a
// collision can cost time but never change the answer.
static u32 line_hash(u32 at, u32 len) {
  const u8 *s = mem + at;
  u32 h = len * 2654435761u;
  if (len != 0) {
    h ^= (u32)s[0] * 2246822519u;
    h ^= (u32)s[len - 1] * 3266489917u;
    h ^= (u32)s[len >> 1] * 668265263u;
    if (len > 7) h ^= (u32)s[(len * 3u) >> 2] * 374761393u;
    if (len > 15) {
      h ^= (u32)s[len >> 3] * 2246822519u;
      h ^= (u32)s[(len * 5u) >> 3] * 3266489917u;
    }
  }
  return mix32(h);
}

static int same_bytes(u32 a, u32 b, u32 len) {
  const u8 *x = mem + a;
  const u8 *y = mem + b;
  for (u32 i = 0; i < len; i++) {
    if (x[i] != y[i]) return 0;
  }
  return 1;
}

static i32 intern_line(u32 at, u32 len) {
  const u32 hash = line_hash(at, len);
  u32 slot = hash & TABLE_MASK;
  for (;;) {
    const u32 key = load32(KEYS + slot * 4u);
    if (key == 0) {
      const u32 id = load32(INTERN_COUNT_OFF);
      if (id >= UNIQUE_CAP) { fail = 3; return 0; }
      store32(KEYS + slot * 4u, id + 1u);
      store32(REP_OFF + id * 4u, at);
      store32(REP_LEN + id * 4u, len);
      store32(REP_HASH + id * 4u, hash);
      store32(INTERN_COUNT_OFF, id + 1u);
      return (i32)id;
    }
    const u32 id = key - 1u;
    if (load32(REP_HASH + id * 4u) == hash && load32(REP_LEN + id * 4u) == len &&
        same_bytes(load32(REP_OFF + id * 4u), at, len)) {
      return (i32)id;
    }
    slot = (slot + 1u) & TABLE_MASK;
  }
}

// Scan one byte string into newline-inclusive lines. Non-ASCII bytes make the
// case ineligible for the UTF-8 fast path (the JS exact path then handles it).
static u32 scan_text(u32 base, u32 len, u32 starts, u32 lens, u32 ids) {
  const u8 *s = mem + base;
  u32 count = 0;
  u32 start = 0;
  for (u32 i = 0; i < len; i++) {
    const u32 c = s[i];
    if (c & 0x80u) { fail = 2; return 0; }
    if (c != 10u) continue;
    if (count + 1u >= MAX_LINES) { fail = 3; return 0; }
    const u32 lineLen = i + 1u - start;
    const i32 id = intern_line(base + start, lineLen);
    if (fail) return 0;
    store32(starts + count * 4u, start);
    store32(lens + count * 4u, lineLen);
    store32(ids + count * 4u, (u32)id);
    count++;
    start = i + 1u;
  }
  if (start < len) {
    if (count + 1u >= MAX_LINES) { fail = 3; return 0; }
    const u32 lineLen = len - start;
    const i32 id = intern_line(base + start, lineLen);
    if (fail) return 0;
    store32(starts + count * 4u, start);
    store32(lens + count * 4u, lineLen);
    store32(ids + count * 4u, (u32)id);
    count++;
  }
  return count;
}

static void push_rev(u32 kindAt, u32 countAt, u32 *used, u32 kind, u32 count) {
  if (count == 0 || fail) return;
  const u32 n = *used;
  if (n != 0 && load32((u32)kindAt + (n - 1u) * 4u) == kind) {
    store32((u32)countAt + (n - 1u) * 4u, load32((u32)countAt + (n - 1u) * 4u) + count);
    return;
  }
  if (n >= MAX_SEG) { fail = 4; return; }
  store32((u32)kindAt + n * 4u, kind);
  store32((u32)countAt + n * 4u, count);
  *used = n + 1u;
}

static void append_run(u32 *used, u32 kind, u32 count) {
  push_rev(FKIND, FCOUNT, used, kind, count);
}

static void out_byte(u8 c) {
  if (outPos >= OUT_CAP) { fail = 5; return; }
  mem[OUT_OFF + outPos++] = c;
}

static void out_bytes(u32 at, u32 len) {
  if (len > OUT_CAP - outPos) { fail = 5; return; }
  u8 *d = mem + OUT_OFF + outPos;
  const u8 *s = mem + at;
  for (u32 i = 0; i < len; i++) d[i] = s[i];
  outPos += len;
}

static void out_lit(const char *s, u32 len) {
  if (len > OUT_CAP - outPos) { fail = 5; return; }
  u8 *d = mem + OUT_OFF + outPos;
  for (u32 i = 0; i < len; i++) d[i] = (u8)s[i];
  outPos += len;
}

static void out_dec(u32 v) {
  u8 tmp[10];
  u32 n = 0;
  do {
    tmp[n++] = (u8)('0' + (v % 10u));
    v /= 10u;
  } while (v != 0);
  while (n != 0) out_byte(tmp[--n]);
}

static void out_line(u32 base, u32 starts, u32 lens, u32 index, u8 op) {
  const u32 start = load32(starts + index * 4u);
  const u32 len = load32(lens + index * 4u);
  out_byte(op);
  out_bytes(base + start, len);
  if (len == 0 || mem[base + start + len - 1u] != 10u) out_lit("\n%\n", 3u);
}

// The deletion-first greedy Myers search. This is the recurrence in the
// reference, transformed to consumed-line counts. meta packs snake length in
// the high bits and 1/2 for deletion/insertion in the low bits.
static u32 diff_core(u32 n, u32 m) {
  const u32 maxEdit = n + m;
  if (maxEdit == 0) {
    store32(META_OFF, 0);
    return 0;
  }
  const u32 offset = maxEdit + 1u;

  store32(A_ID + n * 4u, 0xfffffffeu);
  store32(B_ID + m * 4u, 0xffffffffu);

  u32 x = 0, y = 0, snake = 0;
  while (load32(A_ID + x * 4u) == load32(B_ID + y * 4u)) {
    x++; y++; snake++;
  }
  store32(META_OFF, snake << 2);
  if (x >= n && y >= m) return 0;
  u32 prevBase = XA;
  u32 currBase = XB;
  store32(prevBase + offset * 4u, x);

  u32 finalD = 0, finalK = 0;
  int foundEnd = 0;
  for (u32 d = 1; d <= maxEdit; d++) {
    if (d >= ROWS) { fail = 6; return 0; }
    const u32 row = (d * (d + 1u)) >> 1;
    for (i32 kk = -(i32)d, j = 0; kk <= (i32)d; kk += 2, j++) {
      const i32 k = kk;
      const u32 at = offset + (u32)k;
      i32 xv = -1;
      u32 choice = 0;
      if (kk == -(i32)d) {
        const i32 xi = (i32)load32(prevBase + (at + 1u) * 4u);
        if (xi >= 0 && (i32)((u32)xi - (u32)k) <= (i32)m) { xv = xi; choice = INSERT; }
      } else if (kk == (i32)d) {
        const i32 xr = (i32)load32(prevBase + (at - 1u) * 4u);
        if (xr >= 0 && (u32)xr < n) { xv = xr + 1; choice = DELETE; }
      } else {
        const i32 xr = (i32)load32(prevBase + (at - 1u) * 4u);
        const i32 xi = (i32)load32(prevBase + (at + 1u) * 4u);
        const int canR = xr >= 0 && (u32)xr < n;
        const int canI = xi >= 0 && (i32)((u32)xi - (u32)k) <= (i32)m;
        if (canR && (!canI || xr + 1 >= xi)) { xv = xr + 1; choice = DELETE; }
        else if (canI) { xv = xi; choice = INSERT; }
      }
      if (xv < 0) {
        store32(currBase + at * 4u, 0xffffffffu);
        continue;
      }
      x = (u32)xv;
      y = (u32)((i32)x - k);
      snake = 0;
      while (load32(A_ID + x * 4u) == load32(B_ID + y * 4u)) {
        x++; y++; snake++;
      }
      store32(currBase + at * 4u, x);
      store32(META_OFF + (row + (u32)j) * 4u, (snake << 2) | choice);
      if (x >= n && y >= m) {
        finalD = d;
        finalK = (u32)k;
        foundEnd = 1;
        goto doneSearch;
      }
    }
    { const u32 t = prevBase; prevBase = currBase; currBase = t; }
  }
doneSearch:
  if (!foundEnd) { fail = 7; return 0; }

  // Backtrack exact snake lengths and edit choices into reverse runs.
  u32 revUsed = 0;
  i32 xback = (i32)n, yback = (i32)m;
  i32 kback = (i32)finalK;
  for (u32 d = finalD; d > 0; d--) {
    const u32 row = (d * (d + 1u)) >> 1;
    const u32 j = (u32)((kback + (i32)d) >> 1);
    const u32 packed = load32(META_OFF + (row + j) * 4u);
    const u32 s = packed >> 2;
    const u32 choice = packed & 3u;
    xback -= (i32)s;
    yback -= (i32)s;
    push_rev(RKIND, RCOUNT, &revUsed, KEEP, s);
    if (choice == DELETE) {
      xback--; kback--;
      push_rev(RKIND, RCOUNT, &revUsed, DELETE, 1);
    } else if (choice == INSERT) {
      yback--; kback++;
      push_rev(RKIND, RCOUNT, &revUsed, INSERT, 1);
    } else {
      fail = 8;
      return 0;
    }
  }
  push_rev(RKIND, RCOUNT, &revUsed, KEEP, load32(META_OFF) >> 2);
  return revUsed;
}

__attribute__((export_name("solve_case")))
i32 solve_case(u32 oldBytes, u32 newBytes) {
  fail = 0;
  outPos = 0;
  if (oldBytes > OLD_CAP || newBytes > NEW_CAP) return -1;
  if (WORK_END > OUT_OFF) return -9;

  // Clear the interner table. It is deliberately large and sparse; memory.fill
  // is the shape a wasm backend recognizes for this fixed-count zeroing loop.
  for (u32 i = 0; i < TABLE_SIZE; i++) store32(KEYS + i * 4u, 0);
  store32(INTERN_COUNT_OFF, 0);

  const u32 nAll = scan_text(OLD_OFF, oldBytes, A_START, A_LEN, A_ID);
  if (fail) return -(i32)fail;
  const u32 mAll = scan_text(NEW_OFF, newBytes, B_START, B_LEN, B_ID);
  if (fail) return -(i32)fail;

  u32 prefix = 0;
  while (prefix < nAll && prefix < mAll && load32(A_ID + prefix * 4u) == load32(B_ID + prefix * 4u)) prefix++;
  u32 suffix = 0;
  while (suffix < nAll - prefix && suffix < mAll - prefix &&
         load32(A_ID + (nAll - 1u - suffix) * 4u) == load32(B_ID + (mAll - 1u - suffix) * 4u)) suffix++;

  const u32 cn = nAll - prefix - suffix;
  const u32 cm = mAll - prefix - suffix;

  // diff_core expects the core at the start of the id arrays. For a nonzero
  // prefix the core is shifted in place; shifting ids (not lines) is linear in
  // the core length and keeps the search indexing simple and branch-free.
  if (prefix != 0) {
    for (u32 i = 0; i < cn; i++) store32(A_ID + i * 4u, load32(A_ID + (prefix + i) * 4u));
    for (u32 i = 0; i < cm; i++) store32(B_ID + i * 4u, load32(B_ID + (prefix + i) * 4u));
  }

  const u32 revUsed = diff_core(cn, cm);
  if (fail) return -(i32)fail;

  // Forward runs: global prefix, reversed backtracked core, global suffix.
  u32 runUsed = 0;
  append_run(&runUsed, KEEP, prefix);
  for (u32 z = revUsed; z > 0; z--) {
    const u32 i = z - 1u;
    append_run(&runUsed, load32(RKIND + i * 4u), load32(RCOUNT + i * 4u));
  }
  append_run(&runUsed, KEEP, suffix);

  // Change runs, exactly as the reference aggregates consecutive non-keeps.
  u32 changeCount = 0;
  u32 o = 0, p = 0, deleted = 0, inserted = 0;
  for (u32 i = 0; i < runUsed; i++) {
    const u32 kind = load32(FKIND + i * 4u);
    const u32 count = load32(FCOUNT + i * 4u);
    if (kind == KEEP) { o += count; p += count; continue; }
    if (changeCount == 0 ||
        load32(CHO + (changeCount - 1u) * 4u) + load32(CHD + (changeCount - 1u) * 4u) != o ||
        load32(CHP + (changeCount - 1u) * 4u) + load32(CHI + (changeCount - 1u) * 4u) != p) {
      if (changeCount >= MAX_CHANGES) return -10;
      store32(CHO + changeCount * 4u, o);
      store32(CHP + changeCount * 4u, p);
      store32(CHD + changeCount * 4u, 0);
      store32(CHI + changeCount * 4u, 0);
      changeCount++;
    }
    const u32 c = changeCount - 1u;
    if (kind == DELETE) {
      store32(CHD + c * 4u, load32(CHD + c * 4u) + count);
      o += count; deleted += count;
    } else {
      store32(CHI + c * 4u, load32(CHI + c * 4u) + count);
      p += count; inserted += count;
    }
  }

  // Group change runs at most six kept lines apart into hunks.
  u32 hunkCount = 0;
  for (u32 i = 0; i < changeCount; i++) {
    if (hunkCount != 0) {
      const u32 prev = load32(HEND + (hunkCount - 1u) * 4u) - 1u;
      const u32 gap = load32(CHO + i * 4u) - (load32(CHO + prev * 4u) + load32(CHD + prev * 4u));
      if (gap <= 6u) {
        store32(HEND + (hunkCount - 1u) * 4u, i + 1u);
        continue;
      }
    }
    if (hunkCount >= MAX_CHANGES) return -11;
    store32(HSTART + hunkCount * 4u, i);
    store32(HEND + hunkCount * 4u, i + 1u);
    hunkCount++;
  }

  out_lit("makefun-diff/1 old=", 19u);
  out_dec(nAll);
  out_lit(" new=", 5u);
  out_dec(mAll);
  out_lit(" hunks=", 7u);
  out_dec(hunkCount);
  out_lit(" deleted=", 9u);
  out_dec(deleted);
  out_lit(" inserted=", 10u);
  out_dec(inserted);
  out_byte('\n');

  for (u32 h = 0; h < hunkCount; h++) {
    const u32 first = load32(HSTART + h * 4u);
    const u32 last = load32(HEND + h * 4u) - 1u;
    const u32 fo = load32(CHO + first * 4u);
    const u32 fp = load32(CHP + first * 4u);
    const u32 lo = load32(CHO + last * 4u);
    const u32 lp = load32(CHP + last * 4u);
    const u32 ld = load32(CHD + last * 4u);
    const u32 li = load32(CHI + last * 4u);
    const u32 oldStart = fo > 3u ? fo - 3u : 0;
    const u32 newStart = fp - (fo - oldStart);
    const u32 remaining = nAll - (lo + ld);
    const u32 after = remaining < 3u ? remaining : 3u;
    const u32 oldEnd = lo + ld + after;
    const u32 newEnd = lp + li + after;

    out_lit("@ ", 2u);
    out_dec(oldStart + 1u);
    out_byte(' ');
    out_dec(oldEnd - oldStart);
    out_byte(' ');
    out_dec(newStart + 1u);
    out_byte(' ');
    out_dec(newEnd - newStart);
    out_byte('\n');

    u32 at = oldStart;
    const u32 endChange = load32(HEND + h * 4u);
    for (u32 ci = first; ci < endChange; ci++) {
      const u32 co = load32(CHO + ci * 4u);
      const u32 cp = load32(CHP + ci * 4u);
      const u32 cd = load32(CHD + ci * 4u);
      const u32 cin = load32(CHI + ci * 4u);
      for (; at < co; at++) out_line(OLD_OFF, A_START, A_LEN, at, '=');
      for (u32 q = 0; q < cd; q++) out_line(OLD_OFF, A_START, A_LEN, co + q, '-');
      for (u32 q = 0; q < cin; q++) out_line(NEW_OFF, B_START, B_LEN, cp + q, '+');
      at = co + cd;
    }
    for (; at < oldEnd; at++) out_line(OLD_OFF, A_START, A_LEN, at, '=');
  }
  if (fail) return -(i32)fail;
  return (i32)outPos;
}
