/**
 * Unit check for Swapped-In VIN rules (exact Sharing Level + chronology).
 * Run: node scripts/test-swapped-in.js
 */
function chron(fileName, dateKey, at) {
  const name = String(fileName || '');
  let day = 0;
  let month = 0;
  let seq = 1;
  const m = name.match(/(?:^|[^0-9])(\d{1,2})[.\-/](\d{1,2})(?:_(\d+))?(?=[^0-9]|$)/i)
    || name.match(/(\d{1,2})[.\-/](\d{1,2})(?:_(\d+))?/i);
  if (m) {
    day = Number(m[1]) || 0;
    month = Number(m[2]) || 0;
    seq = m[3] ? (Number(m[3]) || 1) : 1;
  }
  return { month, day, seq, at: Number(at) || 0, name: name.toLowerCase() };
}

function compare(a, b) {
  const ca = chron(a.fileName, a.date, a.at);
  const cb = chron(b.fileName, b.date, b.at);
  if (ca.month !== cb.month) return ca.month - cb.month;
  if (ca.day !== cb.day) return ca.day - cb.day;
  if (ca.seq !== cb.seq) return ca.seq - cb.seq;
  return ca.at - cb.at;
}

const files = [
  { fileName: 'RTL_10.11.xlsx', date: '2026-11-10', at: 10 },
  { fileName: 'RTL_9.11_2.xlsx', date: '2026-11-09', at: 1 },
  { fileName: 'RTL_1.11.xlsx', date: '2026-11-01', at: 99 },
  { fileName: 'RTL_9.11.xlsx', date: '2026-11-09', at: 50 },
  { fileName: 'RTL_5.11.xlsx', date: '2026-11-05', at: 2 },
].sort(compare);

const order = files.map((f) => f.fileName).join(' > ');
const expectOrder = 'RTL_1.11.xlsx > RTL_5.11.xlsx > RTL_9.11.xlsx > RTL_9.11_2.xlsx > RTL_10.11.xlsx';
if (order !== expectOrder) {
  console.error('chronology fail:', order);
  process.exit(1);
}

function isRES(share) {
  return String(share || '').trim() === 'Retail Electronic Sales';
}

function findSwap(hist) {
  if (!hist.length) return null;
  if (isRES(hist[0].share)) return null;
  for (let i = 1; i < hist.length; i += 1) {
    if (isRES(hist[i].share)) return { swap: hist[i], prior: hist[i - 1], first: hist[0] };
  }
  return null;
}

const cases = [
  {
    vin: 'RKLB30EE7T0048249',
    hist: [
      { label: '1.11', share: 'Retail Central' },
      { label: '5.11', share: 'Retail Electronic Sales' },
      { label: '9.11', share: 'Retail Electronic Sales' },
    ],
    expectSwap: '5.11',
    expectFrom: 'Retail Central',
  },
  {
    vin: 'MR2BE9B39T0180825',
    hist: [
      { label: '2.11', share: 'BIT Western' },
      { label: '8.11', share: 'Retail Electronic Sales' },
    ],
    expectSwap: '8.11',
    expectFrom: 'BIT Western',
  },
  {
    vin: 'ALWAYS',
    hist: [
      { label: '1.11', share: 'Retail Electronic Sales' },
      { label: '5.11', share: 'Retail Electronic Sales' },
    ],
    expectSwap: null,
  },
  {
    vin: 'NEVER',
    hist: [
      { label: '1.11', share: 'Retail Central' },
      { label: '5.11', share: 'Retail West' },
    ],
    expectSwap: null,
  },
];

for (const c of cases) {
  const found = findSwap(c.hist);
  if (c.expectSwap == null) {
    if (found) {
      console.error('should not swap', c.vin);
      process.exit(1);
    }
    continue;
  }
  if (!found || found.swap.label !== c.expectSwap || found.prior.share !== c.expectFrom) {
    console.error('swap mismatch', c.vin, found);
    process.exit(1);
  }
}

console.log('ok · chronology + swapped-in rules');
