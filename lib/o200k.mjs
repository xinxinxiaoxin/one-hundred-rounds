import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

export const MAX_TOKEN_BYTES = 128;

// A rank is the position of a length-prefixed byte sequence in o200k.gz.
// Index into the original bytes instead of allocating 200k JS strings and a Map.
function vocabulary(data, start) {
  const offsets = new Uint32Array(199998);
  const slots = new Uint32Array(1 << 19);
  const mask = slots.length - 1;
  function bucket(bytes, from, to) {
    let hash = 2166136261;
    for (let i = from; i < to; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
    return hash & mask;
  }
  let pos = start;
  for (let rank = 0; rank < offsets.length; rank++) {
    const length = data[pos];
    if (!length) throw Error('Invalid o200k vocabulary');
    // Single bytes need no lookup when only counting tokens.
    if (length > 1) {
      let slot = bucket(data, pos + 1, pos + 1 + length);
      while (slots[slot]) slot = (slot + 1) & mask;
      slots[slot] = rank;
      offsets[rank] = pos;
    }
    pos += length + 1;
  }
  if (pos !== data.length) throw Error('Incomplete o200k vocabulary');
  return function lookup(bytes, from, to) {
    const length = to - from;
    if (length > MAX_TOKEN_BYTES) return 0;
    let slot = bucket(bytes, from, to);
    while (slots[slot]) {
      const rank = slots[slot];
      const offset = offsets[rank];
      if (data[offset] === length) {
        let i = 0;
        while (i < length && data[offset + 1 + i] === bytes[from + i]) i++;
        if (i === length) return rank;
      }
      slot = (slot + 1) & mask;
    }
    return 0;
  };
}

// Count byte-pair merges without constructing a token array. The tree stores
// the cheapest adjacent pair in each range. Ties always go to the left.
function mergeCounter(lookup) {
  const capacity = 1 << 15; // An 8192-unit chunk occupies at most 24576 UTF-8 bytes.
  const next = new Uint16Array(capacity);
  const prev = new Uint16Array(capacity);
  const tree = new Uint32Array(capacity * 2);
  const none = 0xffffffff;
  function update(index, rank) {
    if (tree[index] === rank) return;
    tree[index] = rank;
    while (index > 1) {
      index >>= 1;
      const best = Math.min(tree[index * 2], tree[index * 2 + 1]);
      if (tree[index] === best) break;
      tree[index] = best;
    }
  }
  return (bytes, start, end) => {
    let count = end - start;
    if (count === 1 || lookup(bytes, start, end)) return 1;
    const leaves = 1 << (32 - Math.clz32(count - 1));
    const base = leaves - start;
    for (let i = start; i < end - 1; i++) {
      prev[i + 1] = i;
      next[i] = i + 1;
      tree[base + i] = lookup(bytes, i, i + 2) || none;
    }
    next[end - 1] = end;
    tree.fill(none, base + end - 1, leaves * 2);
    for (let i = leaves - 1; i; i--) tree[i] = Math.min(tree[i * 2], tree[i * 2 + 1]);
    while (tree[1] !== none) {
      let node = 1;
      while (node < leaves) node = tree[node * 2] === tree[1] ? node * 2 : node * 2 + 1;
      const i = node - base;
      const right = next[i];
      next[i] = next[right];
      prev[next[i]] = i;
      count--;
      update(base + right, none);
      if (i > start) update(base + prev[i], lookup(bytes, prev[i], next[i]) || none);
      update(node, next[i] === end ? none : lookup(bytes, i, next[next[i]]) || none);
    }
    return count;
  };
}

export function loadCounter() {
  const data = gunzipSync(readFileSync(new URL('./o200k.gz', import.meta.url)));
  const end = data.indexOf(0);
  const split = new RegExp(data.toString('utf8', 0, end), 'gu');
  const countPiece = mergeCounter(vocabulary(data, end + 1));
  return text => {
    if (!text) return 0;
    const bytes = Buffer.from(text);
    const ascii = bytes.length === text.length;
    const counts = text.length > 128 ? new Map() : null;
    let pos = 0, total = 0;
    for (const part of text.match(split)) {
      const end = pos + (ascii ? part.length : Buffer.byteLength(part));
      let count = counts?.get(part);
      if (count === undefined) {
        count = countPiece(bytes, pos, end);
        counts?.set(part, count);
      }
      total += count;
      pos = end;
    }
    return total;
  };
}
