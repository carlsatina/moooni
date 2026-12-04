/**
 * Minimal MaxMind DB writer for tests (format spec: https://maxmind.github.io/MaxMind-DB/): an IPv4 database with
 * 24-bit records whose data are small maps. Enough to exercise the real `maxmind` reader without shipping a
 * licensed GeoIP database in the repository.
 */
type Value = string | number | { [k: string]: Value } | Value[];

function ctrl(type: number, size: number): Buffer {
  const ext = type > 7;
  const head = (ext ? 0 : type << 5);
  let sizeBytes: number[] = [];
  let s = size;
  if (size >= 65821) { sizeBytes = [(size - 65821) >> 16, ((size - 65821) >> 8) & 255, (size - 65821) & 255]; s = 31; }
  else if (size >= 285) { sizeBytes = [((size - 285) >> 8) & 255, (size - 285) & 255]; s = 30; }
  else if (size >= 29) { sizeBytes = [size - 29]; s = 29; }
  return Buffer.from([head | s, ...(ext ? [type - 7] : []), ...sizeBytes]);
}

function uint(type: number, n: number | bigint): Buffer {
  let v = BigInt(n);
  const bytes: number[] = [];
  while (v > 0n) { bytes.unshift(Number(v & 255n)); v >>= 8n; }
  return Buffer.concat([ctrl(type, bytes.length), Buffer.from(bytes)]);
}

/** uint16 = 5, uint32 = 6, uint64 = 9 (extended). Plain numbers are written as uint32. */
function encode(v: Value, intType = 6): Buffer {
  if (typeof v === 'string') { const b = Buffer.from(v, 'utf8'); return Buffer.concat([ctrl(2, b.length), b]); }
  if (typeof v === 'number') return uint(intType, v);
  if (Array.isArray(v)) return Buffer.concat([ctrl(11, v.length), ...v.map((x) => encode(x))]);
  const entries = Object.entries(v);
  return Buffer.concat([ctrl(7, entries.length), ...entries.flatMap(([k, x]) => [encode(k), encode(x)])]);
}

const meta = (nodeCount: number): Buffer =>
  Buffer.concat([
    ctrl(7, 9),
    encode('binary_format_major_version'), uint(5, 2),
    encode('binary_format_minor_version'), uint(5, 0),
    encode('build_epoch'), uint(9, Math.floor(Date.now() / 1000)),
    encode('database_type'), encode('Moooni-Test-Country'),
    encode('description'), encode({ en: 'Test fixture' }),
    encode('ip_version'), uint(5, 4),
    encode('languages'), encode(['en']),
    encode('node_count'), uint(6, nodeCount),
    encode('record_size'), uint(5, 24),
  ]);

/** Builds a database mapping each IPv4 network (`a.b.c.d/len`) to its record. */
export function buildMmdb(networks: Record<string, { [k: string]: Value }>): Buffer {
  const EMPTY = -1;
  const nodes: [number, number][] = [[EMPTY, EMPTY]];
  const data: Buffer[] = [];
  let dataLen = 0;
  const leaves: { node: number; side: 0 | 1; offset: number }[] = [];
  for (const [cidr, record] of Object.entries(networks)) {
    const [ip, len] = cidr.split('/') as [string, string];
    const bits = ip.split('.').reduce((a, o) => (a << 8n) | BigInt(o), 0n);
    const enc = encode(record);
    const offset = dataLen;
    data.push(enc);
    dataLen += enc.length;
    let node = 0;
    for (let i = 0; i < Number(len); i++) {
      const side = Number((bits >> BigInt(31 - i)) & 1n) as 0 | 1;
      if (i === Number(len) - 1) { leaves.push({ node, side, offset }); break; }
      if (nodes[node]![side] === EMPTY) { nodes.push([EMPTY, EMPTY]); nodes[node]![side] = nodes.length - 1; }
      node = nodes[node]![side];
    }
  }
  const n = nodes.length;
  const records = nodes.map(([l, r]) => [l === EMPTY ? n : l, r === EMPTY ? n : r]);
  for (const leaf of leaves) records[leaf.node]![leaf.side] = n + 16 + leaf.offset;
  const tree = Buffer.alloc(n * 6);
  records.forEach(([l, r], i) => { tree.writeUIntBE(l!, i * 6, 3); tree.writeUIntBE(r!, i * 6 + 3, 3); });
  return Buffer.concat([tree, Buffer.alloc(16), ...data, Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'), meta(n)]);
}
