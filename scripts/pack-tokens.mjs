// Only the ordinary-text o200k vocabulary and Unicode 16 split rules ship at runtime.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { MAX_TOKEN_BYTES } from '../lib/o200k.mjs';

const require = createRequire(import.meta.url);
const root = resolve(dirname(require.resolve('gpt-tokenizer/encoding/o200k_base')), '../..');
const unicode = require(root + '/cjs/encodingParams/unicode16Data.js');
const { O200K_TOKEN_SPLIT_REGEX: split } = require(root + '/cjs/encodingParams/constants.js');
const pattern = (split.nativeRegex ?? split).source
  .replaceAll('\\p{Lu}\\p{Lt}\\p{Lm}\\p{Lo}\\p{M}', unicode.UNICODE_16_O200K_UPPER_RANGES)
  .replaceAll('\\p{Ll}\\p{Lm}\\p{Lo}\\p{M}', unicode.UNICODE_16_O200K_LOWER_RANGES)
  .replaceAll('\\p{L}', unicode.UNICODE_16_LETTER_RANGES)
  .replaceAll('\\p{N}', unicode.UNICODE_16_NUMBER_RANGES);
const rows = readFileSync(root + '/data/o200k_base.tiktoken', 'utf8').trim().split(/\r?\n/);
const records = rows.map((row, rank) => {
  const [encoded, index] = row.split(' ');
  const bytes = Buffer.from(encoded, 'base64');
  if (Number(index) !== rank || !bytes.length || bytes.length > MAX_TOKEN_BYTES) throw Error('Invalid token ' + rank);
  return Buffer.concat([Buffer.of(bytes.length), bytes]);
});
const packed = Buffer.concat([Buffer.from(pattern + '\0'), ...records]);
writeFileSync(new URL('../lib/o200k.gz', import.meta.url), gzipSync(packed, { level: 9 }));
