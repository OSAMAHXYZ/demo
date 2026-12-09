/**
 * Reserved Orders dataset builder.
 * Queue ranking is a replaceable stand-in — swap calculateQueueNumber
 * when the real queue algorithm is provided. Do not hardcode queue numbers.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { BoOrderLookup } = require('./scripts/bo-order-lookup');

const DEFAULT_STATUSES = [
    'تم الفوترة',
    'الغاء',
    'موظف',
    'محجوز',
    'انتظار تحويل',
    'انتظار رد الضيف',
    'efc',
    'b2c',
    'التزام زميل اخر',
    'DB',
    'ابيان',
    'ان اساين',
    'Payment',
    'In progress',
    'Cancelled'
];
// Employees choose only one of these three; a note is required with every choice.
const EMPLOYEE_STATUSES = ['Payment', 'In progress', 'Cancelled'];

let STATUSES = DEFAULT_STATUSES.slice();
let STATUS_SET = new Set(STATUSES.map((s) => s.toLowerCase()));

function syncStatusCache(list) {
    const cleaned = [];
    const seen = new Set();
    (list || []).forEach((item) => {
        const text = cleanText(item);
        if (!text) return;
        const key = text.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        cleaned.push(text);
    });
    if (!cleaned.length) cleaned.push(...DEFAULT_STATUSES);
    STATUSES = cleaned;
    STATUS_SET = new Set(STATUSES.map((s) => s.toLowerCase()));
    return STATUSES.slice();
}

function getStatuses() {
    return STATUSES.slice();
}

function isKnownStatus(value) {
    return STATUS_SET.has(String(value || '').trim().toLowerCase());
}

function pushSourceLabel(source) {
    const key = String(source || '').trim().toLowerCase();
    if (key === 'report-sheet-admin' || key === 'report-sheet') {
        return 'Report Sheet admin (report-sheet/admin.html)';
    }
    if (key === 'reserved-admin' || key === 'reserved-orders-admin') {
        return 'Reserved Orders admin (reserved-orders-admin.html)';
    }
    if (key === 'admin-push') return 'Admin push';
    return source || 'Unknown push page';
}

const COL = { order: 5, assign: 6, product: 8, suffix: 9, vin: 11, exterior: 12, interior: 13, searchArea: 15 };

function pad2(n) {
    return String(n).padStart(2, '0');
}

function saudiDateParts(date) {
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Riyadh',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(date);
    const get = (type) => (parts.find((part) => part.type === type) || {}).value || '00';
    return {
        year: get('year'),
        month: get('month'),
        day: get('day'),
        hour: get('hour'),
        minute: get('minute'),
        second: get('second')
    };
}

function localStamp(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const p = saudiDateParts(date);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

function displayStamp(date) {
    if (!(date instanceof Date) || Number.isNaN(date.getTime())) return '';
    const p = saudiDateParts(date);
    let h = Number(p.hour);
    const ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return `${p.day}/${p.month}/${p.year} ${pad2(h)}:${p.minute} ${ap} (Saudi)`;
}

function parseLocalStamp(value) {
    const m = String(value || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
    if (!m) return null;
    const date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    if (date.getFullYear() !== +m[1] || date.getMonth() !== +m[2] - 1 || date.getDate() !== +m[3]) return null;
    return date;
}

function parseDottedDmy(value) {
    if (typeof value !== 'string') return null;
    const s = value.trim();
    const m = s.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([AaPp][Mm]))?)?$/);
    if (!m) return null;
    const day = +m[1];
    const month = +m[2];
    const year = +m[3];
    let hh = m[4] != null ? +m[4] : 0;
    const mi = m[5] != null ? +m[5] : 0;
    const ss = m[6] != null ? +m[6] : 0;
    const ap = (m[7] || '').toLowerCase();
    if (ap === 'pm' && hh < 12) hh += 12;
    if (ap === 'am' && hh === 12) hh = 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hh > 23 || mi > 59 || ss > 59) return null;
    const date = new Date(year, month - 1, day, hh, mi, ss);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date;
}

function serialToLocalDate(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 20000 || n > 80000) return null;
    const utc = new Date(Math.round((n - 25569) * 86400 * 1000));
    if (Number.isNaN(utc.getTime())) return null;
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(), utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds());
}

function parseExcelDate(value) {
    if (value == null || value === '') return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return new Date(value.getFullYear(), value.getMonth(), value.getDate(), value.getHours(), value.getMinutes(), value.getSeconds());
    }
    if (typeof value === 'number') return serialToLocalDate(value);
    const text = String(value).trim();
    if (!text) return null;
    const dotted = parseDottedDmy(text);
    if (dotted) return dotted;
    const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
    if (slash) {
        const day = +slash[1];
        const month = +slash[2];
        const year = +slash[3];
        const hh = slash[4] != null ? +slash[4] : 0;
        const mi = slash[5] != null ? +slash[5] : 0;
        const ss = slash[6] != null ? +slash[6] : 0;
        const date = new Date(year, month - 1, day, hh, mi, ss);
        if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) return date;
    }
    if (/^\d+(\.\d+)?$/.test(text)) return serialToLocalDate(Number(text));
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
    if (iso) {
        const year = +iso[1];
        const month = +iso[2];
        const day = +iso[3];
        const hh = iso[4] != null ? +iso[4] : 0;
        const mi = iso[5] != null ? +iso[5] : 0;
        const ss = iso[6] != null ? +iso[6] : 0;
        const date = new Date(year, month - 1, day, hh, mi, ss);
        if (date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day) return date;
    }
    return null;
}

function normalizeVin(value) {
    return String(value == null ? '' : value).trim().toUpperCase().replace(/\s+/g, '');
}

function cleanText(value) {
    const text = String(value == null ? '' : value).trim();
    return text;
}

function normalizePayment(value) {
    const raw = cleanText(value);
    if (!raw) return { kind: 'unknown', label: 'UNKNOWN', hours: 48 };
    const folded = raw.toLowerCase().replace(/[_./-]+/g, ' ').replace(/\s+/g, ' ').trim();
    const bank = /\b(bank|banking|finance|financing|loan|credit|aljuf)\b|تمويل|بنك|مصرف/.test(folded);
    const cash = /\b(cash|cod)\b|نقد/.test(folded);
    if (bank && !cash) return { kind: 'bank', label: raw, hours: 72 };
    if (cash) return { kind: 'cash', label: raw, hours: 48 };
    // Sales-type codes (01, 13, …) and other sheet values count as Other, not Unknown.
    return { kind: 'other', label: raw, hours: 48 };
}

function normalizeStatus(value) {
    const text = cleanText(value);
    if (!text) return 'محجوز';
    const hit = STATUSES.find((s) => s.toLowerCase() === text.toLowerCase());
    return hit || 'محجوز';
}

function unzip(buffer) {
    const files = new Map();
    let eocd = -1;
    const start = Math.max(0, buffer.length - 66000);
    for (let i = buffer.length - 22; i >= start; i--) {
        if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Could not read the Excel file.');
    const count = buffer.readUInt16LE(eocd + 10);
    let cursor = buffer.readUInt32LE(eocd + 16);
    for (let n = 0; n < count; n++) {
        if (buffer.readUInt32LE(cursor) !== 0x02014b50) break;
        const method = buffer.readUInt16LE(cursor + 10);
        const compSize = buffer.readUInt32LE(cursor + 20);
        const nameLen = buffer.readUInt16LE(cursor + 28);
        const extraLen = buffer.readUInt16LE(cursor + 30);
        const commentLen = buffer.readUInt16LE(cursor + 32);
        const localOffset = buffer.readUInt32LE(cursor + 42);
        const name = buffer.slice(cursor + 46, cursor + 46 + nameLen).toString('utf8');
        const localNameLen = buffer.readUInt16LE(localOffset + 26);
        const localExtraLen = buffer.readUInt16LE(localOffset + 28);
        const dataStart = localOffset + 30 + localNameLen + localExtraLen;
        const compressed = buffer.slice(dataStart, dataStart + compSize);
        const raw = method === 0 ? compressed : zlib.inflateRawSync(compressed);
        files.set(name.replace(/\\/g, '/'), raw);
        cursor += 46 + nameLen + extraLen + commentLen;
    }
    return files;
}

function xmlText(value) {
    return String(value || '')
        .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
        .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
}

function columnIndex(letters) {
    let n = 0;
    for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
    return n - 1;
}

function sharedStrings(xml) {
    const out = [];
    String(xml || '').split(/<si\b[^>]*>/).slice(1).forEach((block) => {
        const body = block.split('</si>')[0];
        const parts = [];
        const re = /<t[^>]*>([\s\S]*?)<\/t>/g;
        let match;
        while ((match = re.exec(body))) parts.push(xmlText(match[1]));
        out.push(parts.join(''));
    });
    return out;
}

function parseSheetXml(xml, strings) {
    const rows = [];
    const rowRe = /<row\b[^>]*\br="(\d+)"[^>]*>([\s\S]*?)<\/row>/g;
    let rowMatch;
    while ((rowMatch = rowRe.exec(xml))) {
        const row = [];
        const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
        let cellMatch;
        while ((cellMatch = cellRe.exec(rowMatch[2]))) {
            const attrs = cellMatch[1];
            const body = cellMatch[2] || '';
            const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
            if (!ref) continue;
            const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || '';
            let value = '';
            if (type === 'inlineStr') {
                const parts = [];
                const re = /<t[^>]*>([\s\S]*?)<\/t>/g;
                let text;
                while ((text = re.exec(body))) parts.push(xmlText(text[1]));
                value = parts.join('');
            } else {
                const raw = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
                if (raw == null) value = '';
                else if (type === 's') value = strings[Number(raw)] || '';
                else if (type === 'str') value = xmlText(raw);
                else if (/^-?\d+(\.\d+)?$/.test(raw)) value = Number(raw);
                else value = xmlText(raw);
            }
            row[columnIndex(ref)] = value;
        }
        rows[Number(rowMatch[1]) - 1] = row;
    }
    return rows.map((row) => row || []);
}

function readXlsxGrids(buffer) {
    const files = unzip(buffer);
    const workbook = files.get('xl/workbook.xml');
    if (!workbook) throw new Error('Could not read the Excel workbook.');
    const workbookXml = workbook.toString('utf8');
    const rels = (files.get('xl/_rels/workbook.xml.rels') || Buffer.from('')).toString('utf8');
    const strings = sharedStrings((files.get('xl/sharedStrings.xml') || Buffer.from('')).toString('utf8'));
    const targets = new Map();
    const relRe = /<Relationship\b[^>]*\bId="([^"]+)"[^>]*\bTarget="([^"]+)"/g;
    let rel;
    while ((rel = relRe.exec(rels))) targets.set(rel[1], rel[2]);
    const sheets = [];
    const sheetRe = /<sheet\b[^>]*\bname="([^"]+)"[^>]*\br:id="([^"]+)"/g;
    let sheet;
    while ((sheet = sheetRe.exec(workbookXml))) {
        const target = String(targets.get(sheet[2]) || '').replace(/^\/?xl\//, '');
        const path = target.startsWith('xl/') ? target : `xl/${target}`;
        const xml = files.get(path);
        sheets.push({ name: xmlText(sheet[1]), grid: xml ? parseSheetXml(xml.toString('utf8'), strings) : [] });
    }
    return sheets;
}

function parseCsvGrid(buffer) {
    let text = buffer.toString('utf8');
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) text = buffer.toString('utf16le');
    else if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
            if (ch === '"') {
                if (text[i + 1] === '"') { cell += '"'; i += 1; }
                else quoted = false;
            } else cell += ch;
        } else if (ch === '"') quoted = true;
        else if (ch === ',' || ch === '\t' || ch === ';') { row.push(cell); cell = ''; }
        else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
        else if (ch !== '\r') cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows;
}

function sheetGridsFromBuffer(buffer) {
    const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (buf.length >= 2 && buf[0] === 0x50 && buf[1] === 0x4b) return readXlsxGrids(buf);
    return [{ name: 'المحجوز E-Sales', grid: parseCsvGrid(buf) }];
}

function pickReservedSheet(sheets) {
    let best = null;
    let bestScore = 0;
    (sheets || []).forEach((sheet) => {
        const name = String(sheet.name || '').toLowerCase().replace(/\s+/g, ' ');
        const reserved = name.includes('المحجوز') || name.includes('محجوز');
        const esales = name.includes('e-sales') || name.includes('esales') || name.includes('e sales');
        const score = reserved && esales ? 2 : reserved ? 1 : 0;
        if (score > bestScore) {
            best = sheet;
            bestScore = score;
        }
    });
    return best;
}

function headerText(value) {
    return String(value == null ? '' : value).toLowerCase().replace(/\s+/g, ' ').trim();
}

function findHeaderIndex(patterns, headers) {
    for (let i = 0; i < headers.length; i++) {
        const text = headerText(headers[i]);
        if (!text) continue;
        if (patterns.some((p) => p.test(text))) return i;
    }
    return -1;
}

function findHeaderByPriority(groups, headers) {
    for (let g = 0; g < groups.length; g++) {
        const index = findHeaderIndex(groups[g], headers);
        if (index >= 0) return index;
    }
    return -1;
}

function parseAgingDays(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
    const text = String(value).trim();
    if (!text || text === '—' || text === '-') return null;
    // Reject interior/color codes like "Black 20" / "NEUTRAL BEIGE 40" — those are not ages.
    if (/[A-Za-z]/.test(text) && !/\b(age|day|days|d)\b/i.test(text) && !/^-?\d+(\.\d+)?\s*(d|day|days)?$/i.test(text)) {
        return null;
    }
    const match = text.match(/-?\d+/);
    if (!match) return null;
    const days = Number(match[0]);
    return Number.isFinite(days) ? days : null;
}

/** RTL Stock age for a VIN: Allocation Ageing first, then NDC GR Age. Never Interior Color (col K). */
function rtlAgeFromFields(fields) {
    const list = fields || [];
    const norm = (label) => String(label || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const valueOf = (pred) => {
        const hit = list.find((field) => pred(norm(field && field.label)));
        if (!hit) return '';
        const text = cleanText(hit.value);
        return !text || text === '—' ? '' : text;
    };
    const primary = valueOf((label) => /allocation\s*age/.test(label) || /vin\s*allocation\s*age/.test(label));
    const fallback = valueOf((label) => /ndc\s*gr\s*age/.test(label) || /^stock\s*age$/.test(label) || /^ageing$/.test(label) || /^aging$/.test(label));
    const raw = primary || fallback;
    const days = parseAgingDays(raw);
    return { raw: raw || '', days };
}

/** RTL usage text by header label (Vehicle Usage / Usage Description) — not a fixed column letter. */
function rtlUsageFromFields(fields) {
    const list = fields || [];
    const norm = (label) => String(label || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const pick = (...preds) => {
        for (const pred of preds) {
            const hit = list.find((field) => pred(norm(field && field.label)));
            if (!hit) continue;
            const text = cleanText(hit.value);
            if (text && text !== '—') return text;
        }
        return '';
    };
    return pick(
        (label) => /vehicle\s*usage/.test(label),
        (label) => label === 'usage description' || label === 'usage descr' || label === 'usage',
        (label) => /usage\s*descr/.test(label)
    );
}

function pickRtlSheet(sheets) {
    const list = sheets || [];
    return list.find((sheet) => /rtl/i.test(String(sheet && sheet.name || ''))) || list[0] || null;
}

/** RTL Stock: the VIN is in column E. Another column is used only when column E holds no VIN at all. */
function rtlVinColumn(grid, headerIdx, headers) {
    const eIndex = columnIndex('E');
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const vin = normalizeVin(cell(grid[r] || [], eIndex));
        if (vin && /^[A-HJ-NPR-Z0-9]{11,17}$/i.test(vin)) return eIndex;
    }
    return findHeaderIndex([/\bvin\b/, /chassis/, /رقم الهيكل/], headers);
}

function indexRtlAging(sheets) {
    const map = new Map();
    const sheet = pickRtlSheet(sheets);
    if (!sheet) return map;
    const grid = sheet.grid || [];
    const headerIdx = detectHeaderRow(grid);
    const headers = grid[headerIdx] || [];
    const vinCol = rtlVinColumn(grid, headerIdx, headers);
    const ageCol = findHeaderByPriority([
        [/vin\s*allocation\s*ag[ei]ing/, /allocation\s*ag[ei]ing/, /allocation\s*age/],
        [/ndc\s*gr\s*age/, /^ag[ei]ing$/, /^age$/, /stock\s*age/]
    ], headers);
    const ndcAgeCol = findHeaderByPriority([[/ndc\s*gr\s*age/]], headers);
    const vinIndex = vinCol >= 0 ? vinCol : columnIndex('E');
    // Never fall back to column K — current RTL stock puts Interior Color there.
    const ageIndex = ageCol >= 0 ? ageCol : -1;
    const ndcIndex = ndcAgeCol >= 0 ? ndcAgeCol : columnIndex('W');
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const line = grid[r] || [];
        const vin = normalizeVin(cell(line, vinIndex));
        if (!vin || map.has(vin)) continue;
        const days = (ageIndex >= 0 ? parseAgingDays(cell(line, ageIndex)) : null)
            ?? parseAgingDays(cell(line, ndcIndex));
        if (days == null) continue;
        map.set(vin, days);
    }
    return map;
}

function pickSalesRawSheet(sheets) {
    const list = sheets || [];
    return list.find((sheet) => /raw\s*data|row\s*data|rowdata|sales/i.test(String(sheet && sheet.name || '')))
        || list[0]
        || null;
}

function fieldsDescription(fields) {
    return (fields || [])
        .map((field) => {
            const label = cleanText(field && field.label);
            const value = cleanText(field && field.value);
            if (!label || !value || value === '—') return '';
            return `${label}: ${value}`;
        })
        .filter(Boolean)
        .join(' · ');
}

/** Full RTL Stock row per VIN — used when a reserved VIN disappears from the live push. */
function indexRtlStockRows(sheets) {
    const map = new Map();
    const sheet = pickRtlSheet(sheets);
    if (!sheet) return map;
    const grid = sheet.grid || [];
    const headerIdx = detectHeaderRow(grid);
    const headers = grid[headerIdx] || [];
    const vinCol = rtlVinColumn(grid, headerIdx, headers);
    const vinIndex = vinCol >= 0 ? vinCol : columnIndex('E');
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const line = grid[r] || [];
        const vin = normalizeVin(cell(line, vinIndex));
        if (!vin || !/^[A-HJ-NPR-Z0-9]{11,17}$/i.test(vin) || map.has(vin)) continue;
        const fields = rowFields(headers, line);
        map.set(vin, {
            sheetName: sheet.name || 'RTL',
            rowIndex: r + 1,
            fields,
            description: fieldsDescription(fields),
            searchArea: cleanText(cell(line, columnIndex('B'))) || cleanText(cell(line, columnIndex('A'))),
            product: cleanText(cell(line, findHeaderIndex([/^product$/i, /^model$/i], headers)))
        });
    }
    return map;
}

/**
 * Sales Raw by VIN. Column V = invoice / delivery date (blank V ⇒ open proforma).
 * Matches report-sheet Sales Raw convention.
 */
function indexSalesRawByVin(sheets) {
    const map = new Map();
    const sheet = pickSalesRawSheet(sheets);
    if (!sheet) return map;
    const grid = sheet.grid || [];
    const headerIdx = detectHeaderRow(grid);
    const headers = grid[headerIdx] || [];
    const vinCol = findHeaderIndex([/\bvin\b/, /chassis/, /رقم الهيكل/, /vehicle\s*identification/], headers);
    const colV = columnIndex('V');
    const colA = columnIndex('A');
    const colP = columnIndex('P');
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const line = grid[r] || [];
        if (!(line || []).some((value) => cleanText(value))) continue;
        let vin = vinCol >= 0 ? normalizeVin(cell(line, vinCol)) : '';
        if (!vin || !/^[A-HJ-NPR-Z0-9]{11,17}$/i.test(vin)) {
            for (let i = 0; i < line.length; i++) {
                if (i === colA || i === colP || i === colV) continue;
                const candidate = normalizeVin(cell(line, i));
                if (candidate && /^[A-HJ-NPR-Z0-9]{11,17}$/i.test(candidate)) {
                    vin = candidate;
                    break;
                }
            }
        }
        if (!vin || map.has(vin)) continue;
        const invoiceParsed = parseExcelDate(cell(line, colV));
        const fields = rowFields(headers, line);
        map.set(vin, {
            sheetName: sheet.name || 'Sales Raw',
            rowIndex: r + 1,
            salesman: cleanText(cell(line, colA)),
            hasInvoice: Boolean(invoiceParsed),
            invoiceDate: invoiceParsed ? localStamp(invoiceParsed) : '',
            invoiceDisplay: invoiceParsed ? displayStamp(invoiceParsed) : cleanText(cell(line, colV)),
            proformaDate: (() => {
                const parsed = parseExcelDate(cell(line, colP));
                return parsed ? displayStamp(parsed) : cleanText(cell(line, colP));
            })(),
            fields,
            description: fieldsDescription(fields)
        });
    }
    return map;
}

function classifyRemovedOrder(order, rtlMap, salesMap) {
    const vin = normalizeVin(order && order.vin);
    const rtl = vin ? rtlMap.get(vin) : null;
    const sales = vin ? salesMap.get(vin) : null;
    let soldKind = 'untracked';
    let soldLabel = 'Removed';
    if (sales && sales.hasInvoice) {
        soldKind = 'delivered';
        soldLabel = 'Delivered';
    } else if (sales || rtl) {
        soldKind = 'proforma';
        soldLabel = 'Proforma';
    }
    const now = new Date();
    return {
        key: order.key || (vin ? `vin:${vin}` : ''),
        vin: vin || order.vin || '',
        orderNumber: order.orderNumber || '',
        salesAdvisor: order.salesAdvisor || '',
        customerName: order.customerName || '',
        vehicle: order.vehicle || '',
        modelYear: order.modelYear || '',
        exterior: order.exterior || '',
        interior: order.interior || '',
        status: order.status || '',
        lastStatus: order.status || '',
        paymentLabel: order.paymentLabel || '',
        removed: true,
        sold: true,
        soldKind,
        soldLabel,
        removedAt: now.toISOString(),
        removedDisplay: displayStamp(now),
        rtlFound: Boolean(rtl),
        salesFound: Boolean(sales),
        rtlSheetName: rtl ? rtl.sheetName : '',
        rtlRowIndex: rtl ? rtl.rowIndex : null,
        rtlDescription: rtl ? rtl.description : '',
        rtlSearchArea: rtl ? rtl.searchArea : '',
        rtlRow: rtl ? rtl.fields : [],
        salesSheetName: sales ? sales.sheetName : '',
        salesRowIndex: sales ? sales.rowIndex : null,
        salesDescription: sales ? sales.description : '',
        invoiceDate: sales ? sales.invoiceDisplay : '',
        proformaDate: sales ? sales.proformaDate : '',
        salesRow: sales ? sales.fields : [],
        history: Array.isArray(order.history) ? order.history.slice() : [],
        statusNote: order.statusNote || '',
        statusNoteBy: order.statusNoteBy || '',
        statusChangedAt: order.statusChangedAt || '',
        statusChangedBy: order.statusChangedBy || ''
    };
}

function reconcileLiveOrders(previousOrders, builtOrders) {
    const previous = previousOrders || [];
    const built = builtOrders || [];
    const removed = previous.filter((order) => order && !pushedOrderMatches(order, built));
    return { orders: built, removed };
}

function detectHeaderRow(grid) {
    const limit = Math.min(grid.length, 40);
    for (let r = 0; r < limit; r++) {
        const row = grid[r] || [];
        const joined = row.map((cell) => headerText(cell)).join(' | ');
        if (/vin|chassis|order|payment|advisor|assign|created|customer/.test(joined) || joined.includes('محجوز') || joined.includes('طلب')) {
            return r;
        }
    }
    return 0;
}

function cell(row, index) {
    if (index == null || index < 0) return '';
    return (row || [])[index];
}

function filledCell(value) {
    if (value == null || value === '') return '';
    if (typeof value === 'number') return Number.isFinite(value) ? value : '';
    return String(value).trim();
}

function columnLetter(index) {
    let n = index + 1;
    let text = '';
    while (n > 0) {
        const rem = (n - 1) % 26;
        text = String.fromCharCode(65 + rem) + text;
        n = Math.floor((n - 1) / 26);
    }
    return text;
}

function formatFieldValue(label, value) {
    if (value == null || String(value).trim() === '') return '';
    if (/date/i.test(label)) {
        const parsed = parseExcelDate(value);
        if (parsed) {
            const shown = displayStamp(parsed);
            return localStamp(parsed).endsWith('T00:00:00') ? shown.replace(/ 12:00 AM$/, '') : shown;
        }
    }
    if (typeof value === 'number') return String(value);
    return cleanText(value);
}

function rowFields(headers, line) {
    const width = Math.max((headers || []).length, (line || []).length);
    const fields = [];
    for (let i = 0; i < width; i++) {
        const label = cleanText(headers[i]) || columnLetter(i);
        const value = formatFieldValue(headers[i] || label, cell(line, i));
        if (!cleanText(headers[i]) && !value) continue;
        fields.push({ label, col: columnLetter(i), value: value || '—' });
    }
    return fields;
}

function isReservedOrderFileLayout(headers) {
    const list = headers || [];
    const productCol = findHeaderIndex([/^product$/i, /^model$/i], list);
    const vinCol = findHeaderIndex([/\bvin\b/, /chassis/, /رقم الهيكل/], list);
    const yearCol = findHeaderIndex([/model\s*year/, /^year$/], list);
    const joined = list.map((header) => headerText(header)).join(' | ');
    // Reserved Order File: Product/year before VIN (e.g. D year, E product, I VIN).
    // Stock E-Sales: Product at I, VIN at L.
    if (productCol >= 0 && vinCol >= 0 && productCol < vinCol && productCol <= columnIndex('F')) return true;
    if (yearCol >= 0 && vinCol >= 0 && yearCol < vinCol && yearCol <= columnIndex('E')) return true;
    if (/order\s*no/.test(joined) && /exterior\s*color/.test(joined) && /interior\s*color/.test(joined)) return true;
    return false;
}

function extractReservedOrderFileRows(grid) {
    const headerIdx = detectHeaderRow(grid);
    const headers = grid[headerIdx] || [];
    const vinCol = findHeaderIndex([/\bvin\b/, /chassis/, /رقم الهيكل/], headers);
    const orderCol = findHeaderIndex([/order\s*(no|number|#)?/, /sales\s*order/, /رقم الطلب/, /^bo$/], headers);
    const customerCol = findHeaderIndex([/^name$/, /customer\s*name/, /customer/, /guest/, /العميل/], headers);
    const productCol = findHeaderIndex([/^product$/i, /^model$/i, /vehicle/], headers);
    const suffixCol = findHeaderIndex([/^sfx$/i, /^suffix$/i, /alj\s*suffix/i, /au\s*suffix/i, /^order$/i], headers);
    const yearCol = findHeaderIndex([/model\s*year/, /^year$/], headers);
    const exteriorCol = findHeaderIndex([/exterior/, /ext(erior)?\s*color/], headers);
    const interiorCol = findHeaderIndex([/interior/, /int(erior)?\s*color/], headers);
    const expiryCol = findHeaderByPriority([
        [/expir/, /انتهاء/, /صلاحية/],
        [/valid\s*(until|to|thru)/, /reservation\s*end/]
    ], headers);
    const rows = [];
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const line = grid[r] || [];
        if (!line.some((v) => cleanText(v))) continue;
        // The Reserved Order File has a fixed layout: A salesman, B customer, C order number, D model year,
        // E product, F ALJ suffix, G exterior, H interior, I VIN, J expiry date.
        rows.push({
            rowIndex: r + 1,
            vin: cell(line, columnIndex('I')),
            orderNumber: cell(line, columnIndex('C')),
            vehicle: cell(line, columnIndex('E')),
            suffix: cell(line, columnIndex('F')),
            exterior: cell(line, columnIndex('G')),
            interior: cell(line, columnIndex('H')),
            modelYear: cell(line, columnIndex('D')),
            salesAdvisor: cleanText(cell(line, columnIndex('A'))),
            customerName: cell(line, columnIndex('B')),
            createdRaw: '',
            assignRaw: '',
            paymentRaw: '',
            statusRaw: '',
            expiryRaw: cell(line, columnIndex('J')),
            searchArea: '',
            shareLevel: '',
            reservationAge: '',
            fields: rowFields(headers, line),
            reservedFileLayout: true
        });
    }
    return { headerIdx, rows };
}

function extractReservedRows(grid) {
    const headerIdx = detectHeaderRow(grid);
    const headers = grid[headerIdx] || [];
    if (isReservedOrderFileLayout(headers)) return extractReservedOrderFileRows(grid);
    const vinCol = findHeaderIndex([/\bvin\b/, /chassis/, /رقم الهيكل/], headers);
    const orderCol = findHeaderIndex([/order\s*(no|number|#)?/, /sales\s*order/, /رقم الطلب/, /^bo$/], headers);
    const customerCol = findHeaderIndex([/customer\s*name/, /customer/, /guest/, /العميل/], headers);
    const createdCol = findHeaderIndex([/created\s*date/, /order\s*created/, /order\s*date/, /creation/], headers);
    const paymentCol = findHeaderIndex([/payment\s*type/, /payment/, /finance\s*type/, /طريقة الدفع/], headers);
    const salesTypeCol = findHeaderIndex([/sales\s*type/, /نوع البيع/, /طريقة البيع/], headers);
    const statusCol = findHeaderIndex([/^status$/, /current\s*status/, /الحالة/], headers);
    // Reservation expiry lives in the Reserved File; it is stored there as a
    // real date. Found by header name so the exact column can move.
    const expiryCol = findHeaderByPriority([
        [/expir/, /انتهاء/, /صلاحية/],
        [/valid\s*(until|to|thru)/, /reservation\s*end/]
    ], headers);

    const rows = [];
    for (let r = headerIdx + 1; r < grid.length; r++) {
        const line = grid[r] || [];
        if (!line.some((v) => cleanText(v))) continue;
        if (cleanText(cell(line, columnIndex('I'))).toLowerCase() === 'product' && /model year/i.test(cleanText(cell(line, columnIndex('K'))))) continue;
        rows.push({
            rowIndex: r + 1,
            vin: cell(line, vinCol >= 0 ? vinCol : COL.vin),
            orderNumber: cell(line, orderCol >= 0 ? orderCol : COL.order),
            vehicle: cell(line, columnIndex('I')),
            suffix: cell(line, columnIndex('J')),
            exterior: cell(line, columnIndex('M')),
            interior: cell(line, columnIndex('N')),
            modelYear: cell(line, columnIndex('K')),
            salesAdvisor: cell(line, columnIndex('T')),
            customerName: customerCol >= 0 ? cell(line, customerCol) : '',
            createdRaw: createdCol >= 0 ? cell(line, createdCol) : '',
            assignRaw: cell(line, columnIndex('G')),
            paymentRaw: paymentCol >= 0
                ? cell(line, paymentCol)
                : (salesTypeCol >= 0 ? cell(line, salesTypeCol) : cell(line, columnIndex('U'))),
            statusRaw: statusCol >= 0 ? cell(line, statusCol) : '',
            expiryRaw: expiryCol >= 0 ? cell(line, expiryCol) : '',
            searchArea: filledCell(cell(line, columnIndex('B'))) || filledCell(cell(line, columnIndex('A'))),
            shareLevel: cell(line, columnIndex('C')),
            reservationAge: cell(line, columnIndex('P')),
            fields: rowFields(headers, line)
        });
    }
    return { headerIdx, rows };
}

function boColumn(headers, patterns) {
    return findHeaderIndex(patterns, headers);
}

function indexBackOrder(boRows, boHeaders) {
    const headers = boHeaders && boHeaders.length ? boHeaders : Object.keys((boRows && boRows[0]) || {});
    const vinCol = boColumn(headers, [/\bvin\b/, /chassis/, /رقم الهيكل/]);
    const orderCol = boColumn(headers, [/order\s*(no|number|#)?/, /sales\s*order/, /رقم الطلب/]);
    const advisorCol = boColumn(headers, [/sales\s*advisor/, /advisor/, /salesman/, /consultant/]);
    const customerCol = boColumn(headers, [/customer\s*name/, /customer/, /guest/]);
    const paymentCol = boColumn(headers, [/payment\s*type/, /payment/, /finance/]);
    const assignCol = boColumn(headers, [/assign(?:ment|ed)?\s*date/, /order\s*assign/, /allocation\s*date/]);
    const createdCol = boColumn(headers, [/created\s*date/, /order\s*created/, /reservation/]);
    const vehicleCol = boColumn(headers, [/product/, /model/, /vehicle/]);
    const yearCol = boColumn(headers, [/model\s*year/, /\byear\b/]);
    const exteriorCol = boColumn(headers, [/exterior/, /ext(erior)?\s*color/]);
    const interiorCol = boColumn(headers, [/interior/, /int(erior)?\s*color/]);
    const byVin = new Map();
    const byOrder = new Map();

    function read(row, index, key) {
        if (index >= 0 && headers[index] != null && row[headers[index]] != null && row[headers[index]] !== '') return row[headers[index]];
        if (row[key] != null && row[key] !== '') return row[key];
        return '';
    }

    (boRows || []).forEach((row, index) => {
        const item = {
            index,
            vin: normalizeVin(read(row, vinCol, 'vin')),
            orderNumber: cleanText(read(row, orderCol, 'orderNumber')),
            salesAdvisor: cleanText(read(row, advisorCol, 'salesAdvisor')),
            customerName: cleanText(read(row, customerCol, 'customerName')),
            paymentRaw: read(row, paymentCol, 'payment'),
            assignRaw: read(row, assignCol, 'assignDate'),
            createdRaw: read(row, createdCol, 'createdDate'),
            vehicle: cleanText(read(row, vehicleCol, 'vehicle')),
            modelYear: cleanText(read(row, yearCol, 'modelYear')),
            exterior: cleanText(read(row, exteriorCol, 'exterior')),
            interior: cleanText(read(row, interiorCol, 'interior'))
        };
        if (item.vin) byVin.set(item.vin, item);
        if (item.orderNumber) byOrder.set(item.orderNumber.toLowerCase(), item);
    });
    return { byVin, byOrder };
}

function prefer(primary, fallback) {
    const a = cleanText(primary);
    return a || cleanText(fallback);
}

function compareQueuePlaceholder(a, b) {
    const ad = parseLocalStamp(a.assignDate);
    const bd = parseLocalStamp(b.assignDate);
    if (ad && bd && ad.getTime() !== bd.getTime()) return ad.getTime() - bd.getTime();
    if (ad && !bd) return -1;
    if (!ad && bd) return 1;
    return String(a.vin || '').localeCompare(String(b.vin || ''));
}

const queueRankCache = new WeakMap();

/**
 * Temporary queue rank. Replace this whole function with the real algorithm.
 * Stand-in: earlier Order Assign Date ranks first; missing dates go last; VIN breaks ties.
 * Returns a 1-based position. It does not invent a fixed queue number.
 */
function calculateQueueNumber(order, allOrders) {
    let ranked = queueRankCache.get(allOrders);
    if (!ranked) {
        ranked = allOrders.slice().sort(compareQueuePlaceholder);
        queueRankCache.set(allOrders, ranked);
    }
    const index = ranked.findIndex((item) => item.key === order.key);
    return index < 0 ? null : index + 1;
}

function getNextThreeOrders(order, allOrders) {
    return (allOrders || [])
        .filter((item) => item && item.key !== order.key && item.queueNumber != null && order.queueNumber != null && item.queueNumber < order.queueNumber)
        .sort((a, b) => b.queueNumber - a.queueNumber)
        .slice(0, 3)
        .sort((a, b) => a.queueNumber - b.queueNumber)
        .map((item) => ({
            queueNumber: item.queueNumber,
            orderNumber: item.orderNumber,
            vin: item.vin,
            vehicle: item.vehicle,
            customerName: item.customerName,
            salesAdvisor: item.salesAdvisor,
            paymentLabel: item.paymentLabel
        }));
}

function orderTokens(order) {
    const tokens = new Set();
    if (!order) return tokens;
    if (order.key) tokens.add(String(order.key));
    const vin = normalizeVin(order.vin);
    if (vin && vin !== 'VIN NOT FOUND') tokens.add(`vin:${vin}`);
    const orderNo = cleanText(order.orderNumber).toLowerCase();
    if (orderNo && orderNo !== 'no order') tokens.add(`order:${orderNo}`);
    return tokens;
}

function pushedOrderMatches(order, pushed) {
    const tokens = orderTokens(order);
    if (!tokens.size) return false;
    return (pushed || []).some((item) => {
        const other = orderTokens(item);
        for (const token of tokens) if (other.has(token)) return true;
        return false;
    });
}

function applyQueue(orders) {
    const list = orders.map((order) => ({ ...order, queueNumber: calculateQueueNumber(order, orders) }));
    return list.map((order) => ({ ...order, ahead: getNextThreeOrders(order, list) }));
}

function reservedExpiryFields(row) {
    const parsed = parseExcelDate(row && row.expiryRaw);
    if (parsed) return { expiryDate: localStamp(parsed), expiryDisplay: displayStamp(parsed) };
    const text = cleanText(row && row.expiryRaw);
    if (!text || text === '—' || text === '-' || /^n\/?a$/i.test(text)) return null;
    return { expiryDate: '', expiryDisplay: text };
}

/** Fill blank expiry/deadline from assign/timer + payment hours. Never clears status/notes. */
function ensureOrderExpiry(order) {
    if (!order || typeof order !== 'object') return order;
    const blank = (value) => {
        const text = cleanText(value);
        return !text || text === '—' || text === '-' || /^n\/?a$/i.test(text);
    };
    const hasExpiry = !blank(order.expiryDate) || !blank(order.expiryDisplay);
    const hasDeadline = !blank(order.deadline);
    if (hasExpiry && hasDeadline) return order;
    if (!hasExpiry && hasDeadline) {
        order.expiryDate = order.expiryDate || order.deadline;
        const parsed = parseLocalStamp(order.deadline);
        if (parsed && blank(order.expiryDisplay)) order.expiryDisplay = displayStamp(parsed);
        return order;
    }
    const hours = Number(order.paymentHours);
    const start = parseLocalStamp(order.assignDate)
        || parseLocalStamp(order.timerStartedAt)
        || parseLocalStamp(order.createdDate);
    if (!start || !Number.isFinite(hours) || hours <= 0) return order;
    const end = new Date(start.getTime() + hours * 3600000);
    const stamp = localStamp(end);
    if (blank(order.expiryDate)) order.expiryDate = stamp;
    if (blank(order.expiryDisplay)) order.expiryDisplay = displayStamp(end);
    if (blank(order.deadline)) order.deadline = stamp;
    return order;
}

function buildReservedDataset({ sheets, boRows, boHeaders, previous, rtlByVin, reservedSheets, rtlRows }) {
    // The Live sheet is now built from the Reserved Order File (every VIN in it) and each VIN is looked up in the
    // RTL Stock file. A Stock E-Sales workbook is optional and only used when one is still supplied.
    const hasReservedFile = (reservedSheets || []).some((item) => item && Array.isArray(item.grid) && item.grid.length);
    const sheet = pickReservedSheet(sheets) || (hasReservedFile ? { name: '', grid: [] } : null);
    if (!sheet) {
        return {
            ok: false,
            error: 'Reserved Order File not found. Push the Reserved Order File (and the RTL Stock file) first.',
            orders: [],
            report: emptyReport()
        };
    }
    const rtlStockRows = rtlRows instanceof Map ? rtlRows : new Map();
    const extracted = extractReservedRows(sheet.grid || []);
    const readableRows = (sheet.grid || []).filter((line) => (line || []).some((value) => cleanText(value))).length;
    if (!extracted.rows.length && readableRows > 1 && (previous || []).length) {
        return {
            ok: false,
            error: 'E-Sales rows could not be read. Existing reserved orders were kept.',
            orders: previous,
            report: emptyReport()
        };
    }
    const backOrder = indexBackOrder(boRows, boHeaders);
    const rtlAges = rtlByVin instanceof Map ? rtlByVin : new Map();
    const previousByKey = new Map();
    (previous || []).forEach((order) => {
        if (!order) return;
        if (order.key) previousByKey.set(order.key, order);
        const vin = normalizeVin(order.vin);
        const orderNo = cleanText(order.orderNumber).toLowerCase();
        if (vin) previousByKey.set(`vin:${vin}`, order);
        if (orderNo && orderNo !== 'no order') previousByKey.set(`order:${orderNo}`, order);
        // Exact reservation identity: same chassis + same back-order number.
        if (vin && orderNo && orderNo !== 'no order') previousByKey.set(`vinbo:${vin}:${orderNo}`, order);
    });
    function normalizeBackOrder(value) {
        const text = cleanText(value).toLowerCase();
        return !text || text === 'no order' ? '' : text;
    }
    function sameBackOrder(a, b) {
        const left = normalizeBackOrder(a && a.orderNumber != null ? a.orderNumber : a);
        const right = normalizeBackOrder(b && b.orderNumber != null ? b.orderNumber : b);
        return Boolean(left && right && left === right);
    }
    function earlierOrder(row, vin) {
        const orderNo = normalizeBackOrder(row && row.orderNumber);
        // Prefer the prior row that matches BOTH VIN and back-order number.
        if (vin && orderNo) {
            const exact = previousByKey.get(`vinbo:${vin}:${orderNo}`);
            if (exact) return exact;
        }
        // Same VIN with a different BO still resolves so carryForward can reset that reservation.
        return (vin && previousByKey.get(`vin:${vin}`))
            || (orderNo && previousByKey.get(`order:${orderNo}`))
            || null;
    }
    function sameSalesman(a, b) {
        const norm = (value) => cleanText(value).toLowerCase().replace(/\s+/g, ' ');
        return norm(a) === norm(b);
    }
    // True when the Reserved Order File row of a VIN (columns A to J) differs from the one of the last push.
    function reservedInfoChanged(prev, fields) {
        const before = prev && Array.isArray(prev.reservedFields) ? prev.reservedFields : [];
        if (!before.length) return false;
        const norm = (value) => {
            const text = cleanText(value).replace(/\s+/g, ' ').toLowerCase();
            return text === '—' ? '' : text;
        };
        const byCol = (list) => {
            const map = new Map();
            (list || []).forEach((field) => { if (field && field.col) map.set(String(field.col).toUpperCase(), norm(field.value)); });
            return map;
        };
        const a = byCol(before);
        const b = byCol(fields);
        return 'ABCDEFGHIJ'.split('').some((col) => (a.get(col) || '') !== (b.get(col) || ''));
    }
    function carryForward(prev, record, infoChanged) {
        if (!prev) return record;
        const boMatch = sameBackOrder(prev, record);
        // Keep status/notes only when VIN already matched AND the back-order number is unchanged.
        // A-J / salesman edits must NOT wipe a matching VIN+BO reservation.
        // Different BO on the same VIN = new reservation → blank status/notes. Unmatched VINs are dropped later.
        if (!boMatch) {
            const assignmentHistory = Array.isArray(prev.assignmentHistory) ? prev.assignmentHistory.slice() : [];
            assignmentHistory.push({
                salesAdvisor: record.salesAdvisor,
                assignDate: record.assignDisplay || record.assignDate,
                at: localStamp(new Date()),
                reason: 'back-order-changed',
                previousOrderNumber: prev.orderNumber || ''
            });
            return {
                ...record,
                key: prev.key || record.key,
                status: normalizeStatus(''),
                statusChangedBy: '',
                statusChangedAt: '',
                statusChangedDisplay: '',
                statusChangedEmployeeNumber: '',
                statusNote: '',
                statusNoteBy: '',
                statusNoteAt: '',
                statusNoteDisplay: '',
                history: [],
                assignmentHistory,
                leaderNote: '',
                leaderNoteBy: '',
                leaderNoteAt: '',
                leaderNoteDisplay: '',
                timerStartedAt: record.assignDate || localStamp(new Date())
            };
        }
        void infoChanged;
        const assignmentHistory = Array.isArray(prev.assignmentHistory) ? prev.assignmentHistory.slice() : [];
        if (!sameSalesman(prev.salesAdvisor, record.salesAdvisor) || prev.assignDate !== record.assignDate) {
            assignmentHistory.push({
                salesAdvisor: record.salesAdvisor,
                assignDate: record.assignDisplay || record.assignDate,
                at: localStamp(new Date())
            });
        }
        // Same VIN + same back-order: keep status, notes, and the original deadline clock.
        const keepClock = Boolean(prev.deadline || prev.assignDate || prev.expiryDate);
        return {
            ...record,
            key: prev.key || record.key,
            status: cleanText(prev.status) || normalizeStatus(record.status),
            statusChangedBy: prev.statusChangedBy || '',
            statusChangedAt: prev.statusChangedAt || '',
            statusChangedDisplay: prev.statusChangedDisplay || '',
            statusChangedEmployeeNumber: prev.statusChangedEmployeeNumber || '',
            statusNote: prev.statusNote || '',
            statusNoteBy: prev.statusNoteBy || '',
            statusNoteAt: prev.statusNoteAt || '',
            statusNoteDisplay: prev.statusNoteDisplay || '',
            history: Array.isArray(prev.history) ? prev.history : [],
            assignmentHistory,
            leaderNote: prev.leaderNote || '',
            leaderNoteBy: prev.leaderNoteBy || '',
            leaderNoteAt: prev.leaderNoteAt || '',
            leaderNoteDisplay: prev.leaderNoteDisplay || '',
            deadline: keepClock && prev.deadline ? prev.deadline : (record.deadline || prev.deadline || ''),
            assignDate: keepClock && prev.assignDate ? prev.assignDate : (record.assignDate || prev.assignDate || ''),
            assignDisplay: keepClock && prev.assignDisplay ? prev.assignDisplay : (record.assignDisplay || prev.assignDisplay || ''),
            paymentHours: keepClock && prev.paymentHours != null ? prev.paymentHours : record.paymentHours,
            paymentKind: keepClock && prev.paymentKind ? prev.paymentKind : record.paymentKind,
            paymentLabel: keepClock && prev.paymentLabel ? prev.paymentLabel : record.paymentLabel,
            expiryDate: record.expiryDate || prev.expiryDate || '',
            expiryDisplay: record.expiryDisplay || prev.expiryDisplay || '',
            timerStartedAt: prev.timerStartedAt || prev.assignDate || prev.createdDate || record.assignDate || localStamp(new Date())
        };
    }

    const byVin = new Map();
    const noVin = [];
    let duplicateVinRows = 0;
    let missingVin = 0;

    extracted.rows.forEach((row) => {
        const vin = normalizeVin(row.vin);
        const bo = (vin && backOrder.byVin.get(vin)) || backOrder.byOrder.get(cleanText(row.orderNumber).toLowerCase()) || null;
        if (!vin) {
            missingVin += 1;
            noVin.push(row);
            return;
        }
        const assign = parseExcelDate(row.assignRaw);
        const created = parseExcelDate(prefer(row.createdRaw, bo && bo.createdRaw));
        const payment = normalizePayment(prefer(row.paymentRaw, bo && bo.paymentRaw));
        const key = `vin:${vin}`;
        const prev = earlierOrder(row, vin);
        const record = carryForward(prev, {
            key,
            vin,
            orderNumber: prefer(row.orderNumber, bo && bo.orderNumber) || 'NO ORDER',
            salesAdvisor: cleanText(row.salesAdvisor) || 'UNASSIGNED',
            customerName: prefer(row.customerName, bo && bo.customerName),
            vehicle: cleanText(row.vehicle),
            modelYear: cleanText(row.modelYear),
            exterior: cleanText(row.exterior),
            interior: cleanText(row.interior),
            searchArea: cleanText(row.searchArea) || '—',
            shareLevel: cleanText(row.shareLevel) || '—',
            allocationAging: parseAgingDays(row.reservationAge),
            fields: Array.isArray(row.fields) ? row.fields : [],
            esalesFields: Array.isArray(row.fields) ? row.fields : [],
            reservedFields: [],
            inEsales: true,
            inReservedFile: false,
            createdDate: localStamp(created),
            createdDisplay: displayStamp(created),
            assignDate: localStamp(assign),
            assignDisplay: displayStamp(assign),
            paymentKind: payment.kind,
            paymentLabel: payment.kind === 'unknown' ? 'UNKNOWN' : payment.label,
            paymentHours: payment.hours,
            deadline: assign ? localStamp(new Date(assign.getTime() + payment.hours * 3600000)) : '',
            status: normalizeStatus(row.statusRaw),
            statusChangedBy: '',
            statusChangedAt: '',
            history: [],
            assignmentHistory: [],
            matchedBackOrder: Boolean(bo),
            sourceRow: row.rowIndex
        });
        if (byVin.has(vin)) duplicateVinRows += 1;
        const existing = byVin.get(vin);
        if (!existing || record.sourceRow >= existing.sourceRow) byVin.set(vin, record);
    });

    noVin.forEach((row, index) => {
        const orderNumber = cleanText(row.orderNumber);
        const bo = backOrder.byOrder.get(orderNumber.toLowerCase()) || null;
        const assign = parseExcelDate(row.assignRaw);
        const created = parseExcelDate(prefer(row.createdRaw, bo && bo.createdRaw));
        const payment = normalizePayment(prefer(row.paymentRaw, bo && bo.paymentRaw));
        const key = orderNumber ? `order:${orderNumber.toLowerCase()}` : `missing:${index}`;
        const prev = earlierOrder(row, '');
        if (byVin.has(key)) return;
        noVinKeysSet(byVin, prev && prev.key ? prev.key : key, carryForward(prev, {
            key,
            vin: 'VIN NOT FOUND',
            orderNumber: orderNumber || (bo && bo.orderNumber) || 'NO ORDER',
            salesAdvisor: cleanText(row.salesAdvisor) || 'UNASSIGNED',
            customerName: prefer(row.customerName, bo && bo.customerName),
            vehicle: cleanText(row.vehicle),
            modelYear: cleanText(row.modelYear),
            exterior: cleanText(row.exterior),
            interior: cleanText(row.interior),
            searchArea: cleanText(row.searchArea) || '—',
            shareLevel: cleanText(row.shareLevel) || '—',
            allocationAging: parseAgingDays(row.reservationAge),
            fields: Array.isArray(row.fields) ? row.fields : [],
            esalesFields: Array.isArray(row.fields) ? row.fields : [],
            reservedFields: [],
            inEsales: true,
            inReservedFile: false,
            createdDate: localStamp(created),
            createdDisplay: displayStamp(created),
            assignDate: localStamp(assign),
            assignDisplay: displayStamp(assign),
            paymentKind: payment.kind,
            paymentLabel: payment.kind === 'unknown' ? 'UNKNOWN' : payment.label,
            paymentHours: payment.hours,
            deadline: assign ? localStamp(new Date(assign.getTime() + payment.hours * 3600000)) : '',
            status: normalizeStatus(row.statusRaw),
            statusChangedBy: '',
            statusChangedAt: '',
            history: [],
            assignmentHistory: [],
            matchedBackOrder: Boolean(bo),
            sourceRow: row.rowIndex
        }));
    });

    // Reserved Order File: each VIN appears once.
    // Duplicate with Stock E-Sales → keep all E-Sales info; take only the expiry date from Reserved.
    // Reserved-only VIN → add as a new order (blank assign date).
    let reservedFileRows = 0;
    let reservedFileNewVins = 0;
    let reservedFileUpdatedVins = 0;
    let reservedFileAddedVins = 0;
    let reservedFileChangedVins = 0;
    let reservedFileKeptVins = 0;
    let reservedFileExpiryVins = 0;
    const countedUpdated = new Set();
    const countedExpiry = new Set();
    const reservedFileSheet = pickReservedSheet(reservedSheets || []) || (reservedSheets || [])[0] || null;
    if (reservedFileSheet) {
        const reservedFile = extractReservedRows(reservedFileSheet.grid || []);
        (reservedFile.rows || []).forEach((row) => {
            const vin = normalizeVin(row.vin);
            // Skip totals / age / junk cells that land in the VIN column (e.g. "24").
            if (!vin || !/^[A-HJ-NPR-Z0-9]{11,17}$/i.test(vin)) return;
            reservedFileRows += 1;
            const existing = byVin.get(vin);
            if (existing) {
                existing.reservedFields = Array.isArray(row.fields) ? row.fields : [];
                existing.inReservedFile = true;
                // Keep E-Sales fields/scalars untouched — only attach expiry from Reserved File.
                const expiry = reservedExpiryFields(row);
                if (expiry) {
                    existing.expiryDate = expiry.expiryDate;
                    existing.expiryDisplay = expiry.expiryDisplay;
                    // Only seed the clock once — never recount on later pushes.
                    if (!existing.deadline && expiry.expiryDate) existing.deadline = expiry.expiryDate;
                    if (!countedExpiry.has(vin)) { countedExpiry.add(vin); reservedFileExpiryVins += 1; }
                }
                ensureOrderExpiry(existing);
                if (!countedUpdated.has(vin)) { countedUpdated.add(vin); reservedFileUpdatedVins += 1; }
                return;
            }
            const bo = backOrder.byVin.get(vin) || backOrder.byOrder.get(cleanText(row.orderNumber).toLowerCase()) || null;
            const created = parseExcelDate(prefer(row.createdRaw, bo && bo.createdRaw));
            const payment = normalizePayment(prefer(row.paymentRaw, bo && bo.paymentRaw));
            const prev = earlierOrder(row, vin);
            const expiry = reservedExpiryFields(row);
            if (expiry && !countedExpiry.has(vin)) { countedExpiry.add(vin); reservedFileExpiryVins += 1; }
            const infoChanged = reservedInfoChanged(prev, row.fields);
            if (!prev) reservedFileAddedVins += 1;
            else if (infoChanged) reservedFileChangedVins += 1;
            else reservedFileKeptVins += 1;
            byVin.set(vin, carryForward(prev, {
                key: `vin:${vin}`,
                vin,
                orderNumber: prefer(row.orderNumber, bo && bo.orderNumber) || 'NO ORDER',
                // No Stock E-Sales row any more: the advisor comes from the Back Order file when the VIN/order is there.
                salesAdvisor: cleanText(row.salesAdvisor) || cleanText(bo && bo.salesAdvisor) || 'UNASSIGNED',
                customerName: prefer(row.customerName, bo && bo.customerName),
                vehicle: cleanText(row.vehicle),
                modelYear: cleanText(row.modelYear),
                exterior: cleanText(row.exterior),
                interior: cleanText(row.interior),
                searchArea: cleanText(row.searchArea) || '',
                shareLevel: cleanText(row.shareLevel) || '',
                allocationAging: parseAgingDays(row.reservationAge),
                fields: Array.isArray(row.fields) ? row.fields : [],
                esalesFields: [],
                reservedFields: Array.isArray(row.fields) ? row.fields : [],
                inEsales: false,
                inReservedFile: true,
                createdDate: localStamp(created),
                createdDisplay: displayStamp(created),
                assignDate: '',
                assignDisplay: '',
                expiryDate: expiry ? expiry.expiryDate : '',
                expiryDisplay: expiry ? expiry.expiryDisplay : '',
                paymentKind: payment.kind,
                paymentLabel: payment.kind === 'unknown' ? 'UNKNOWN' : payment.label,
                paymentHours: payment.hours,
                // Reserved-only rows have no assign date — drive the timer from expiry.
                deadline: expiry && expiry.expiryDate ? expiry.expiryDate : '',
                status: normalizeStatus(row.statusRaw),
                statusChangedBy: '',
                statusChangedAt: '',
                history: [],
                assignmentHistory: [],
                matchedBackOrder: Boolean(bo),
                sourceRow: row.rowIndex,
                fromReservedFile: true
            }, infoChanged));
            reservedFileNewVins += 1;
        });
    }

    // RTL Stock check: every VIN of the live orders is looked up in the RTL Stock file and the whole stock row
    // (all car details) is attached to the order.
    let rtlMatched = 0;
    byVin.forEach((order) => {
        const vin = normalizeVin(order && order.vin);
        const rtl = vin && rtlStockRows.size ? rtlStockRows.get(vin) : null;
        order.inRtl = Boolean(rtl);
        order.rtlFields = rtl ? rtl.fields : [];
        order.rtlSheetName = rtl ? rtl.sheetName : '';
        order.rtlRowIndex = rtl ? rtl.rowIndex : null;
        // Car details from the RTL row by header label (layout can shift; do not hard-code K=age).
        const rtlText = (hit) => {
            const text = hit ? cleanText(hit.value) : '';
            return text === '—' ? '' : text;
        };
        const rtlCol = (letter) => rtlText(rtl && (rtl.fields || []).find((field) => String(field.col || '').toUpperCase() === letter));
        const rtlByLabel = (label) => rtlText(rtl && (rtl.fields || []).find((field) => String(field.label || '').replace(/\s+/g, ' ').trim().toLowerCase() === label));
        const ageInfo = rtlAgeFromFields(rtl && rtl.fields);
        order.rtlStatus = rtlByLabel('secondary status descripiton') || rtlByLabel('secondary status description') || rtlCol('M');
        order.rtlUsage = rtlUsageFromFields(rtl && rtl.fields) || rtlCol('O') || rtlCol('X');
        order.rtlAllocationAge = ageInfo.raw;
        order.rtlArea = rtlByLabel('current location') || rtlByLabel('allocated location') || rtlCol('P') || rtlCol('Z');
        order.rtlShareLevel = rtlByLabel('sharing level') || rtlCol('H') || rtlCol('N');
        if (!rtl) return;
        rtlMatched += 1;
        if (!cleanText(order.vehicle) && rtl.product) order.vehicle = rtl.product;
        order.searchArea = order.rtlArea;
        order.shareLevel = order.rtlShareLevel;
        if (ageInfo.days != null) order.allocationAging = ageInfo.days;
    });

    const orders = applyQueue(Array.from(byVin.values()));
    const advisors = new Set(orders.map((o) => o.salesAdvisor).filter((n) => n && n !== 'UNASSIGNED'));
    const paymentBreakdown = { cash: 0, bank: 0, other: 0, unknown: 0 };
    orders.forEach((o) => { paymentBreakdown[o.paymentKind] = (paymentBreakdown[o.paymentKind] || 0) + 1; });
    const assignDates = orders.map((o) => parseLocalStamp(o.assignDate)).filter(Boolean).sort((a, b) => a - b);
    const matched = orders.filter((o) => o.matchedBackOrder).length;
    const report = {
        sheetName: sheet.name,
        reservedVinCount: orders.filter((o) => o.vin && o.vin !== 'VIN NOT FOUND').length,
        orderCount: orders.length,
        matchedOrders: matched,
        unmatchedVins: orders.length - matched,
        missingVinRows: missingVin,
        duplicateVinRows,
        reservedFileRows,
        reservedFileNewVins,
        reservedFileUpdatedVins,
        reservedFileAddedVins,
        reservedFileChangedVins,
        reservedFileKeptVins,
        reservedFileExpiryVins,
        rtlRows: rtlStockRows.size,
        rtlMatched,
        rtlMissing: orders.filter((o) => o.vin && o.vin !== 'VIN NOT FOUND').length - rtlMatched,
        salesAdvisorCount: advisors.size,
        paymentBreakdown,
        earliestAssignDate: assignDates.length ? displayStamp(assignDates[0]) : '',
        latestAssignDate: assignDates.length ? displayStamp(assignDates[assignDates.length - 1]) : '',
        sampleDeadlines: orders.slice(0, 5).map((o) => ({
            vin: o.vin,
            orderNumber: o.orderNumber,
            payment: o.paymentLabel,
            hours: o.paymentHours,
            assign: o.assignDisplay || 'NO ASSIGN DATE',
            deadline: o.deadline ? displayStamp(parseLocalStamp(o.deadline)) : 'NO ASSIGN DATE'
        })),
        sampleQueue: orders.slice().sort((a, b) => a.queueNumber - b.queueNumber).slice(0, 5).map((o) => ({
            queueNumber: o.queueNumber,
            vin: o.vin,
            orderNumber: o.orderNumber,
            assign: o.assignDisplay || 'NO ASSIGN DATE'
        }))
    };
    return { ok: true, orders, report };
}

function noVinKeysSet(map, key, record) {
    map.set(key, record);
}

function emptyReport() {
    return {
        reservedVinCount: 0,
        orderCount: 0,
        matchedOrders: 0,
        unmatchedVins: 0,
        missingVinRows: 0,
        duplicateVinRows: 0,
        salesAdvisorCount: 0,
        paymentBreakdown: { cash: 0, bank: 0, other: 0, unknown: 0 },
        earliestAssignDate: '',
        latestAssignDate: '',
        sampleDeadlines: [],
        sampleQueue: []
    };
}

function columnFromFields(fields, letter) {
    const want = String(letter || '').toUpperCase();
    const list = Array.isArray(fields) ? fields : [];
    const hit = list.find((field) => {
        const label = String(field.label || '').trim().toUpperCase();
        const col = String(field.col || '').trim().toUpperCase();
        return label === want || col === want;
    });
    const value = hit ? String(hit.value == null ? '' : hit.value).trim() : '';
    if (!value || value === '—' || value === '-') return '';
    return value;
}

function reservedColumn(order, letter) {
    const pools = [
        order && order.esalesFields,
        order && order.fields,
        order && order.reservedFields
    ];
    for (let p = 0; p < pools.length; p++) {
        const value = columnFromFields(pools[p], letter);
        if (value) return value;
    }
    return '';
}

function looksLikeDateValue(value) {
    const text = String(value || '').trim();
    if (!text) return false;
    if (/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}/.test(text)) return true;
    if (/^\d{4}-\d{2}-\d{2}/.test(text)) return true;
    return false;
}

function looksLikeVinValue(value) {
    return /^[A-HJ-NPR-Z0-9]{11,17}$/i.test(String(value || '').trim());
}

function pickQueueField(order, preferred) {
    for (let i = 0; i < preferred.length; i++) {
        const item = preferred[i];
        const value = typeof item === 'string'
            ? (item.startsWith('=') ? cleanText(order && order[item.slice(1)]) : reservedColumn(order, item))
            : '';
        if (!value) continue;
        if (looksLikeDateValue(value) || looksLikeVinValue(value)) continue;
        return value;
    }
    return '';
}

function fieldByLabel(order, patterns) {
    const pools = [
        order && order.esalesFields,
        order && order.reservedFields,
        order && order.fields
    ];
    for (let p = 0; p < pools.length; p++) {
        const fields = Array.isArray(pools[p]) ? pools[p] : [];
        for (let i = 0; i < fields.length; i++) {
            const label = String(fields[i].label || '').trim();
            if (!label || !patterns.some((pattern) => pattern.test(label))) continue;
            const value = String(fields[i].value == null ? '' : fields[i].value).trim();
            if (value && value !== '—' && value !== '-') return value;
        }
    }
    return '';
}

function normalizeColorCode(lookup, value) {
    let text = lookup.normalizeText(value);
    if (!text || text === '-') return '';
    if (/^\d+$/.test(text)) text = String(Number(text));
    return text;
}

function colorsMatchLoose(lookup, a, b) {
    const left = normalizeColorCode(lookup, a);
    const right = normalizeColorCode(lookup, b);
    if (!left || !right) return false;
    if (left === '*' || right === '*') return true;
    return left === right;
}

function productKey(lookup, value) {
    return lookup.normalizeText(value).replace(/[^a-z0-9]+/g, '');
}

function productsMatch(lookup, a, b) {
    const left = lookup.normalizeText(a).replace(/\s+/g, ' ');
    const right = lookup.normalizeText(b).replace(/\s+/g, ' ');
    if (!left || !right) return false;
    if (left === right) return true;
    const leftKey = productKey(lookup, a);
    const rightKey = productKey(lookup, b);
    if (leftKey && rightKey && leftKey === rightKey) return true;
    if (leftKey.length >= 3 && rightKey.length >= 3 && (leftKey.includes(rightKey) || rightKey.includes(leftKey))) return true;
    return false;
}

function suffixesMatch(lookup, a, b) {
    const left = lookup.normalizeText(a);
    const right = lookup.normalizeText(b);
    if (!left || !right) return false;
    if (left === right) return true;
    return left.replace(/^0+/, '') === right.replace(/^0+/, '');
}

/**
 * E-Sales columns: I product, J suffix, M ext, N int.
 * Reserved Order File columns: E product, F sfx, G ext, H int (I is VIN, J is expiry).
 */
function orderQueueSpec(order) {
    const esales = order && order.esalesFields;
    const reserved = order && order.reservedFields;
    let product = columnFromFields(esales, 'I');
    let suffix = columnFromFields(esales, 'J');
    let exterior = columnFromFields(esales, 'M');
    let interior = columnFromFields(esales, 'N');
    if (looksLikeDateValue(suffix) || looksLikeVinValue(suffix)) suffix = '';
    if (looksLikeVinValue(product)) product = '';

    if (!product) product = columnFromFields(reserved, 'E') || cleanText(order && order.vehicle);
    if (!suffix) suffix = columnFromFields(reserved, 'F');
    if (!exterior) exterior = columnFromFields(reserved, 'G') || cleanText(order && order.exterior);
    if (!interior) interior = columnFromFields(reserved, 'H') || cleanText(order && order.interior);

    // Merged fields may have Reserved File expiry in J — never treat a date as suffix.
    if (!product) {
        const fromI = reservedColumn(order, 'I');
        product = (!fromI || looksLikeVinValue(fromI) || looksLikeDateValue(fromI))
            ? (reservedColumn(order, 'E') || cleanText(order && order.vehicle))
            : fromI;
    }
    if (!suffix) {
        const fromF = reservedColumn(order, 'F');
        const fromJ = reservedColumn(order, 'J');
        suffix = fromF || ((fromJ && !looksLikeDateValue(fromJ) && !looksLikeVinValue(fromJ)) ? fromJ : '');
    }
    if (!exterior) exterior = pickQueueField(order, ['G', 'M', '=exterior']);
    if (!interior) interior = pickQueueField(order, ['H', 'N', '=interior']);

    if (!product) product = fieldByLabel(order, [/^product$/i, /^model$/i, /vehicle/i]);
    if (!suffix) suffix = fieldByLabel(order, [/^sfx$/i, /^suffix$/i, /alj\s*suffix/i, /au\s*suffix/i]);
    if (!exterior) exterior = fieldByLabel(order, [/exterior/, /^ext$/i, /ext(erior)?\s*color/i]);
    if (!interior) interior = fieldByLabel(order, [/interior/, /^int$/i, /int(erior)?\s*color/i]);

    if (looksLikeDateValue(suffix) || looksLikeVinValue(suffix)) suffix = '';
    if (looksLikeVinValue(product) || looksLikeDateValue(product)) product = '';
    if (looksLikeDateValue(exterior) || looksLikeVinValue(exterior)) exterior = '';
    if (looksLikeDateValue(interior) || looksLikeVinValue(interior)) interior = '';
    return { product, suffix, exterior, interior };
}

/**
 * Live-sheet queue: same product + suffix + exterior + interior.
 * Confirm Flag = Confirmed only for Camry / RAV4 / Hilux SC·DC / LC300 / LC70.
 */
function withColorQueue(orders, table) {
    const rows = table && Array.isArray(table.rows) ? table.rows : [];
    const headers = table && Array.isArray(table.headers) ? table.headers : [];
    const list = Array.isArray(orders) ? orders : [];
    if (!rows.length || !headers.length) return list.map((order) => ({ ...order, ahead: [], queueOrders: [], boTierQueues: [null, null, null] }));
    const lookup = BoOrderLookup.fromBoData({ rows, headers });
    // Reserved Live sheet: same exterior+interior. Confirmed-only only for the listed cars.
    // BO Order Lookup hub keeps its own ranking (does not set these flags).
    lookup.preferConfirmSort = true;
    lookup.confirmedOnlyQueue = true;
    const productColumn = lookup.resolveColumn(headers, [/^product$/i, /\bproduct\b/i, /^vehicle$/i, /\bvehicle\b/i])
        || headers.find((header) => /product|vehicle/i.test(String(header || '')) && !/model\s*year/i.test(String(header || '')))
        || null;
    const suffixColumn = lookup.resolveColumn(headers, [/^alj\s*suffix$/i, /\balj\s*suffix\b/i, /^au\s*suffix$/i, /\bau\s*suffix\b/i, /suffix/i, /trim/i, /grade/i]);
    const dateColumn = lookup.resolveReservationCreatedDateColumn(headers);
    const orderColumn = lookup.resolveBackOrderColumn(headers, null);
    const extCols = [1, 2, 3].map((n) => lookup.resolvePriorityColumn(headers, 'ext', n));
    const intCols = [1, 2, 3].map((n) => lookup.resolvePriorityColumn(headers, 'int', n));
    const salesmanColumn = lookup.resolveColumn(headers, [/salesman\s*name/i, /salesman/i, /sales\s*advisor/i]);
    const allEntries = suffixColumn && productColumn
        ? lookup.mergeOrderEntries(rows, orderColumn, dateColumn, productColumn, suffixColumn, extCols, intCols)
        : [];
    const cache = new Map();

    const pushRowMatch = (matched, seen, row) => {
        const orderNumber = orderColumn ? String(row[orderColumn] ?? '').trim() : '';
        const orderNorm = lookup.normalizeText(orderNumber);
        if (!orderNorm || seen.has(orderNorm)) return;
        seen.add(orderNorm);
        matched.push({
            orderNumber,
            orderNorm,
            product: productColumn ? row[productColumn] : '',
            suffix: suffixColumn ? row[suffixColumn] : '',
            reservationDate: dateColumn ? lookup.parseDateValue(row[dateColumn]) : null,
            reservationDateRaw: dateColumn ? row[dateColumn] : '',
            pairs: [],
            row
        });
    };

    const queueFromRows = (spec, mode) => {
        if (!productColumn || !suffixColumn || !spec.product || !spec.suffix) return [];
        const productNorm = lookup.normalizeText(spec.product);
        const suffixNorm = lookup.normalizeText(spec.suffix);
        const extNorm = normalizeColorCode(lookup, spec.exterior);
        const intNorm = normalizeColorCode(lookup, spec.interior);
        const key = `rows\u0001${mode}\u0001${productNorm}\u0001${suffixNorm}\u0001${extNorm}\u0001${intNorm}`;
        if (cache.has(key)) return cache.get(key);
        const matched = [];
        const seen = new Set();
        rows.forEach((row) => {
            if (!productsMatch(lookup, row[productColumn], spec.product)) return;
            if (!suffixesMatch(lookup, row[suffixColumn], spec.suffix)) return;
            if (mode === 'colors') {
                if (!extNorm || !intNorm) return;
                // Same exterior + interior on the same choice tier (1/2/3), not mixed across tiers.
                const samePair = [0, 1, 2].some((i) => {
                    const extCol = extCols[i];
                    const intCol = intCols[i];
                    return extCol && intCol
                        && colorsMatchLoose(lookup, extNorm, row[extCol])
                        && colorsMatchLoose(lookup, intNorm, row[intCol]);
                });
                if (!samePair) return;
            } else {
                return;
            }
            pushRowMatch(matched, seen, row);
        });
        // Confirmed-only + same color pair (see confirmedOnlyQueue on lookup).
        const sorted = lookup.sortQueueEntries(matched, { preferConfirm: true, confirmedOnly: true });
        cache.set(key, sorted);
        return sorted;
    };

    const queueFor = (refEntry, mode) => {
        if (mode !== 'strict') return [];
        const productNorm = lookup.normalizeText(refEntry.product);
        const suffixNorm = lookup.normalizeText(refEntry.suffix);
        const pairKey = (refEntry.pairs || []).map((pair) => `${pair.extNorm}/${pair.intNorm}`).sort().join('|');
        const key = `entries\u0001${mode}\u0001${productNorm}\u0001${suffixNorm}\u0001${pairKey}`;
        if (!cache.has(key)) {
            cache.set(key, lookup.sortQueueEntries(allEntries.filter((entry) => {
                if (productNorm && !productsMatch(lookup, entry.product, refEntry.product)) return false;
                if (suffixNorm && !suffixesMatch(lookup, entry.suffix, refEntry.suffix)) return false;
                // Same exterior AND interior on one colour choice (not ext-only / mixed).
                return lookup.orderPairsMatch(refEntry.pairs, entry.pairs);
            }), { preferConfirm: true, confirmedOnly: true }));
        }
        return cache.get(key) || [];
    };

    // Same as the Tier 1 / 2 / 3 cards of BO Order Lookup: the order's position in the queue of each of its
    // colour choices (Ext/Int Color 1, 2 and 3). A "*" colour is expanded and the best position is kept.
    const tierQueues = (entry) => {
        const productNorm = lookup.normalizeText(entry.product);
        const suffixNorm = lookup.normalizeText(entry.suffix);
        const best = new Map();
        (entry.pairs || []).forEach((pair) => {
            lookup.buildPairQueuesForRefPair(allEntries, pair, productNorm, suffixNorm, productColumn, suffixColumn, entry.orderNorm)
                .forEach((pq) => {
                    if (pq.position == null) return;
                    const prev = best.get(pq.tier);
                    if (!prev || pq.position < prev.position) best.set(pq.tier, pq);
                });
        });
        return [1, 2, 3].map((tier) => {
            const pq = best.get(tier);
            return pq ? { tier, exterior: String(pq.exterior || ''), interior: String(pq.interior || ''), position: pq.position, size: pq.totalQueueSize } : null;
        });
    };

    // First three back-order numbers in the matched vehicle queue (product + suffix + colors),
    // same ranking as bo-order-lookup.html: reservation date, then order number.
    const toAhead = (queue) => queue.slice(0, 3).map((entry, index) => ({
        queueNumber: index + 1,
        boPosition: index + 1,
        orderNumber: entry.orderNumber,
        salesAdvisor: salesmanColumn && entry.row ? String(entry.row[salesmanColumn] || '').trim() : '',
        vehicle: [entry.product, entry.suffix].filter(Boolean).join(' ')
    }));

    return list.map((order) => {
        if (!rows.length) return { ...order, ahead: [], queueOrders: [], boTierQueues: [null, null, null] };
        const needle = lookup.normalizeText(order.orderNumber);
        let refEntry = needle ? allEntries.find((entry) => entry.orderNorm === needle) : null;
        const spec = orderQueueSpec(order);
        const specRef = (spec.product && spec.suffix) ? {
            orderNumber: order.orderNumber || '',
            orderNorm: needle,
            product: spec.product,
            suffix: spec.suffix,
            pairs: (spec.exterior && spec.interior) ? [{
                tier: 1,
                exterior: spec.exterior,
                interior: spec.interior,
                extNorm: lookup.normalizeText(spec.exterior),
                intNorm: lookup.normalizeText(spec.interior)
            }] : []
        } : null;
        if (!refEntry && specRef) refEntry = specRef;

        // Queue = same product + suffix + exterior + interior, Confirm Flag = Confirmed only.
        let colorQueue = [];
        if (refEntry && refEntry.pairs && refEntry.pairs.length) {
            colorQueue = queueFor(refEntry, 'strict');
        }
        if (!colorQueue.length && specRef && specRef.pairs.length) {
            colorQueue = queueFor(specRef, 'strict');
            if (!colorQueue.length) colorQueue = queueFromRows(spec, 'colors');
        }

        const queue = colorQueue.slice();
        const posIdx = needle ? queue.findIndex((entry) => entry.orderNorm === needle) : -1;
        const fileEntry = needle ? allEntries.find((entry) => entry.orderNorm === needle) : null;
        const queueOrders = toAhead(queue);
        return {
            ...order,
            boTierQueues: fileEntry ? tierQueues(fileEntry) : [null, null, null],
            ahead: queueOrders,
            // Queue 1 / 2 / 3 on the Live sheet = first three confirmed same-color order numbers.
            queueOrders,
            boQueuePosition: posIdx >= 0 ? posIdx + 1 : null,
            boOrdersAhead: posIdx >= 0 ? posIdx : null,
            boQueueSize: queue.length || null
        };
    });
}

function publicOrder(order) {
    const copy = { ...order };
    delete copy.history;
    delete copy.assignmentHistory;
    return copy;
}

function publicStaff(person) {
    const editFor = Array.isArray(person && person.editFor)
        ? person.editFor.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 40)
        : [];
    return {
        recordId: person.recordId,
        name: person.name,
        id: person.id,
        role: person.role || 'employee',
        active: person.active !== false,
        matchedSalesman: String((person && person.matchedSalesman) || '').trim(),
        editFor,
        canEditOrdersStartingWith5: !!(person && person.canEditOrdersStartingWith5),
        editFiveOnly: !!(person && person.editFiveOnly)
    };
}

function firstWorksheetTableFromBuffer(buffer) {
    if (!buffer || !buffer.length) return { headers: [], rows: [], sheetName: '' };
    const sheets = sheetGridsFromBuffer(buffer);
    const first = sheets[0] || { name: '', grid: [] };
    const table = rowsFromGrid(first.grid);
    return { headers: table.headers, rows: table.rows, sheetName: first.name || '' };
}

function backOrderTableFromBuffer(buffer) {
    if (!buffer || !buffer.length) return { headers: [], rows: [] };
    const sheets = sheetGridsFromBuffer(buffer);
    let best = sheets[0] || { grid: [] };
    let bestScore = -1;
    sheets.forEach((sheet) => {
        const sample = (sheet.grid || []).slice(0, 20).map((row) => (row || []).map((cell) => headerText(cell)).join(' ')).join(' ');
        let score = 0;
        if (sample.includes('vin')) score += 2;
        if (sample.includes('order')) score += 1;
        if (sample.includes('payment')) score += 1;
        if (score > bestScore) { best = sheet; bestScore = score; }
    });
    return rowsFromGrid(best.grid);
}

function rowsFromGrid(grid) {
    const source = grid || [];
    if (!source.length) return { headers: [], rows: [] };
    let headerIdx = 0;
    const limit = Math.min(source.length, 30);
    for (let r = 0; r < limit; r++) {
        const joined = (source[r] || []).map((cell) => headerText(cell)).join(' ');
        if (/vin|order|payment|advisor|customer/.test(joined)) { headerIdx = r; break; }
    }
    const headers = (source[headerIdx] || []).map((header, index) => cleanText(header) || `Column_${index + 1}`);
    const whatsappCol = columnIndex('X');
    const rows = source.slice(headerIdx + 1).filter((row) => (row || []).some((cell) => cleanText(cell))).map((row) => {
        const obj = {};
        headers.forEach((header, index) => { obj[header] = row[index] ?? ''; });
        Object.defineProperty(obj, '__whatsapp', { value: row[whatsappCol] ?? '', enumerable: false });
        return obj;
    });
    return { headers, rows };
}

function readJson(file, fallback) {
    try {
        if (!fs.existsSync(file)) return fallback;
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
        return fallback;
    }
}

const SEEDED_EMPLOYEES = [
    ['36684', 'Samaher Abdulmoghni Al Amri', 'emp-samaher'],
    ['49601', 'Haneen Talal Aqeel Al Madani', 'emp-haneen'],
    ['22323', 'Wasim Kathem Awad', 'emp-wasim'],
    ['50822', 'Ahmed Saleh Ahmed Binmahfoodh', 'emp-ahmed-binmahfoodh'],
    ['46659', 'Ghina Assad Alameer', 'emp-ghina'],
    ['49597', 'Amjad Ahmed Alwafi', 'emp-amjad'],
    ['49973', 'Ghadeer Abdulhadi Attia Altayyari', 'emp-ghadeer'],
    ['48714', 'Maryam Salah Abdulrahman Tabakh', 'emp-maryam'],
    ['50345', 'Muteb Abdullah Nasser Al Shehri', 'emp-muteb'],
    ['47674', 'Mansuor Ali Al Qahtani', 'emp-mansuor'],
    ['50338', 'Ahmed Mahmoud Yousef Al Fitni', 'emp-ahmed-fitni'],
    ['13251', 'Mohammed Abkar Mohammed Abkar Negry', 'emp-mohammed-negry'],
    ['24870', 'Mohammed Al Khateeb', 'emp-mohammed-khateeb'],
    ['48461', 'Mohsen Zuhair Ali Al Attas', 'emp-mohsen'],
    ['45615', 'Fatmah Mohammed Alasseri', 'emp-fatmah'],
    ['45646', 'Essa Meraizeeq Almutairy', 'emp-essa'],
    ['31629', 'Moath Khalel Al Hjoouj', 'emp-moath'],
    ['E123456e', 'Emad Harazi', 'emp-emad-harazi'],
    ['46662', 'Khulood Abdulmajeed Albaloushi', 'emp-khulood'],
    ['46643', 'Raoum Fahad Samkari', 'emp-raoum'],
    ['49602', 'Alawiyyah Rafi Saad Al Shehri', 'emp-alawiyyah'],
    ['45752', 'Manal Moshref Almalki', 'emp-manal'],
    ['50093', 'Lujen Sami Saeed Bazhair', 'emp-lujen'],
    ['50863', 'Muhannad Abdullah Makdour Minyawi', 'emp-muhannad'],
    ['46661', 'Maqbool Omar Ashour', 'emp-maqbool'],
    ['48476', 'Tawdod Al Sharef', 'emp-tawdod'],
    ['48476', 'Ali Muharraq A Alharbi', 'emp-ali-muharraq'],
    // Shared provisional ID — update in Admin → Employees if needed.
    // These two may edit any order whose order number starts with 5.
    ['12345', 'Reda Salah', 'emp-reda-salah'],
    ['1234', 'Mohammed Al Fadel', 'emp-mohammed-al-fadul']
].map(([id, name, recordId]) => {
    const canEditOrdersStartingWith5 = recordId === 'emp-reda-salah' || recordId === 'emp-mohammed-al-fadul';
    const editFiveOnly = recordId === 'emp-mohammed-al-fadul';
    const isNamedAdmin = recordId === 'emp-moath' || recordId === 'emp-emad-harazi';
    return {
        recordId,
        id,
        name,
        role: isNamedAdmin ? 'admin' : 'employee',
        active: true,
        canEditOrdersStartingWith5,
        editFiveOnly
    };
}).concat([{
    recordId: 'emp-reserved-admin',
    id: 'osama1234',
    name: 'admin',
    role: 'admin',
    active: true
}]);

function attachReservedOrders(app, options) {
    const API = String(options.apiBase || '/api/reserved-orders').replace(/\/+$/, '');
    const liveFile = path.join(options.storeDir, 'reserved-orders-live.json');
    const soldFile = path.join(options.storeDir, 'reserved-orders-sold.json');
    const alertsFile = path.join(options.storeDir, 'reserved-orders-alerts.json');
    const notificationsFile = path.join(options.storeDir, 'reserved-orders-notifications.json');
    const marketingFile = path.join(options.storeDir, 'reserved-orders-marketing.json');
    const staffFile = path.join(options.storeDir, 'reserved-orders-staff.json');
    const statusesFile = path.join(options.storeDir, 'reserved-orders-statuses.json');
    const layoutFile = path.join(options.storeDir, 'reserved-orders-sheet-layout.json');
    const auditFile = path.join(options.storeDir, 'reserved-orders-audit.jsonl');
    const archiveDir = path.join(options.storeDir, 'reserved-orders-archive');
    // RTL Stock pushed from the Reserved Orders admin. Kept here (not in the Report Sheet slots) so this push
    // never changes the Report Sheet dashboards.
    const rtlStockFile = path.join(options.storeDir, 'reserved-orders-rtl-stock.xlsx');
    const rtlStockMetaFile = path.join(options.storeDir, 'reserved-orders-rtl-stock.json');
    function readOwnRtlStock() {
        try { return fs.existsSync(rtlStockFile) ? fs.readFileSync(rtlStockFile) : null; } catch (e) { return null; }
    }
    function saveOwnRtlStock(buffer, name) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(rtlStockFile, buffer);
        fs.writeFileSync(rtlStockMetaFile, JSON.stringify({ name: String(name || 'RTL Stock'), savedAt: new Date().toISOString() }, null, 2), 'utf8');
    }
    function ownRtlStockName() {
        const meta = readJson(rtlStockMetaFile, null);
        return meta && meta.name ? String(meta.name) : '';
    }
    /** RTL Stock used for the VIN check: the one pushed here, else the Report Sheet RTL file. */
    function readRtlStockForReserved() {
        const own = readOwnRtlStock();
        if (own && own.length) return own;
        return typeof options.readStoredRtl === 'function' ? options.readStoredRtl() : null;
    }
    const sessions = new Map();

    function loadStatuses() {
        const data = readJson(statusesFile, null);
        if (Array.isArray(data) && data.length) {
            // Keep the three employee statuses in the shared list so admin screens can show them.
            const have = new Set(data.map((item) => String(item || '').trim().toLowerCase()));
            const missing = EMPLOYEE_STATUSES.filter((item) => !have.has(item.toLowerCase()));
            return missing.length ? saveStatuses(data.concat(missing)) : syncStatusCache(data);
        }
        const seeded = syncStatusCache(DEFAULT_STATUSES);
        saveStatuses(seeded);
        return seeded;
    }
    function saveStatuses(list) {
        const next = syncStatusCache(list);
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(statusesFile, JSON.stringify(next, null, 2), 'utf8');
        return next;
    }
    loadStatuses();
    app.use(API, (req, res, next) => { try { loadStatuses(); } catch (e) { /* ignore */ } next(); });

    function sanitizeSheetLayout(raw) {
        const queueCols = ['Queue 1', 'Queue 2', 'Queue 3'];
        let order = Array.isArray(raw && raw.order)
            ? raw.order.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 80)
            : [];
        let hidden = Array.isArray(raw && raw.hidden)
            ? raw.hidden.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 80)
            : [];
        hidden = hidden.filter((label) => !queueCols.includes(label) && label !== 'Queue position');
        // Keep the admin-submitted column order. Only append any missing queue columns.
        if (order.length) {
            const seen = new Set();
            const next = [];
            order.forEach((label) => {
                if (seen.has(label)) return;
                seen.add(label);
                next.push(label);
            });
            queueCols.forEach((label) => {
                if (!seen.has(label)) next.push(label);
            });
            order = next;
        }
        return { order, hidden, updatedAt: raw && raw.updatedAt ? String(raw.updatedAt) : '' };
    }
    function loadSheetLayout() {
        return sanitizeSheetLayout(readJson(layoutFile, { order: [], hidden: [] }));
    }
    function saveSheetLayout(raw) {
        const next = sanitizeSheetLayout(raw);
        next.updatedAt = new Date().toISOString();
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(layoutFile, JSON.stringify(next, null, 2), 'utf8');
        return next;
    }

    function loadLive() {
        const data = readJson(liveFile, null);
        if (!data || !Array.isArray(data.orders)) return { updatedAt: '', report: {}, orders: [] };
        return data;
    }
    function saveLive(data) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(liveFile, JSON.stringify(data, null, 2), 'utf8');
    }
    function loadSold() {
        const data = readJson(soldFile, []);
        return Array.isArray(data) ? data : [];
    }
    function saveSold(data) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(soldFile, JSON.stringify(data, null, 2), 'utf8');
    }
    function mergeSoldRecords(existing, incoming) {
        const byVin = new Map();
        (existing || []).forEach((item) => {
            const vin = normalizeVin(item && item.vin);
            if (vin) byVin.set(vin, item);
        });
        (incoming || []).forEach((item) => {
            const vin = normalizeVin(item && item.vin);
            if (!vin) return;
            const prev = byVin.get(vin) || {};
            byVin.set(vin, Object.assign({}, prev, item, {
                firstRemovedAt: prev.firstRemovedAt || prev.removedAt || item.removedAt,
                firstRemovedDisplay: prev.firstRemovedDisplay || prev.removedDisplay || item.removedDisplay,
                history: Array.isArray(item.history) && item.history.length
                    ? item.history
                    : (Array.isArray(prev.history) ? prev.history : [])
            }));
        });
        return Array.from(byVin.values()).sort((a, b) => String(b.removedAt || '').localeCompare(String(a.removedAt || '')));
    }
    function dropSoldVins(sold, liveVins) {
        const live = new Set((liveVins || []).map((vin) => normalizeVin(vin)).filter(Boolean));
        return (sold || []).filter((item) => {
            const vin = normalizeVin(item && item.vin);
            return vin && !live.has(vin);
        });
    }
    function sheetsFromStored(reader) {
        if (typeof reader !== 'function') return [];
        try {
            const buffer = reader();
            if (!buffer || !buffer.length) return [];
            return sheetGridsFromBuffer(buffer);
        } catch (e) {
            return [];
        }
    }
    function loadStaff() {
        const data = readJson(staffFile, []);
        return Array.isArray(data) ? data : [];
    }
    function saveStaff(data) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(staffFile, JSON.stringify(data, null, 2), 'utf8');
    }
    function loadAlerts() {
        const data = readJson(alertsFile, []);
        return Array.isArray(data) ? data : [];
    }
    function saveAlerts(data) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(alertsFile, JSON.stringify(data, null, 2), 'utf8');
    }
    function loadBoTable() {
        if (typeof options.readStoredBackOrder !== 'function') return { headers: [], rows: [] };
        try {
            const data = options.readStoredBackOrder() || {};
            return { headers: data.headers || [], rows: Array.isArray(data.rows) ? data.rows : [] };
        } catch (e) {
            return { headers: [], rows: [] };
        }
    }
    // Queue 1/2/3 on the live sheet must use the Admin Push Back Order file (report-sheet),
    // not the separate BO hub file, so reserved order numbers can match.
    function loadQueueBoTable() {
        if (typeof options.readReportSheetBackOrder === 'function') {
            try {
                const data = options.readReportSheetBackOrder() || {};
                if (Array.isArray(data.rows) && data.rows.length) {
                    return { headers: data.headers || [], rows: data.rows };
                }
            } catch (e) { /* fall through */ }
        }
        return loadBoTable();
    }
    function boFieldCatalog() {
        const table = loadBoTable();
        const headers = (table.headers || []).map((header) => cleanText(header)).filter(Boolean);
        const samples = {};
        headers.forEach((header) => { samples[header] = []; });
        (table.rows || []).slice(0, 3000).forEach((row) => {
            headers.forEach((header) => {
                const value = cleanText(row[header]);
                if (!value || samples[header].includes(value) || samples[header].length >= 25) return;
                samples[header].push(value);
            });
        });
        return headers.map((name) => ({ name, samples: samples[name] }));
    }
    function cleanAlert(raw) {
        const operators = ['equals', 'not_equals', 'contains', 'not_contains', 'gt', 'lt', 'empty', 'not_empty'];
        const tones = ['info', 'warning', 'urgent'];
        const operator = operators.includes(raw.operator) ? raw.operator : 'equals';
        const kind = raw.kind === 'bo_error' ? 'bo_error' : 'column';
        return {
            id: cleanText(raw.id) || `al-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
            kind,
            field: cleanText(raw.field),
            errorId: cleanText(raw.errorId),
            errorLabel: cleanText(raw.errorLabel),
            product: cleanText(raw.product),
            operator,
            value: cleanText(raw.value),
            message: cleanText(raw.message),
            tone: tones.includes(raw.tone) ? raw.tone : 'warning',
            active: raw.active !== false
        };
    }
    function alertMatches(rule, bag) {
        if (!rule || rule.kind === 'bo_error') return false;
        const left = cleanText(bag[String(rule.field || '').toLowerCase()]);
        const right = cleanText(rule.value);
        const op = rule.operator || 'equals';
        if (op === 'empty') return !left;
        if (op === 'not_empty') return !!left;
        const a = left.toLowerCase();
        const b = right.toLowerCase();
        if (op === 'equals') return a === b;
        if (op === 'not_equals') return a !== b;
        if (op === 'contains') return b ? a.includes(b) : false;
        if (op === 'not_contains') return b ? !a.includes(b) : true;
        const na = Number(left.replace(/,/g, ''));
        const nb = Number(right.replace(/,/g, ''));
        if (!Number.isFinite(na) || !Number.isFinite(nb)) return false;
        if (op === 'gt') return na > nb;
        if (op === 'lt') return na < nb;
        return false;
    }
    function marketingEntryKey(item) {
        if (!item || typeof item !== 'object') return '';
        if (cleanText(item.id)) return `id:${cleanText(item.id)}`;
        const order = cleanText(item.orderNumber).replace(/\s+/g, '').toLowerCase();
        const who = cleanText(item.recordId || item.employeeNumber || item.advisorName).toLowerCase();
        return order ? `ord:${who}|${order}` : '';
    }
    function mergeMarketingLists(primary, secondary) {
        const byKey = new Map();
        const take = (list) => {
            (Array.isArray(list) ? list : []).forEach((item) => {
                const key = marketingEntryKey(item);
                if (!key) return;
                const prev = byKey.get(key);
                if (!prev) {
                    byKey.set(key, item);
                    return;
                }
                const prevAt = Date.parse(prev.doneAt || prev.cancelledAt || prev.at || '') || 0;
                const nextAt = Date.parse(item.doneAt || item.cancelledAt || item.at || '') || 0;
                const prevDone = prev.done === true;
                const nextDone = item.done === true;
                const preferIncoming = (nextDone && !prevDone)
                    || (item.cancelled === true && prev.cancelled !== true)
                    || (nextAt > prevAt)
                    || (nextAt === prevAt && JSON.stringify(item || {}).length >= JSON.stringify(prev || {}).length);
                byKey.set(key, preferIncoming ? Object.assign({}, prev, item) : Object.assign({}, item, prev));
            });
        };
        take(primary);
        take(secondary);
        return Array.from(byKey.values()).sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
    }
    function loadMarketing() {
        const fromFile = (() => {
            const data = readJson(marketingFile, []);
            return Array.isArray(data) ? data : [];
        })();
        // Also keep طلبات التسويق inside the reserved live file so Admin Push / restores cannot drop them.
        const live = readJson(liveFile, null);
        const fromLive = live && Array.isArray(live.marketingRequests) ? live.marketingRequests : [];
        return mergeMarketingLists(fromFile, fromLive);
    }
    function writeMarketingFile(list) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(marketingFile, JSON.stringify(Array.isArray(list) ? list : [], null, 2), 'utf8');
    }
    function syncMarketingIntoLive(list) {
        try {
            const live = loadLive();
            const next = Object.assign({}, live, {
                marketingRequests: Array.isArray(list) ? list : [],
                marketingUpdatedAt: new Date().toISOString()
            });
            saveLive(next);
        } catch (_) {
            /* file write is the source of truth if live sync fails */
        }
    }
    function saveMarketing(data) {
        const list = Array.isArray(data) ? data : [];
        writeMarketingFile(list);
        // Dual-save into reserved-orders-live.json (the reserved file store used by the dashboard).
        syncMarketingIntoLive(list);
    }
    function preserveMarketingOnLive(live) {
        const keep = loadMarketing();
        return Object.assign({}, live || {}, {
            marketingRequests: keep,
            marketingUpdatedAt: (live && live.marketingUpdatedAt) || new Date().toISOString()
        });
    }
    function marketingOrderHeader(headers) {
        const list = headers || [];
        const folded = list.map((header) => cleanText(header).toLowerCase());
        const exact = ['back order number', 'bo number', 'order number', 'backorder number', 'رقم الطلب'];
        for (let i = 0; i < exact.length; i++) {
            const index = folded.indexOf(exact[i]);
            if (index >= 0) return list[index];
        }
        const index = folded.findIndex((name) => /(back\s*order(\s*number|\s*no)?|\bbo\s*(number|no)\b|order\s*(number|no)|رقم الطلب)/.test(name) && !/date/.test(name));
        return index >= 0 ? list[index] : '';
    }
    function marketingOrder(query, table) {
        const token = cleanText(query).replace(/\s+/g, '').toLowerCase();
        if (!token) return null;
        const source = table || loadBoTable();
        const headers = source.headers || [];
        const orderHeader = marketingOrderHeader(headers);
        if (!orderHeader) return { missingColumn: true };
        const row = (source.rows || []).find((item) => cleanText(item[orderHeader]).replace(/\s+/g, '').toLowerCase() === token);
        if (!row) return null;
        const fields = [];
        headers.forEach((header) => {
            const label = cleanText(header);
            if (!label) return;
            const value = cleanText(row[header]);
            if (!value) return;
            fields.push({ label, value: value.slice(0, 2000) });
        });
        const productHeader = headers.find((header) => /^product$/i.test(cleanText(header))) || headers.find((header) => /product|vehicle/i.test(cleanText(header)) && !/year/i.test(cleanText(header)));
        return {
            orderNumber: cleanText(row[orderHeader]),
            product: productHeader ? cleanText(row[productHeader]) : '',
            fields
        };
    }
    function findPushedRow(query) {
        const q = cleanText(query).toLowerCase();
        const vin = normalizeVin(query);
        const table = loadBoTable();
        const indexed = indexBackOrder(table.rows, table.headers);
        let item = vin ? indexed.byVin.get(vin) : null;
        if (!item && q) item = indexed.byOrder.get(q);
        if (!item && q) {
            const index = (table.rows || []).findIndex((record) => Object.keys(record || {}).some((key) => {
                const value = cleanText(record[key]).toLowerCase();
                return value === q || (vin && normalizeVin(record[key]) === vin);
            }));
            if (index >= 0) return { table, row: table.rows[index], item: null };
        }
        return { table, row: item ? table.rows[item.index] : null, item };
    }
    function boProducts(table) {
        const headers = table.headers || [];
        const productCol = (() => {
            const exact = headers.findIndex((header) => /^product$/i.test(String(header || '')));
            if (exact >= 0) return exact;
            return headers.findIndex((header) => /product|vehicle/i.test(String(header || '')) && !/model\s*year/i.test(String(header || '')));
        })();
        const suffixCol = boColumn(headers, [/suffix/, /sfx/]);
        const productName = productCol >= 0 ? headers[productCol] : '';
        const suffixName = suffixCol >= 0 ? headers[suffixCol] : '';
        const products = new Map();
        (table.rows || []).forEach((row) => {
            const product = cleanText(productName ? row[productName] : '') || 'Unknown';
            if (!products.has(product)) products.set(product, { product, rowCount: 0, suffixes: new Map() });
            const entry = products.get(product);
            entry.rowCount += 1;
            const suffix = cleanText(suffixName ? row[suffixName] : '');
            if (suffix) entry.suffixes.set(suffix, (entry.suffixes.get(suffix) || 0) + 1);
        });
        return Array.from(products.values()).map((entry) => ({
            product: entry.product,
            rowCount: entry.rowCount,
            suffixes: Array.from(entry.suffixes.entries()).map(([suffix, rowCount]) => ({ suffix, rowCount }))
        })).sort((a, b) => b.rowCount - a.rowCount || a.product.localeCompare(b.product));
    }
    function notify() {
        if (typeof options.broadcast === 'function') options.broadcast(loadLive().updatedAt || '');
    }
    function adminPassword(req) {
        return String(req.body?.password || req.query?.password || '');
    }
    function adminSecrets() {
        // Primary password is osama1234; keep 1234 as a legacy fallback so existing logins never brick.
        const primary = String(options.adminPassword || 'osama1234').trim();
        return new Set(['osama1234', '1234', primary].filter(Boolean));
    }
    function isAdminSecret(secret) {
        return adminSecrets().has(String(secret || '').trim());
    }
    function requestToken(req) {
        return String((req.body && req.body.token) || (req.query && req.query.token) || '').trim();
    }
    function staffAdminFromReq(req) {
        const user = sessionUser(requestToken(req));
        return user && user.role === 'admin' ? user : null;
    }
    function requireAdmin(req, res) {
        if (isAdminSecret(adminPassword(req))) return true;
        if (staffAdminFromReq(req)) return true;
        res.status(401).json({ error: 'Unauthorized: Invalid password' });
        return false;
    }
    function adminActor(req) {
        const staff = staffAdminFromReq(req);
        if (staff) return { name: staff.name, employeeNumber: staff.employeeNumber, recordId: staff.recordId, role: 'admin' };
        return { name: 'Admin', employeeNumber: '', recordId: '', role: 'admin' };
    }
    // BO error conditions and employee notifications are managed from the admin
    // pages without a password (owner request, 2026-10-21). Every other admin
    // endpoint keeps using requireAdmin above.
    function openAdmin() { return true; }
    // Fallback edit-rights map used when the live staff file was wiped by a deploy/boot race.
    // ensureStaff merges these in only when a person currently has empty matchedSalesman/editFor.
    const DEFAULT_EDIT_RIGHTS = {
        'emp-samaher': { matchedSalesman: '', editFor: ['Samaher Al Amri'] },
        'emp-wasim': { matchedSalesman: '', editFor: ['Wasim Awad'] },
        'emp-ahmed-binmahfoodh': { matchedSalesman: '', editFor: ['Ahmed Binmahfoodh'] },
        'emp-ghina': { matchedSalesman: '', editFor: ['Ghina Assad Salem Alameer Assa'] },
        'emp-muteb': { matchedSalesman: '', editFor: ['Muteb Al Shehri'] },
        'emp-ahmed-fitni': { matchedSalesman: '', editFor: ['Ahmed Al Fitni'] },
        'emp-mohammed-negry': { matchedSalesman: '', editFor: ['Mohammed Negry'] },
        'emp-mohsen': { matchedSalesman: '', editFor: ['Mohsen Al Attas'] },
        'emp-fatmah': { matchedSalesman: '', editFor: ['fatmah al asseri'] },
        'emp-essa': { matchedSalesman: '', editFor: ['Essa Almutairy'] },
        'emp-khulood': { matchedSalesman: '', editFor: ['Khulood Abdulmajeed Ghulam Alb'] },
        'emp-raoum': { matchedSalesman: '', editFor: ['Raoum Samkari'] },
        'emp-alawiyyah': { matchedSalesman: '', editFor: ['Alawiyyah Al Shehri'] },
        'emp-manal': { matchedSalesman: '', editFor: ['Manal Almalki'] },
        'emp-lujen': { matchedSalesman: '', editFor: ['Lujen Bazhair'] },
        'emp-muhannad': { matchedSalesman: '', editFor: ['Muhannad Minyawi'] },
        'emp-ali-muharraq': { matchedSalesman: '', editFor: ['Ali Alharbi'] }
    };
    function ensureStaff() {
        const before = loadStaff();
        let staff = before.map((person, index) => ({
            recordId: person.recordId || `emp-legacy-${person.id || 'x'}-${index}`,
            id: String(person.id || ''),
            name: String(person.name || ''),
            role: person.role === 'admin' ? 'admin' : 'employee',
            active: person.active !== false,
            canEditOrdersStartingWith5: !!person.canEditOrdersStartingWith5,
            editFiveOnly: !!person.editFiveOnly,
            matchedSalesman: String(person.matchedSalesman || '').trim().slice(0, 80),
            editFor: Array.isArray(person.editFor)
                ? person.editFor.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 40)
                : []
        }));
        let dirty = staff.length !== before.length;
        const seedList = options.seedEmployees === false
            ? SEEDED_EMPLOYEES.filter((seed) => seed.recordId === 'emp-reserved-admin')
            : SEEDED_EMPLOYEES;
        seedList.forEach((seed) => {
            let existing = staff.find((person) => person.recordId === seed.recordId);
            if (!existing && (seed.canEditOrdersStartingWith5 || seed.role === 'admin' || seed.recordId === 'emp-reserved-admin')) {
                const seedName = String(seed.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
                existing = staff.find((person) => {
                    const key = String(person.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
                    return key === seedName
                        || (seed.recordId === 'emp-mohammed-al-fadul' && (key === 'mohammed al fadul' || key === 'mohammed al fadel'))
                        || (seed.recordId === 'emp-emad-harazi' && (key === 'emad harazi' || key === 'emad al harazi'));
                });
            }
            if (!existing) {
                staff.push({ ...seed });
                dirty = true;
                return;
            }
            if (seed.canEditOrdersStartingWith5) {
                if (!existing.canEditOrdersStartingWith5) dirty = true;
                existing.canEditOrdersStartingWith5 = true;
                if (seed.id && existing.id !== String(seed.id)) { existing.id = String(seed.id); dirty = true; }
                if (seed.name && existing.name !== seed.name) { existing.name = seed.name; dirty = true; }
            }
            if (seed.editFiveOnly) {
                if (!existing.editFiveOnly || existing.matchedSalesman || (existing.editFor && existing.editFor.length)) dirty = true;
                existing.editFiveOnly = true;
                existing.matchedSalesman = '';
                existing.editFor = [];
            }
            if (seed.role === 'admin' && seed.recordId === 'emp-reserved-admin') {
                if (existing.id !== 'osama1234' || existing.name !== 'admin' || existing.role !== 'admin') dirty = true;
                existing.id = 'osama1234';
                existing.name = 'admin';
                existing.role = 'admin';
                existing.active = true;
            }
            if (seed.role === 'admin' && (seed.recordId === 'emp-moath' || seed.recordId === 'emp-emad-harazi')) {
                if (existing.role !== 'admin') dirty = true;
                existing.role = 'admin';
                existing.active = true;
                if (seed.id) existing.id = String(seed.id);
                if (seed.name) existing.name = seed.name;
            }
        });
        // Refill wiped edit rights from the built-in map (deploy/boot safety net).
        if (options.seedEmployees === false) {
            if (dirty || before.length === 0) saveStaff(staff);
            return staff;
        }
        Object.keys(DEFAULT_EDIT_RIGHTS).forEach((recordId) => {
            const person = staff.find((item) => item.recordId === recordId);
            const fallback = DEFAULT_EDIT_RIGHTS[recordId];
            if (!person || !fallback || person.editFiveOnly || person.role === 'admin') return;
            const hasMatch = !!String(person.matchedSalesman || '').trim();
            const hasEdit = Array.isArray(person.editFor) && person.editFor.length > 0;
            if (hasMatch || hasEdit) return;
            person.matchedSalesman = String(fallback.matchedSalesman || '').trim();
            person.editFor = Array.isArray(fallback.editFor) ? fallback.editFor.slice() : [];
            dirty = true;
        });
        if (dirty || before.length === 0) saveStaff(staff);
        return staff;
    }
    function personKey(value) {
        return cleanText(value).replace(/[.]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    }
    function sanitizeEditFor(list) {
        const src = Array.isArray(list) ? list : (list ? [list] : []);
        const seen = new Set();
        const out = [];
        src.forEach((item) => {
            const name = cleanText(item).slice(0, 80);
            const key = personKey(name);
            if (!name || !key || seen.has(key)) return;
            seen.add(key);
            out.push(name);
        });
        return out.slice(0, 40);
    }
    function staffEditNames(person) {
        return sanitizeEditFor([person && person.name, person && person.matchedSalesman].concat((person && person.editFor) || []));
    }
    function orderNumberStartsWith5(order) {
        return String(order && order.orderNumber || '').trim().startsWith('5');
    }
    function isMohammedAlFadel(name) {
        const key = personKey(name);
        return key === 'mohammed al fadel' || key === 'mohammed al fadul';
    }
    function isOrder5Editor(user) {
        if (!user) return false;
        if (user.canEditOrdersStartingWith5) return true;
        return personKey(user.name) === 'reda salah' || isMohammedAlFadel(user.name);
    }
    function isFiveOnlyEditor(user) {
        if (!user) return false;
        if (user.editFiveOnly) return true;
        return isMohammedAlFadel(user.name);
    }
    function reservedColumnA(order) {
        const pools = [order && order.reservedFields, order && order.fromReservedFile ? order.fields : null];
        for (const pool of pools) {
            const hit = (Array.isArray(pool) ? pool : []).find((field) => String(field && field.col || '').trim().toUpperCase() === 'A');
            const text = cleanText(hit && hit.value);
            if (text && text !== '—' && text !== '-' && !/^(unassigned|salesman name)$/i.test(text)) return text;
        }
        return '';
    }
    function responsibleAdvisor(order) {
        // The Live sheet's "Salesman name" is column A of the Reserved Order File: that person owns the row.
        const columnA = reservedColumnA(order);
        if (columnA) return columnA;
        if (order && (order.fromReservedFile || (order.inReservedFile && order.inEsales === false))) {
            const own = cleanText(order.salesAdvisor);
            if (own && own !== '—' && !/^(unassigned|salesman name)$/i.test(own)) return own;
            return '';
        }
        const fields = Array.isArray(order && order.fields) ? order.fields : [];
        const fromColumn = fields.find((field) => String(field && field.col || '').toUpperCase() === 'T');
        const text = cleanText(fromColumn && fromColumn.value) || cleanText(order && order.salesAdvisor);
        if (!text || text === '—' || /^(unassigned|salesman name)$/i.test(text)) return '';
        return text;
    }
    function advisorOwnsOrder(user, order) {
        if (isFiveOnlyEditor(user)) return orderNumberStartsWith5(order);
        if (isOrder5Editor(user) && orderNumberStartsWith5(order)) return true;
        const advisor = responsibleAdvisor(order);
        if (!user || !advisor) return false;
        if (staffEditNames(user).some((name) => samePerson(name, advisor))) return true;
        return personKey(user.employeeNumber) === personKey(advisor);
    }
    // Same name ignoring case, dots, extra spaces and word order ("Ali Ahmed" = "ahmed  ali").
    function samePerson(a, b) {
        const x = personKey(a);
        const y = personKey(b);
        if (!x || !y) return false;
        if (x === y) return true;
        if (x.split(' ').sort().join(' ') === y.split(' ').sort().join(' ')) return true;
        return shortNameOf(x, y) || shortNameOf(y, x);
    }
    // "Samaher Al Amri" in the sheet = login "Samaher Abdulmoghni Al Amri": same first and last name and every
    // word of the short name is in the full name ("Al Asseri" and "Alasseri" count as the same word).
    function nameWords(key) {
        return key.replace(/\b(al|el)\s+(?=\S)/g, '$1').split(' ').filter(Boolean);
    }
    function shortNameOf(shortKey, fullKey) {
        const short = nameWords(shortKey);
        const full = nameWords(fullKey);
        if (short.length < 2 || short.length > full.length) return false;
        if (short[0] !== full[0] || short[short.length - 1] !== full[full.length - 1]) return false;
        return short.every((word) => full.includes(word));
    }
    function sessionUser(token) {
        const session = sessions.get(String(token || ''));
        if (!session) return null;
        const person = loadStaff().find((item) => item.recordId === session.recordId && item.active !== false);
        if (!person) return null;
        const canEditOrdersStartingWith5 = !!person.canEditOrdersStartingWith5
            || personKey(person.name) === 'reda salah'
            || isMohammedAlFadel(person.name);
        const editFiveOnly = !!person.editFiveOnly || isMohammedAlFadel(person.name);
        return {
            name: person.name,
            employeeNumber: person.id,
            recordId: person.recordId,
            role: person.role || 'employee',
            canEditOrdersStartingWith5,
            editFiveOnly,
            matchedSalesman: editFiveOnly ? '' : String(person.matchedSalesman || '').trim(),
            editFor: editFiveOnly ? [] : sanitizeEditFor(person.editFor)
        };
    }
    function clientIp(req) {
        return String((req && req.headers && req.headers['x-forwarded-for']) || (req && req.ip) || '').split(',')[0].trim();
    }
    function audit(req, event) {
        const now = new Date();
        const line = JSON.stringify({
            at: now.toISOString(),
            display: displayStamp(now),
            user: event.user || '',
            employeeNumber: event.employeeNumber || '',
            recordId: event.recordId || '',
            role: event.role || '',
            action: event.action || '',
            entity: event.entity || '',
            vin: event.vin || '',
            orderNumber: event.orderNumber || '',
            oldValue: event.oldValue == null ? '' : String(event.oldValue),
            newValue: event.newValue == null ? '' : String(event.newValue),
            ip: clientIp(req),
            source: event.source || 'reserved-orders',
            details: event.details || ''
        });
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.appendFileSync(auditFile, `${line}\n`, 'utf8');
    }
    function readAudit() {
        try {
            if (!fs.existsSync(auditFile)) return [];
            return fs.readFileSync(auditFile, 'utf8').split(/\n/).filter(Boolean).map((line) => {
                try { return JSON.parse(line); } catch (e) { return null; }
            }).filter(Boolean);
        } catch (e) {
            return [];
        }
    }
    function vinMovementKey(order) {
        const vin = normalizeVin(order && order.vin);
        if (vin && vin !== 'VINNOTFOUND' && vin !== 'VIN NOT FOUND') return `vin:${vin}`;
        const orderNo = cleanText(order && order.orderNumber).toLowerCase();
        return orderNo ? `order:${orderNo}` : '';
    }
    function employeeLabel(order) {
        const name = cleanText(order && order.salesAdvisor);
        return name && name !== 'UNASSIGNED' ? name : '';
    }
    function compareVinMovement(previousOrders, nextOrders) {
        const first = !previousOrders || !previousOrders.length;
        const group = (orders) => {
            const map = new Map();
            (orders || []).forEach((order) => {
                const key = vinMovementKey(order);
                if (!key) return;
                if (!map.has(key)) map.set(key, []);
                map.get(key).push(order);
            });
            return map;
        };
        const prev = group(previousOrders);
        const next = group(nextOrders);
        const rows = [];
        new Set([...prev.keys(), ...next.keys()]).forEach((key) => {
            const before = prev.get(key) || [];
            const after = next.get(key) || [];
            const beforeKeys = [...new Set(before.map((order) => personKey(employeeLabel(order))).filter(Boolean))];
            const afterKeys = [...new Set(after.map((order) => personKey(employeeLabel(order))).filter(Boolean))];
            const sample = after[0] || before[0] || {};
            let status = 'UNCHANGED';
            if (!before.length) status = 'NEW';
            else if (!after.length) status = 'REMOVED';
            else if (beforeKeys.length > 1 || afterKeys.length > 1) status = 'AMBIGUOUS';
            else if ((beforeKeys[0] || '') !== (afterKeys[0] || '')) status = 'REASSIGNED';
            if (first && after.length) status = 'NEW';
            rows.push({
                vin: sample.vin || '',
                orderNumber: sample.orderNumber || '',
                vehicle: sample.vehicle || '',
                previousEmployee: before.length ? (before.map(employeeLabel).filter(Boolean).filter((name, index, list) => list.indexOf(name) === index).join(', ') || '—') : '—',
                currentEmployee: after.length ? (after.map(employeeLabel).filter(Boolean).filter((name, index, list) => list.indexOf(name) === index).join(', ') || '—') : '—',
                status,
                at: ''
            });
        });
        const counts = { new: 0, reassigned: 0, removed: 0, unchanged: 0, ambiguous: 0, first };
        rows.forEach((row) => {
            const key = row.status === 'NEW' ? 'new' : row.status === 'REASSIGNED' ? 'reassigned' : row.status === 'REMOVED' ? 'removed' : row.status === 'AMBIGUOUS' ? 'ambiguous' : 'unchanged';
            counts[key] += 1;
        });
        return { counts, rows };
    }
    function writeArchive(live, actor, previousOrders) {
        fs.mkdirSync(archiveDir, { recursive: true });
        const version = `v-${Date.now()}`;
        const movement = compareVinMovement(previousOrders, live.orders || []);
        movement.rows.forEach((row) => { row.at = live.updatedAt || ''; });
        const stored = Object.assign({}, live, { pushId: version, movement });
        fs.writeFileSync(path.join(archiveDir, `${version}.json`), JSON.stringify(stored));
        const indexFile = path.join(archiveDir, 'index.json');
        const index = readJson(indexFile, []);
        const vins = new Set((live.orders || []).map((order) => normalizeVin(order.vin)).filter((vin) => vin && vin !== 'VINNOTFOUND'));
        index.push({
            version,
            at: live.updatedAt,
            display: displayStamp(new Date()),
            uploadedBy: actor.name || 'Admin Push',
            employeeNumber: actor.employeeNumber || '',
            esalesName: live.esalesName || '',
            boName: live.boName || '',
            reservedOrders: (live.report && live.report.reservedVinCount) || (live.orders || []).length,
            totalVins: vins.size,
            matched: (live.report && live.report.matchedOrders) || 0,
            unmatched: (live.report && live.report.unmatchedVins) || 0,
            movement: movement.counts,
            note: ''
        });
        fs.writeFileSync(indexFile, JSON.stringify(index, null, 2), 'utf8');
        return version;
    }
    ensureStaff();
    // Mirror any existing طلبات التسويق into the reserved live file once (never wipe).
    try {
        const existingMarketing = loadMarketing();
        if (existingMarketing.length) {
            const liveNow = loadLive();
            const liveCount = Array.isArray(liveNow.marketingRequests) ? liveNow.marketingRequests.length : 0;
            if (!liveCount) {
                syncMarketingIntoLive(existingMarketing);
                writeMarketingFile(existingMarketing);
            }
        }
    } catch (_) { /* ignore boot mirror errors */ }
    const boRulesApi = require('./bo-error-rules').attachBoErrorRules(app, {
        storeDir: options.storeDir,
        requireAdmin: openAdmin,
        audit,
        sessionUser,
        loadStaff,
        loadAnalysisTable() {
            if (typeof options.readAnalysisBackOrder === 'function') return options.readAnalysisBackOrder();
            const table = loadBoTable();
            return { headers: table.headers, rows: table.rows, fileName: '', updatedAt: '', sheetName: '' };
        }
    });
    function backOrderFromBuffer(buffer) {
        return backOrderTableFromBuffer(buffer);
    }
    function publish(sheets, bo, names, previous) {
        const rtlSheets = names.rtlSheets && names.rtlSheets.length
            ? names.rtlSheets
            : sheetsFromStored(readRtlStockForReserved);
        const salesSheets = names.salesSheets && names.salesSheets.length
            ? names.salesSheets
            : sheetsFromStored(options.readStoredSales);
        const previousOrders = previous || loadLive().orders || [];
        const rtlMap = indexRtlStockRows(rtlSheets);
        const built = buildReservedDataset({
            sheets,
            boRows: bo.rows,
            boHeaders: bo.headers,
            previous: previousOrders,
            rtlByVin: indexRtlAging(rtlSheets),
            rtlRows: rtlMap,
            reservedSheets: names.reservedSheets || []
        });
        if (!built.ok) return built;
        const reconciled = reconcileLiveOrders(previousOrders, built.orders);
        const removed = reconciled.removed;
        const orders = applyQueue(reconciled.orders).map(ensureOrderExpiry);
        // Existing VIN status is carried forward in buildReservedDataset; only new VINs start fresh.
        // Removed VINs → Sold: Col V invoice = Delivered; found without invoice = Proforma.
        const salesMap = indexSalesRawByVin(salesSheets);
        const soldIncoming = removed.map((order) => classifyRemovedOrder(order, rtlMap, salesMap));
        const soldKept = dropSoldVins(loadSold(), orders.map((order) => order.vin));
        const sold = mergeSoldRecords(soldKept, soldIncoming);
        saveSold(sold);
        const deliveredCount = soldIncoming.filter((item) => item.soldKind === 'delivered').length;
        const proformaCount = soldIncoming.filter((item) => item.soldKind === 'proforma').length;
        // Keep طلبات التسويق across every reserved-file Admin Push (never wipe the marketing store).
        const marketingKeep = loadMarketing();
        const live = preserveMarketingOnLive({
            updatedAt: new Date().toISOString(),
            esalesName: names.esalesName || '',
            rtlName: names.rtlName || ownRtlStockName(),
            boName: names.boName || '',
            report: Object.assign({}, built.report, {
                removedOrders: removed.length,
                soldCaptured: soldIncoming.length,
                soldDelivered: deliveredCount,
                soldProforma: proformaCount,
                soldTotal: sold.length,
                keptOrders: 0,
                orderCount: orders.length
            }),
            orders,
            marketingRequests: marketingKeep
        });
        const previousKeys = new Set(previousOrders.map((order) => order.key));
        const created = built.orders.filter((order) => !previousKeys.has(order.key)).length;
        const updated = built.orders.length - created;
        saveLive(live);
        writeMarketingFile(marketingKeep);
        const pushSource = names.source || 'admin-push';
        const pushOrigin = pushSourceLabel(pushSource);
        const version = writeArchive(live, names.actor || { name: 'Admin Push' }, previousOrders);
        audit(names.req, {
            user: (names.actor && names.actor.name) || 'Admin',
            employeeNumber: (names.actor && names.actor.employeeNumber) || '',
            role: 'admin',
            action: 'PUSH_LIVE',
            entity: 'dataset',
            source: pushSource,
            newValue: version,
            details: `Pushed from ${pushOrigin}. Reserved ${built.report.reservedVinCount}, matched ${built.report.matchedOrders}, new ${created}, updated ${updated}, removed ${removed.length} (delivered ${deliveredCount}, proforma ${proformaCount}), reserved file VINs ${built.report.reservedFileRows || 0} (new ${built.report.reservedFileAddedVins || 0}, changed so status cleared ${built.report.reservedFileChangedVins || 0}, unchanged so status kept ${built.report.reservedFileKeptVins || 0}, with expiry ${built.report.reservedFileExpiryVins || 0})`
        });
        if (created) {
            audit(names.req, {
                user: 'System',
                role: 'system',
                action: 'ORDER_CREATED',
                entity: 'order',
                source: pushSource,
                details: `${created} reserved order(s) added · from ${pushOrigin}`
            });
        }
        if (removed.length) {
            const sample = soldIncoming.map((item) => {
                const vin = item.vin && item.vin !== 'VIN NOT FOUND' ? item.vin : (item.orderNumber || item.key);
                return vin ? `${vin} (${item.soldLabel})` : '';
            }).filter(Boolean).slice(0, 30);
            audit(names.req, {
                user: 'System',
                role: 'system',
                action: 'ORDER_REMOVED',
                entity: 'order',
                source: pushSource,
                details: `${removed.length} VIN(s) moved to Sold VINs · from ${pushOrigin}${sample.length ? ': ' + sample.join(', ') : ''}`
            });
        }
        audit(names.req, {
            user: 'System',
            role: 'system',
            action: 'QUEUE_RECALCULATED',
            entity: 'queue',
            source: pushSource,
            details: `Queue ranked for ${built.orders.length} orders · from ${pushOrigin}`
        });
        notify();
        if (boRulesApi) boRulesApi.reanalyzeActive(names.req, 'BO_FILE_UPDATED');
        return { ...built, version, sold: soldIncoming, report: live.report };
    }

    app.get(API + '/staff-names', (req, res) => {
        const people = loadStaff()
            .filter((person) => person.active !== false && person.name)
            .map((person) => ({
                recordId: person.recordId,
                name: person.name,
                role: person.role === 'admin' ? 'admin' : 'employee'
            }))
            .sort((a, b) => a.name.localeCompare(b.name));
        res.json({ people, names: people.map((person) => person.name) });
    });
    app.post(API + '/login', (req, res) => {
        const recordId = String(req.body?.recordId || '').trim();
        const name = String(req.body?.name || '').trim();
        const password = String(req.body?.password || '').trim();
        const staff = loadStaff();
        let person = recordId ? staff.find((item) => item.recordId === recordId) : null;
        if (!person && name) {
            const matches = staff.filter((item) => item.name === name);
            person = matches.length === 1 ? matches[0] : null;
        }
        const sameNumber = staff.filter((item) => item.id === password && item.active !== false);
        if (!person && !name && sameNumber.length > 1) {
            audit(req, { action: 'LOGIN_FAILED', entity: 'session', role: 'employee', details: 'Duplicate employee ID requires a selected name', newValue: password });
            return res.status(401).json({ error: 'Select your name. That employee ID is shared.' });
        }
        // Shared admin account accepts the configured admin password (and legacy 1234), not only the stored employee id.
        const passwordOk = !!person && (
            password === String(person.id)
            || (person.recordId === 'emp-reserved-admin' && isAdminSecret(password))
            || (person.role === 'admin' && person.recordId === 'emp-reserved-admin' && isAdminSecret(password))
        );
        if (!person || person.active === false || !passwordOk) {
            audit(req, { user: name, action: 'LOGIN_FAILED', entity: 'session', role: 'employee', details: 'Name and employee ID did not match' });
            return res.status(401).json({ error: 'Name or employee ID is not valid.' });
        }
        const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
        sessions.set(token, { recordId: person.recordId });
        audit(req, { user: person.name, employeeNumber: person.id, recordId: person.recordId, role: person.role, action: 'LOGIN', entity: 'session', source: 'employee' });
        const canEditOrdersStartingWith5 = !!person.canEditOrdersStartingWith5
            || personKey(person.name) === 'reda salah'
            || isMohammedAlFadel(person.name);
        const editFiveOnly = !!person.editFiveOnly || isMohammedAlFadel(person.name);
        res.json({
            token,
            name: person.name,
            recordId: person.recordId,
            employeeNumber: person.id,
            role: person.role || 'employee',
            canEditOrdersStartingWith5,
            editFiveOnly,
            matchedSalesman: editFiveOnly ? '' : String(person.matchedSalesman || '').trim(),
            editFor: editFiveOnly ? [] : (Array.isArray(person.editFor) ? person.editFor : [])
        });
    });
    app.post(API + '/logout', (req, res) => {
        const user = sessionUser(req.body?.token);
        const reason = String(req.body?.reason || 'logout');
        if (user) {
            sessions.delete(String(req.body?.token || ''));
            audit(req, {
                user: user.name,
                employeeNumber: user.employeeNumber,
                recordId: user.recordId,
                role: user.role,
                action: reason === 'timeout' ? 'SESSION_TIMEOUT' : 'LOGOUT',
                entity: 'session',
                source: 'employee'
            });
        }
        res.json({ ok: true });
    });
    // Bump when employee UI must hard-refresh (sheet default, password notice, etc.). Does not touch order data.
    const EMPLOYEE_UI_REV = '20261203restore1';
    app.get(API + '/live', (req, res) => {
        const live = loadLive();
        const orders = withColorQueue((live.orders || []).map(ensureOrderExpiry), loadQueueBoTable());
        res.json({
            updatedAt: live.updatedAt || '',
            report: live.report || {},
            statuses: loadStatuses(),
            employeeStatuses: EMPLOYEE_STATUSES.slice(),
            sheetLayout: loadSheetLayout(),
            uiRev: EMPLOYEE_UI_REV,
            orders: orders.map(publicOrder)
        });
    });
    app.get(API + '/sheet-layout', (req, res) => {
        res.json(loadSheetLayout());
    });
    app.post(API + '/admin/sheet-layout', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const saved = saveSheetLayout({ order: req.body?.order, hidden: req.body?.hidden });
        audit(req, {
            user: 'Admin',
            role: 'admin',
            action: 'SHEET_LAYOUT_SAVED',
            entity: 'sheet',
            source: 'admin-merged',
            details: `${(saved.order || []).length} columns · ${(saved.hidden || []).length} hidden`
        });
        notify();
        res.json(saved);
    });
    app.get(API + '/statuses', (req, res) => {
        res.json({ statuses: loadStatuses() });
    });
    function applyOrderStatus(order, rawStatus, actor) {
        const now = new Date();
        const oldStatus = order.status || '';
        const matched = STATUSES.find((item) => item.toLowerCase() === String(rawStatus || '').trim().toLowerCase());
        const nextStatus = matched || cleanText(rawStatus);
        const changedDisplay = displayStamp(now);
        order.status = nextStatus;
        order.statusChangedBy = actor.name || 'Admin';
        order.statusChangedAt = localStamp(now);
        order.statusChangedDisplay = changedDisplay;
        order.statusChangedEmployeeNumber = actor.employeeNumber || '';
        order.history = Array.isArray(order.history) ? order.history : [];
        order.history.push({
            status: order.status,
            oldStatus,
            changedBy: order.statusChangedBy,
            employeeNumber: actor.employeeNumber || '',
            recordId: actor.recordId || '',
            changedAt: order.statusChangedAt,
            changedDisplay,
            source: actor.source || ''
        });
        return { oldStatus, now };
    }
    app.post(API + '/status', (req, res) => {
        const user = sessionUser(req.body?.token);
        if (!user) return res.status(401).json({ error: 'Session expired. Sign in again.' });
        loadStatuses();
        // Employees choose one of three statuses and must write a note with it.
        const chosenStatus = EMPLOYEE_STATUSES.find((item) => item.toLowerCase() === String(req.body?.status || '').trim().toLowerCase());
        if (!chosenStatus) return res.status(400).json({ error: 'Choose Payment, In progress or Cancelled.' });
        const rawStatus = chosenStatus;
        const statusNote = cleanText(req.body?.note).slice(0, 500);
        if (!statusNote) return res.status(400).json({ error: 'Write a note for this status first.' });
        const live = loadLive();
        const order = (live.orders || []).find((item) => item.key === String(req.body?.key || ''));
        if (!order) return res.status(404).json({ error: 'Order not found.' });
        if (!advisorOwnsOrder(user, order)) {
            audit(req, {
                user: user.name,
                employeeNumber: user.employeeNumber,
                recordId: user.recordId,
                role: user.role,
                action: 'STATUS_CHANGE_DENIED',
                entity: 'order',
                vin: order.vin,
                orderNumber: order.orderNumber,
                oldValue: order.status || '',
                newValue: rawStatus,
                source: 'employee',
                details: `Only ${responsibleAdvisor(order) || 'the assigned advisor'} can update this order`
            });
            return res.status(403).json({ error: 'Only the advisor responsible for this order can update it.' });
        }
        const { oldStatus } = applyOrderStatus(order, rawStatus, {
            name: user.name,
            employeeNumber: user.employeeNumber,
            recordId: user.recordId,
            source: 'employee'
        });
        // The note everyone sees in the Live sheet next to the status.
        const noteAt = new Date();
        order.statusNote = statusNote;
        order.statusNoteBy = user.name;
        order.statusNoteAt = localStamp(noteAt);
        order.statusNoteDisplay = displayStamp(noteAt);
        if (Array.isArray(order.history) && order.history.length) order.history[order.history.length - 1].note = statusNote;
        live.updatedAt = new Date().toISOString();
        saveLive(live);
        audit(req, {
            user: user.name,
            employeeNumber: user.employeeNumber,
            recordId: user.recordId,
            role: user.role,
            action: 'STATUS_CHANGED',
            entity: 'order',
            vin: order.vin,
            orderNumber: order.orderNumber,
            oldValue: oldStatus,
            newValue: `${order.status} — ${statusNote}`,
            source: 'employee'
        });
        notify();
        res.json({ ok: true, order: publicOrder(order) });
    });
    app.post(API + '/admin/status', (req, res) => {
        if (!requireAdmin(req, res)) return;
        loadStatuses();
        const rawStatus = String(req.body?.status || '').trim();
        if (!isKnownStatus(rawStatus)) return res.status(400).json({ error: 'Unknown status. Add it in Settings first.' });
        const live = loadLive();
        const order = (live.orders || []).find((item) => item.key === String(req.body?.key || ''));
        if (!order) return res.status(404).json({ error: 'Order not found.' });
        const { oldStatus } = applyOrderStatus(order, rawStatus, {
            name: 'Admin',
            employeeNumber: '',
            recordId: '',
            source: 'admin-merged'
        });
        live.updatedAt = new Date().toISOString();
        saveLive(live);
        audit(req, {
            user: 'Admin',
            role: 'admin',
            action: 'STATUS_CHANGED',
            entity: 'order',
            vin: order.vin,
            orderNumber: order.orderNumber,
            oldValue: oldStatus,
            newValue: order.status,
            source: 'admin-merged',
            details: 'Admin changed status from merged sheet'
        });
        notify();
        res.json({ ok: true, order });
    });
    // Restore a snapshot of reserved-orders-live.json (and optional staff/sold/marketing). Never deletes
    // unknown keys blindly: merges by order key and keeps whichever side has the richer status/note.
    app.post(API + '/admin/restore-snapshot', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const incoming = req.body && req.body.live;
        if (!incoming || !Array.isArray(incoming.orders)) {
            return res.status(400).json({ error: 'Body must include live.orders array from a snapshot.' });
        }
        const current = loadLive();
        // replaceOrders: use snapshot orders as the full live sheet (no orphan rows left behind).
        // Default remains merge-into-current so older restores stay non-destructive.
        const replaceOrders = req.body && (req.body.replaceOrders === true || req.body.mode === 'replace');
        const byKey = new Map();
        if (!replaceOrders) {
            (current.orders || []).forEach((order) => {
                if (order && order.key) byKey.set(String(order.key), order);
            });
        }
        let restored = 0;
        let kept = 0;
        let added = 0;
        (incoming.orders || []).forEach((snap) => {
            if (!snap || !snap.key) return;
            const key = String(snap.key);
            const cur = byKey.get(key);
            if (!cur) {
                byKey.set(key, snap);
                added += 1;
                restored += 1;
                return;
            }
            const snapNote = cleanText(snap.statusNote);
            const curNote = cleanText(cur.statusNote);
            const snapAt = Date.parse(snap.statusChangedAt || snap.statusNoteAt || snap.updatedAt || '') || 0;
            const curAt = Date.parse(cur.statusChangedAt || cur.statusNoteAt || cur.updatedAt || '') || 0;
            const snapHas = !!(cleanText(snap.status) || snapNote);
            const curHas = !!(cleanText(cur.status) || curNote);
            const preferSnap = (snapHas && !curHas)
                || (snapNote && !curNote)
                || (snapHas && snapAt >= curAt && (snapNote.length >= curNote.length || snapAt > curAt));
            if (preferSnap) {
                byKey.set(key, Object.assign({}, cur, snap));
                restored += 1;
            } else {
                kept += 1;
            }
        });
        const currentMarketing = loadMarketing();
        const incomingMarketing = Array.isArray(incoming.marketingRequests)
            ? incoming.marketingRequests
            : (Array.isArray(req.body.marketing) ? req.body.marketing : []);
        const marketingMerged = mergeMarketingLists(currentMarketing, incomingMarketing);
        const nextLive = preserveMarketingOnLive(Object.assign({}, current, incoming, {
            orders: Array.from(byKey.values()),
            updatedAt: new Date().toISOString(),
            restoredFromSnapshotAt: new Date().toISOString(),
            marketingRequests: marketingMerged
        }));
        saveLive(nextLive);
        writeMarketingFile(marketingMerged);
        if (Array.isArray(req.body.sold)) {
            saveSold(mergeSoldRecords(loadSold(), req.body.sold));
        }
        if (Array.isArray(req.body.staff) && req.body.staff.length) {
            const existing = loadStaff();
            const byId = new Map(existing.map((person) => [person.recordId, person]));
            req.body.staff.forEach((person) => {
                if (!person || !person.recordId) return;
                const prev = byId.get(person.recordId) || {};
                const next = Object.assign({}, prev, person);
                const prevEdit = Array.isArray(prev.editFor) ? prev.editFor.filter(Boolean) : [];
                const snapEdit = Array.isArray(person.editFor) ? person.editFor.filter(Boolean) : [];
                // Never let an empty snapshot wipe live edit rights.
                next.editFor = snapEdit.length ? sanitizeEditFor(snapEdit.concat(prevEdit)) : sanitizeEditFor(prevEdit);
                const prevMatch = cleanText(prev.matchedSalesman);
                const snapMatch = cleanText(person.matchedSalesman);
                next.matchedSalesman = snapMatch || prevMatch;
                if (prev.canEditOrdersStartingWith5 || person.canEditOrdersStartingWith5) {
                    next.canEditOrdersStartingWith5 = true;
                }
                byId.set(person.recordId, next);
            });
            saveStaff(Array.from(byId.values()));
        }
        if (Array.isArray(req.body.marketing) && req.body.marketing.length) {
            saveMarketing(mergeMarketingLists(loadMarketing(), req.body.marketing).slice(-500));
        }
        if (req.body.sheetLayout && typeof req.body.sheetLayout === 'object') {
            saveSheetLayout(req.body.sheetLayout);
        }
        if (Array.isArray(req.body.statuses) && req.body.statuses.length) {
            saveStatuses(req.body.statuses);
        }
        audit(req, {
            user: 'Admin',
            role: 'admin',
            action: 'SNAPSHOT_RESTORED',
            entity: 'live',
            source: 'admin',
            details: `restored=${restored} kept=${kept} added=${added} total=${nextLive.orders.length}`
        });
        notify();
        res.json({
            ok: true,
            restored,
            kept,
            added,
            orderCount: nextLive.orders.length,
            updatedAt: nextLive.updatedAt
        });
    });
    app.post(API + '/admin/statuses', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const action = String(req.body?.action || 'replace').toLowerCase();
        const current = loadStatuses();
        let next = current.slice();
        if (action === 'add') {
            const text = cleanText(req.body?.status);
            if (!text) return res.status(400).json({ error: 'Enter a status name.' });
            if (text.length > 80) return res.status(400).json({ error: 'Status name is too long.' });
            if (isKnownStatus(text)) return res.status(400).json({ error: 'That status already exists.' });
            next.push(text);
        } else if (action === 'remove') {
            const text = cleanText(req.body?.status);
            if (!text) return res.status(400).json({ error: 'Pick a status to remove.' });
            if (text === 'محجوز') return res.status(400).json({ error: 'The default status محجوز cannot be removed.' });
            next = next.filter((item) => item.toLowerCase() !== text.toLowerCase());
            if (!next.length) next = DEFAULT_STATUSES.slice();
        } else if (action === 'replace') {
            if (!Array.isArray(req.body?.statuses)) return res.status(400).json({ error: 'Send a statuses list.' });
            next = req.body.statuses;
        } else {
            return res.status(400).json({ error: 'Unknown action.' });
        }
        const saved = saveStatuses(next);
        audit(req, {
            user: 'Admin',
            role: 'admin',
            action: action === 'add' ? 'STATUS_ADDED' : (action === 'remove' ? 'STATUS_REMOVED' : 'STATUSES_UPDATED'),
            entity: 'statuses',
            newValue: saved.join(' | '),
            source: 'admin',
            details: 'Admin updated the shared status list for employees'
        });
        notify();
        res.json({ ok: true, statuses: saved });
    });
    app.post(API + '/admin/leader-note', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const live = loadLive();
        const order = (live.orders || []).find((item) => item.key === String(req.body?.key || ''));
        if (!order) return res.status(404).json({ error: 'Order not found.' });
        const text = String(req.body?.note || '').trim().slice(0, 2000);
        const now = new Date();
        const oldValue = order.leaderNote || '';
        order.leaderNote = text;
        order.leaderNoteBy = text ? 'Admin' : '';
        order.leaderNoteAt = text ? localStamp(now) : '';
        order.leaderNoteDisplay = text ? displayStamp(now) : '';
        live.updatedAt = now.toISOString();
        saveLive(live);
        audit(req, {
            user: 'Admin',
            role: 'admin',
            action: text ? 'LEADER_NOTE_SET' : 'LEADER_NOTE_CLEARED',
            entity: 'order',
            vin: order.vin,
            orderNumber: order.orderNumber,
            oldValue,
            newValue: text,
            source: 'admin',
            details: 'Leader note for the team'
        });
        notify();
        res.json({ ok: true, order: publicOrder(order) });
    });
    app.post(API + '/team-note', (req, res) => {
        res.status(403).json({ error: 'Only admin can write notes. Employees cannot add notes.' });
    });
    app.post(API + '/push', (req, res) => {
        try {
            if (!requireAdmin(req, res)) return;
            // RTL Stock replaces Stock E-Sales as the file pushed here. The VINs come from the Reserved Order File and
            // each one is checked in the RTL Stock. (A Stock E-Sales file is still accepted but no longer needed.)
            const rtlPushed = req.body?.rtlBase64 ? Buffer.from(String(req.body.rtlBase64), 'base64') : null;
            const esalesBuffer = req.body?.esalesBase64 ? Buffer.from(String(req.body.esalesBase64), 'base64') : null;
            // Back Order: pushed here when chosen (it is also saved into the Report Sheet's Back Order slot through
            // onSourceFiles below); otherwise the Report Sheet's stored Back Order file is used.
            const boBuffer = req.body?.boBase64 ? Buffer.from(String(req.body.boBase64), 'base64') : null;
            if (!rtlPushed && !esalesBuffer && !readRtlStockForReserved()) {
                return res.status(400).json({ error: 'Upload the RTL Stock file first.' });
            }
            if (!req.body?.reservedBase64 && !(typeof options.readStoredReserved === 'function' && options.readStoredReserved())) {
                return res.status(400).json({ error: 'Upload the Reserved Order File first.' });
            }
            const sheets = esalesBuffer && esalesBuffer.length ? sheetGridsFromBuffer(esalesBuffer) : [];
            const bo = boBuffer
                ? backOrderFromBuffer(boBuffer)
                : (typeof options.readStoredBackOrder === 'function' ? options.readStoredBackOrder() : { headers: [], rows: [] });
            // Reserved Order File: pushed with this request when chosen; otherwise
            // the last file stored by an Admin Push is checked again on every push.
            let reservedBuffer = req.body.reservedBase64 ? Buffer.from(String(req.body.reservedBase64), 'base64') : null;
            if (!reservedBuffer && typeof options.readStoredReserved === 'function') {
                try { reservedBuffer = options.readStoredReserved() || null; } catch (e) { reservedBuffer = null; }
            }
            const reservedSheets = reservedBuffer && reservedBuffer.length ? sheetGridsFromBuffer(reservedBuffer) : [];
            const rtlSheets = rtlPushed && rtlPushed.length ? sheetGridsFromBuffer(rtlPushed) : sheetsFromStored(readRtlStockForReserved);
            const salesSheets = sheetsFromStored(options.readStoredSales);
            const built = publish(sheets, bo, {
                esalesName: req.body.esalesName,
                rtlName: (rtlPushed && rtlPushed.length ? req.body.rtlName : '') || ownRtlStockName(),
                boName: boBuffer && boBuffer.length ? (req.body.boName || 'Back Order') : (options.storedBoLabel || 'BO hub (Toyota)'),
                reservedSheets,
                rtlSheets,
                salesSheets,
                req,
                source: 'reserved-admin',
                actor: { name: 'Admin · Reserved Orders' }
            });
            if (!built.ok) return res.status(400).json({ error: built.error, report: built.report });
            if (rtlPushed && rtlPushed.length) saveOwnRtlStock(rtlPushed, req.body.rtlName);
            let reportSheet = null;
            if (typeof options.onSourceFiles === 'function') {
                // RTL Stock is deliberately not passed here: it stays inside Reserved Orders.
                reportSheet = options.onSourceFiles({
                    esalesBuffer,
                    esalesName: req.body.esalesName,
                    boBuffer,
                    boName: req.body.boName || '',
                    reservedBuffer: req.body.reservedBase64 ? reservedBuffer : null,
                    reservedName: req.body.reservedName || ''
                });
            }
            res.json({ ok: true, updatedAt: loadLive().updatedAt, report: built.report, reportSheet });
        } catch (e) {
            res.status(500).json({ error: e.message || 'Could not read the Excel file.' });
        }
    });
    app.get(API + '/admin', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const live = loadLive();
        const orders = withColorQueue((live.orders || []).map(ensureOrderExpiry), loadQueueBoTable());
        const sold = loadSold();
        const marketingStore = loadMarketing().slice().reverse();
        const marketingLive = marketingStore.some((item) => !Array.isArray(item.fields) || !item.fields.length) ? loadBoTable() : null;
        res.json({
            updatedAt: live.updatedAt || '',
            esalesName: live.esalesName || '',
            rtlName: live.rtlName || ownRtlStockName(),
            boName: live.boName || '',
            report: live.report || {},
            statuses: loadStatuses(),
            sheetLayout: loadSheetLayout(),
            orders,
            sold,
            staff: loadStaff().map(publicStaff),
            marketing: marketingStore.map((item) => publicMarketing(item, marketingLive)),
            archive: readJson(path.join(archiveDir, 'index.json'), []),
            auditCount: readAudit().length
        });
    });
    app.get(API + '/sold', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const kind = String(req.query.kind || '').toLowerCase();
        let sold = loadSold();
        if (kind === 'delivered' || kind === 'proforma' || kind === 'untracked') {
            sold = sold.filter((item) => item.soldKind === kind);
        }
        res.json({ sold, counts: {
            total: loadSold().length,
            delivered: loadSold().filter((item) => item.soldKind === 'delivered').length,
            proforma: loadSold().filter((item) => item.soldKind === 'proforma').length,
            untracked: loadSold().filter((item) => item.soldKind === 'untracked').length
        } });
    });
    app.get(API + '/audit', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const q = String(req.query.q || '').toLowerCase();
        const action = String(req.query.action || '');
        const employee = String(req.query.employee || '').toLowerCase();
        const events = readAudit().filter((event) => {
            if (action && event.action !== action) return false;
            if (employee && !`${event.user} ${event.employeeNumber}`.toLowerCase().includes(employee)) return false;
            if (q && !JSON.stringify(event).toLowerCase().includes(q)) return false;
            return true;
        });
        res.json({ total: events.length, events: events.slice(-1000).reverse() });
    });
    app.get(API + '/archive', (req, res) => {
        if (!requireAdmin(req, res)) return;
        res.json({ versions: readJson(path.join(archiveDir, 'index.json'), []) });
    });
    app.get(API + '/archive/:version', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const version = String(req.params.version || '').replace(/[^a-z0-9-]/gi, '');
        const file = path.join(archiveDir, `${version}.json`);
        if (!version || !fs.existsSync(file)) return res.status(404).json({ error: 'Archive version not found.' });
        res.json(readJson(file, {}));
    });
    app.get(API + '/lookup', (req, res) => {
        const query = cleanText(req.query.q);
        const vin = normalizeVin(query);
        const live = loadLive();
        const order = (live.orders || []).find((item) => (vin && item.vin === vin) || (query && String(item.orderNumber) === query));
        const found = findPushedRow(query || (order && order.vin) || (order && order.orderNumber));
        const boItem = found.item;
        res.json({
            order: order ? publicOrder(order) : null,
            bo: found.row ? {
                orderNumber: (boItem && boItem.orderNumber) || (order && order.orderNumber) || query,
                vehicle: (boItem && boItem.vehicle) || '',
                exterior: (boItem && boItem.exterior) || '',
                interior: (boItem && boItem.interior) || '',
                details: found.row
            } : null,
            sources: {
                esales: live.esalesName || 'E-Sales',
                backorder: live.boName || 'Back Order',
                rtl: 'RTL'
            }
        });
    });
    app.get(API + '/bo-products', (req, res) => {
        res.json({ products: boProducts(loadBoTable()) });
    });
    app.get(API + '/alert-rules', (req, res) => {
        res.json({ alerts: loadAlerts().filter((rule) => rule.active !== false && rule.message && (rule.kind === 'bo_error' ? rule.errorId : rule.field)) });
    });
    app.get(API + '/alerts/match', (req, res) => {
        const query = cleanText(req.query.q).toLowerCase();
        if (!query) return res.json({ alerts: [] });
        const table = loadBoTable();
        const row = (table.rows || []).find((item) => Object.keys(item).some((key) => cleanText(item[key]).toLowerCase() === query));
        if (!row) return res.json({ alerts: [] });
        const bag = {};
        Object.keys(row).forEach((key) => { bag[String(key).toLowerCase()] = row[key]; });
        const alerts = loadAlerts().filter((rule) => rule.active !== false && rule.message && rule.field && rule.kind !== 'bo_error' && alertMatches(rule, bag));
        res.json({ alerts: alerts.map((rule) => ({ message: rule.message, tone: rule.tone })) });
    });
    app.get(API + '/alerts', (req, res) => {
        if (!requireAdmin(req, res)) return;
        res.json({ alerts: loadAlerts(), fields: boFieldCatalog(), products: boProducts(loadBoTable()).map((item) => item.product) });
    });
    app.post(API + '/alerts', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const alerts = (Array.isArray(req.body?.alerts) ? req.body.alerts : []).slice(0, 80).map(cleanAlert).filter((rule) => rule.message && (rule.kind === 'bo_error' ? rule.errorId : rule.field));
        saveAlerts(alerts);
        audit(req, { user: 'Admin', role: 'admin', action: 'ALERTS_SAVED', entity: 'alert', source: 'admin', details: `${alerts.length} BO alert rule(s)` });
        res.json({ ok: true, alerts });
    });
    function loadNotifications() {
        const data = readJson(notificationsFile, { items: [], reads: {} });
        return {
            items: Array.isArray(data && data.items) ? data.items : [],
            reads: data && data.reads && typeof data.reads === 'object' ? data.reads : {}
        };
    }
    function saveNotifications(store) {
        fs.mkdirSync(options.storeDir, { recursive: true });
        fs.writeFileSync(notificationsFile, JSON.stringify(store, null, 2), 'utf8');
    }
    function cleanNotification(raw) {
        const message = cleanText(raw && raw.message).slice(0, 2000);
        if (!message) return null;
        const recordIds = Array.isArray(raw && raw.recordIds)
            ? [...new Set(raw.recordIds.map((id) => cleanText(id)).filter(Boolean))].slice(0, 500)
            : [];
        return {
            id: `nt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
            title: cleanText(raw && raw.title).slice(0, 120),
            message,
            audience: recordIds.length ? { mode: 'selected', recordIds } : { mode: 'all', recordIds: [] },
            at: new Date().toISOString()
        };
    }
    function notificationAudienceLabel(item, staff) {
        if (!item.audience || item.audience.mode !== 'selected') return 'All employees';
        const names = (item.audience.recordIds || []).map((id) => {
            const person = (staff || []).find((p) => p.recordId === id);
            return person ? person.name : id;
        });
        return names.length ? names.join(', ') : 'All employees';
    }
    function notificationForUser(item, user) {
        if (!item.audience || item.audience.mode !== 'selected') return true;
        return (item.audience.recordIds || []).includes(user.recordId);
    }
    app.get(API + '/notifications', (req, res) => {
        if (!openAdmin(req, res)) return;
        const store = loadNotifications();
        const staff = loadStaff();
        res.json({
            notifications: store.items.slice().reverse().map((item) => ({
                ...item,
                audienceLabel: notificationAudienceLabel(item, staff),
                seenCount: Object.keys(store.reads[item.id] || {}).length
            })),
            staff: staff.filter((person) => person.active !== false && person.name).map(publicStaff)
        });
    });
    app.post(API + '/notifications', (req, res) => {
        if (!openAdmin(req, res)) return;
        const item = cleanNotification(req.body || {});
        if (!item) return res.status(400).json({ error: 'Write the notification message first.' });
        const store = loadNotifications();
        store.items.push(item);
        store.items = store.items.slice(-200);
        saveNotifications(store);
        audit(req, { user: 'Admin', role: 'admin', action: 'NOTIFICATION_SENT', entity: 'notification', source: 'admin', details: `${item.title || item.message.slice(0, 60)} · ${item.audience.mode === 'selected' ? item.audience.recordIds.length + ' employee(s)' : 'all employees'}` });
        notify();
        res.json({ ok: true, notification: item });
    });
    app.post(API + '/notifications/remove', (req, res) => {
        if (!openAdmin(req, res)) return;
        const id = cleanText(req.body && req.body.id);
        const store = loadNotifications();
        const before = store.items.length;
        store.items = store.items.filter((item) => item.id !== id);
        if (store.items.length === before) return res.status(404).json({ error: 'Notification not found.' });
        delete store.reads[id];
        saveNotifications(store);
        audit(req, { user: 'Admin', role: 'admin', action: 'NOTIFICATION_REMOVED', entity: 'notification', source: 'admin', details: id });
        notify();
        res.json({ ok: true });
    });
    app.get(API + '/my-notifications', (req, res) => {
        const user = sessionUser(req.query && req.query.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const store = loadNotifications();
        const items = store.items.filter((item) => notificationForUser(item, user)).slice(-50).reverse().map((item) => ({
            id: item.id,
            title: item.title || '',
            message: item.message,
            at: item.at,
            seen: Boolean((store.reads[item.id] || {})[user.recordId])
        }));
        res.json({ notifications: items, unread: items.filter((item) => !item.seen).length });
    });
    app.post(API + '/my-notifications/seen', (req, res) => {
        const user = sessionUser(req.body && req.body.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const id = cleanText(req.body && req.body.id);
        const store = loadNotifications();
        const item = store.items.find((entry) => entry.id === id);
        if (!item || !notificationForUser(item, user)) return res.status(404).json({ error: 'Notification not found.' });
        if (!store.reads[id]) store.reads[id] = {};
        store.reads[id][user.recordId] = new Date().toISOString();
        saveNotifications(store);
        res.json({ ok: true });
    });
    app.post(API + '/staff', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const name = String(req.body?.name || '').trim();
        const id = String(req.body?.id || '').trim();
        const role = req.body?.role === 'admin' ? 'admin' : 'employee';
        const active = req.body?.active !== false;
        const previousRecordId = String(req.body?.previousRecordId || '').trim();
        const matchedSalesman = cleanText(req.body?.matchedSalesman).slice(0, 80);
        const canEditOrdersStartingWith5 = req.body?.canEditOrdersStartingWith5 === true
            || req.body?.canEditOrdersStartingWith5 === 'true';
        if (!name || !id) return res.status(400).json({ error: 'Employee name and ID are required.' });
        const staff = loadStaff();
        const index = previousRecordId ? staff.findIndex((person) => person.recordId === previousRecordId) : -1;
        const editFor = req.body && Object.prototype.hasOwnProperty.call(req.body, 'editFor')
            ? sanitizeEditFor(req.body.editFor)
            : (index >= 0 ? sanitizeEditFor(staff[index].editFor) : []);
        let action = 'EMPLOYEE_ADDED';
        let oldValue = '';
        if (index >= 0) {
            oldValue = `${staff[index].name} / ${staff[index].active ? 'active' : 'inactive'} / ${staff[index].role}`;
            const wasActive = staff[index].active !== false;
            const keepFive = req.body && Object.prototype.hasOwnProperty.call(req.body, 'canEditOrdersStartingWith5')
                ? canEditOrdersStartingWith5
                : !!staff[index].canEditOrdersStartingWith5;
            const fiveOnly = isMohammedAlFadel(name) || staff[index].recordId === 'emp-mohammed-al-fadul' || !!staff[index].editFiveOnly;
            staff[index] = {
                ...staff[index],
                name,
                id,
                role,
                active,
                matchedSalesman: fiveOnly ? '' : matchedSalesman,
                editFor: fiveOnly ? [] : editFor,
                canEditOrdersStartingWith5: keepFive || fiveOnly,
                editFiveOnly: fiveOnly
            };
            action = !active && wasActive ? 'EMPLOYEE_DISABLED' : (active && !wasActive ? 'EMPLOYEE_ENABLED' : 'EMPLOYEE_EDITED');
        } else {
            const fiveOnly = isMohammedAlFadel(name);
            staff.push({
                recordId: `emp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
                name,
                id,
                role,
                active,
                matchedSalesman: fiveOnly ? '' : matchedSalesman,
                editFor: fiveOnly ? [] : editFor,
                canEditOrdersStartingWith5: canEditOrdersStartingWith5 || fiveOnly,
                editFiveOnly: fiveOnly
            });
        }
        saveStaff(staff);
        const actor = adminActor(req);
        audit(req, {
            user: actor.name,
            employeeNumber: actor.employeeNumber,
            recordId: actor.recordId,
            role: 'admin',
            action,
            entity: 'employee',
            oldValue,
            newValue: `${name} / ${id} / ${role} / ${active ? 'active' : 'inactive'}`,
            source: 'admin'
        });
        res.json({ ok: true, staff: staff.map(publicStaff) });
    });
    app.post(API + '/staff-rights', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const people = Array.isArray(req.body && req.body.people) ? req.body.people : [];
        if (!people.length) return res.status(400).json({ error: 'Select who can edit whose cars.' });
        const staff = loadStaff();
        const byId = new Map(staff.map((person) => [person.recordId, person]));
        let changed = 0;
        let preserved = 0;
        people.forEach((row) => {
            const recordId = String(row && row.recordId || '').trim();
            const person = byId.get(recordId);
            if (!person || person.role === 'admin') return;
            if (person.editFiveOnly) {
                person.matchedSalesman = '';
                person.editFor = [];
                person.canEditOrdersStartingWith5 = true;
                changed += 1;
                return;
            }
            const incomingMatch = cleanText(row.matchedSalesman).slice(0, 80);
            const incomingEdit = sanitizeEditFor(row.editFor).filter((name) => !samePerson(name, incomingMatch));
            const incomingEmpty = !incomingMatch && !incomingEdit.length;
            const existingMatch = cleanText(person.matchedSalesman);
            const existingEdit = sanitizeEditFor(person.editFor);
            const existingHas = !!(existingMatch || existingEdit.length);
            // Protect against the admin UI saving a blank form (no chips selected) and wiping live rights.
            // Explicit clear only when clearRights=true.
            if (incomingEmpty && existingHas && row.clearRights !== true && row.clearRights !== 'true') {
                preserved += 1;
            } else {
                person.matchedSalesman = incomingMatch;
                person.editFor = incomingEdit;
            }
            if (Object.prototype.hasOwnProperty.call(row, 'canEditOrdersStartingWith5')) {
                person.canEditOrdersStartingWith5 = row.canEditOrdersStartingWith5 === true || row.canEditOrdersStartingWith5 === 'true';
            }
            changed += 1;
        });
        saveStaff(staff);
        const actor = adminActor(req);
        audit(req, {
            user: actor.name,
            employeeNumber: actor.employeeNumber,
            recordId: actor.recordId,
            role: 'admin',
            action: 'EDIT_RIGHTS_SAVED',
            entity: 'employee',
            newValue: `${changed} people`,
            details: preserved ? `preserved ${preserved} non-empty right(s)` : '',
            source: 'admin'
        });
        res.json({ ok: true, staff: staff.map(publicStaff), preserved });
    });
    function publicMarketing(item, live) {
        let fields = Array.isArray(item.fields) ? item.fields : [];
        if (!fields.length && live && item.orderNumber) {
            const found = marketingOrder(item.orderNumber, live);
            if (found && !found.missingColumn && Array.isArray(found.fields)) fields = found.fields;
        }
        return {
            orderNumber: item.orderNumber || '',
            advisorName: item.advisorName || '',
            employeeNumber: item.employeeNumber || '',
            product: item.product || '',
            at: item.at || '',
            display: item.display || '',
            id: item.id || '',
            cancelled: item.cancelled === true,
            cancelledDisplay: item.cancelledDisplay || '',
            done: item.done === true,
            doneAt: item.doneAt || '',
            doneDisplay: item.doneDisplay || '',
            doneBy: item.doneBy || '',
            fields: fields.map((field) => ({
                label: cleanText(field && field.label).slice(0, 120),
                value: cleanText(field && field.value).slice(0, 2000)
            })).filter((field) => field.label && field.value)
        };
    }
    app.get(API + '/marketing/lookup', (req, res) => {
        const user = sessionUser(req.query?.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const query = cleanText(req.query?.q);
        if (!query) return res.status(400).json({ error: 'Enter the order number.' });
        const found = marketingOrder(query);
        if (found && found.missingColumn) return res.status(400).json({ error: 'The BO file has no order-number column.' });
        if (!found) return res.json({ found: false });
        res.json({ found: true, order: found });
    });
    app.post(API + '/marketing', (req, res) => {
        const user = sessionUser(req.body?.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const found = marketingOrder(req.body?.orderNumber);
        if (!found || found.missingColumn) {
            return res.status(400).json({ error: found && found.missingColumn ? 'The BO file has no order-number column.' : 'This order number is not in the BO file.' });
        }
        const store = loadMarketing();
        const token = found.orderNumber.replace(/\s+/g, '').toLowerCase();
        const index = store.findIndex((item) => item.recordId === user.recordId && String(item.orderNumber || '').replace(/\s+/g, '').toLowerCase() === token);
        const now = new Date();
        const entry = index >= 0 ? store[index] : { id: `mkt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}` };
        if (index >= 0) store.splice(index, 1);
        entry.orderNumber = found.orderNumber;
        entry.advisorName = user.name;
        entry.employeeNumber = user.employeeNumber;
        entry.recordId = user.recordId;
        entry.product = found.product || '';
        entry.fields = found.fields || [];
        entry.at = now.toISOString();
        entry.display = displayStamp(now);
        entry.cancelled = false;
        entry.cancelledAt = '';
        entry.cancelledDisplay = '';
        store.push(entry);
        saveMarketing(store.slice(-500));
        audit(req, {
            user: user.name,
            employeeNumber: user.employeeNumber,
            recordId: user.recordId,
            role: user.role,
            action: 'MARKETING_SENT',
            entity: 'marketing',
            orderNumber: found.orderNumber,
            source: 'employee',
            details: `${user.name} sent order ${found.orderNumber}`
        });
        notify();
        res.json({
            ok: true,
            request: {
                orderNumber: entry.orderNumber,
                advisorName: entry.advisorName,
                employeeNumber: entry.employeeNumber,
                product: entry.product,
                at: entry.at,
                display: entry.display
            }
        });
    });
    app.post(API + '/marketing/cancel', (req, res) => {
        const user = sessionUser(req.body?.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const id = cleanText(req.body?.id);
        const orderToken = cleanText(req.body?.orderNumber).replace(/\s+/g, '').toLowerCase();
        if (!id && !orderToken) return res.status(400).json({ error: 'Choose an order to cancel.' });
        const store = loadMarketing();
        const index = store.findIndex((item) => {
            if (item.recordId !== user.recordId) return false;
            if (id && item.id === id) return true;
            return !id && orderToken && String(item.orderNumber || '').replace(/\s+/g, '').toLowerCase() === orderToken;
        });
        if (index < 0) return res.status(404).json({ error: 'That order is not in your sent list.' });
        const entry = store[index];
        if (entry.cancelled !== true) {
            const now = new Date();
            entry.cancelled = true;
            entry.cancelledAt = now.toISOString();
            entry.cancelledDisplay = displayStamp(now);
            saveMarketing(store);
            audit(req, {
                user: user.name,
                employeeNumber: user.employeeNumber,
                recordId: user.recordId,
                role: user.role,
                action: 'MARKETING_CANCELLED',
                entity: 'marketing',
                orderNumber: entry.orderNumber,
                source: 'employee',
                details: `${user.name} cancelled order ${entry.orderNumber}`
            });
            notify();
        }
        res.json({ ok: true, request: publicMarketing(entry, null) });
    });
    app.get(API + '/marketing/mine', (req, res) => {
        const user = sessionUser(req.query?.token);
        if (!user) return res.status(401).json({ error: 'Sign in again.' });
        const mine = loadMarketing().filter((item) => item.recordId === user.recordId).reverse();
        const live = mine.some((item) => !Array.isArray(item.fields) || !item.fields.length) ? loadBoTable() : null;
        res.json({ requests: mine.map((item) => publicMarketing(item, live)) });
    });
    app.get(API + '/marketing', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const store = loadMarketing().slice().reverse();
        const live = store.some((item) => !Array.isArray(item.fields) || !item.fields.length) ? loadBoTable() : null;
        res.json({ requests: store.map((item) => publicMarketing(item, live)) });
    });
    app.post(API + '/marketing/done', (req, res) => {
        const id = cleanText(req.body && req.body.id);
        const orderToken = cleanText(req.body && req.body.orderNumber).replace(/\s+/g, '').toLowerCase();
        if (!id && !orderToken) return res.status(400).json({ error: 'Choose a marketing order to mark done.' });
        const store = loadMarketing();
        const index = store.findIndex((item) => {
            if (item.cancelled === true) return false;
            if (id && item.id === id) return true;
            return !id && orderToken && String(item.orderNumber || '').replace(/\s+/g, '').toLowerCase() === orderToken;
        });
        if (index < 0) return res.status(404).json({ error: 'That marketing order was not found.' });
        const entry = store[index];
        if (entry.done !== true) {
            const now = new Date();
            entry.done = true;
            entry.doneAt = now.toISOString();
            entry.doneDisplay = displayStamp(now);
            entry.doneBy = cleanText(req.body && req.body.doneBy) || 'Leader';
            saveMarketing(store);
            audit(req, {
                user: entry.doneBy,
                role: 'leader',
                action: 'MARKETING_DONE',
                entity: 'marketing',
                orderNumber: entry.orderNumber,
                source: 'report-sheet',
                details: `${entry.doneBy} stamped order ${entry.orderNumber} done`
            });
            notify();
        }
        res.json({ ok: true, request: publicMarketing(entry, null) });
    });
    function compactBoardOrder(order) {
        const queueOrders = Array.isArray(order.queueOrders) && order.queueOrders.length
            ? order.queueOrders
            : (Array.isArray(order.ahead) ? order.ahead : []);
        return {
            queueNumber: order.queueNumber == null ? null : order.queueNumber,
            orderNumber: order.orderNumber || '',
            vin: order.vin || '',
            salesAdvisor: order.salesAdvisor || '',
            customerName: order.customerName || '',
            paymentLabel: order.paymentLabel || '',
            status: order.status || order.lastStatus || '',
            statusNote: order.statusNote || '',
            statusNoteBy: order.statusNoteBy || '',
            statusChangedBy: order.statusChangedBy || '',
            statusChangedAt: order.statusChangedAt || '',
            statusChangedDisplay: order.statusChangedDisplay || '',
            leaderNote: order.leaderNote || '',
            leaderNoteBy: order.leaderNoteBy || '',
            leaderNoteDisplay: order.leaderNoteDisplay || '',
            vehicle: order.vehicle || '',
            product: order.vehicle || order.product || '',
            modelYear: order.modelYear || '',
            suffix: order.suffix || '',
            exterior: order.exterior || '',
            interior: order.interior || '',
            area: order.searchArea || order.rtlSearchArea || '',
            share: order.shareLevel || '',
            usage: order.usage || '',
            allocationAge: order.allocationAge || order.age || '',
            assignDate: order.assignDate || '',
            deadline: order.deadline || order.expiryDate || '',
            expiryDisplay: order.expiryDisplay || order.expiryDate || '',
            ahead: queueOrders,
            queueOrders,
            removed: order.removed === true,
            sold: order.sold === true,
            soldKind: order.soldKind || '',
            soldLabel: order.soldLabel || '',
            removedAt: order.removedAt || '',
            removedDisplay: order.removedDisplay || '',
            rtlFound: order.rtlFound === true,
            salesFound: order.salesFound === true,
            rtlDescription: order.rtlDescription || '',
            rtlRow: Array.isArray(order.rtlRow) ? order.rtlRow : [],
            salesDescription: order.salesDescription || '',
            invoiceDate: order.invoiceDate || '',
            proformaDate: order.proformaDate || ''
        };
    }
    function archiveIndex() {
        const index = readJson(path.join(archiveDir, 'index.json'), []);
        return Array.isArray(index) ? index : [];
    }
    function loadArchiveVersion(version) {
        const safe = String(version || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!safe.startsWith('v-')) return null;
        return readJson(path.join(archiveDir, `${safe}.json`), null);
    }
    function movementForVersion(version) {
        const index = archiveIndex();
        const at = index.findIndex((item) => item.version === version);
        const current = loadArchiveVersion(version);
        if (!current) return null;
        if (current.movement && Array.isArray(current.movement.rows)) return current.movement;
        const previous = at > 0 ? loadArchiveVersion(index[at - 1].version) : { orders: [] };
        const movement = compareVinMovement(at > 0 ? (previous && previous.orders) : [], current.orders || []);
        movement.rows.forEach((row) => { row.at = current.updatedAt || ''; });
        return movement;
    }
    app.get(API + '/board', (req, res) => {
        const version = String(req.query.version || '');
        const from = String(req.query.from || '');
        const to = String(req.query.to || '');
        const pushes = archiveIndex().map((item) => ({
            version: item.version,
            at: item.at || '',
            display: item.display || '',
            uploadedBy: item.uploadedBy || '',
            esalesName: item.esalesName || '',
            boName: item.boName || '',
            totalVins: item.totalVins || item.reservedOrders || 0,
            matched: item.matched || 0,
            movement: item.movement || null,
            note: item.note || ''
        }));
        if (from && to) {
            const older = loadArchiveVersion(from);
            const newer = loadArchiveVersion(to);
            if (!older || !newer) return res.status(404).json({ error: 'One of the selected snapshots could not be loaded.' });
            const movement = compareVinMovement(older.orders || [], newer.orders || []);
            movement.counts.first = false;
            return res.json({ compare: true, from, to, movement });
        }
        if (version) {
            const saved = loadArchiveVersion(version);
            if (!saved) return res.status(404).json({ error: 'That push snapshot could not be loaded.' });
            const movement = movementForVersion(version) || { counts: {}, rows: [] };
            const store = loadMarketing().slice().reverse();
            const bo = store.some((item) => !Array.isArray(item.fields) || !item.fields.length) ? loadBoTable() : null;
            return res.json({
                viewing: version,
                updatedAt: saved.updatedAt || '',
                esalesName: saved.esalesName || '',
                boName: saved.boName || '',
                report: saved.report || {},
                orders: (saved.orders || []).map(compactBoardOrder),
                requests: store.map((item) => publicMarketing(item, bo)),
                pushes,
                movement,
                retained: pushes.length
            });
        }
        const live = loadLive();
        const latest = pushes.length ? pushes[pushes.length - 1] : null;
        const movement = latest && latest.version ? (movementForVersion(latest.version) || { counts: {}, rows: [] }) : { counts: { new: 0, reassigned: 0, removed: 0, unchanged: 0, ambiguous: 0, first: true }, rows: [] };
        const store = loadMarketing().slice().reverse();
        const bo = store.some((item) => !Array.isArray(item.fields) || !item.fields.length) ? loadBoTable() : null;
        // Same enrichment as admin/employee live sheet so Q1–Q3 and notes match.
        const enriched = withColorQueue(live.orders || [], loadQueueBoTable());
        const soldOrders = loadSold().map((item) => compactBoardOrder(Object.assign({}, item, { removed: true, sold: true })));
        res.json({
            viewing: '',
            updatedAt: live.updatedAt || '',
            esalesName: live.esalesName || '',
            boName: live.boName || '',
            report: live.report || {},
            layout: loadSheetLayout(),
            orders: enriched.map(compactBoardOrder).concat(soldOrders),
            sold: soldOrders,
            requests: store.map((item) => publicMarketing(item, bo)),
            pushes,
            movement,
            retained: pushes.length
        });
    });

    const trackerRegion = /jubail/i.test(API) ? 'jubail' : 'esal';
    const trackerMonthsDir = path.join(options.storeDir, 'daily-tracker-months');
    function trackerMonthPath(month) {
        return path.join(trackerMonthsDir, `${trackerRegion}-${month}.json`);
    }
    function currentSaudiMonth() {
        return localStamp(new Date()).slice(0, 7);
    }
    function previousSaudiMonth() {
        const cur = currentSaudiMonth();
        const parts = cur.split('-').map(Number);
        const dt = new Date(Date.UTC(parts[0], parts[1] - 2, 1));
        return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}`;
    }
    function loadTrackerFreeze(month) {
        try {
            const fp = trackerMonthPath(month);
            if (!fs.existsSync(fp)) return null;
            return JSON.parse(fs.readFileSync(fp, 'utf8'));
        } catch {
            return null;
        }
    }
    function writeTrackerFreeze(payload, force) {
        const month = String((payload && payload.month) || '');
        if (!/^\d{4}-\d{2}$/.test(month)) return false;
        const cur = currentSaudiMonth();
        const fp = trackerMonthPath(month);
        if (month !== cur && fs.existsSync(fp) && !force) return false;
        fs.mkdirSync(trackerMonthsDir, { recursive: true });
        const body = {
            region: trackerRegion,
            month,
            workingDays: Math.max(1, Number(payload.workingDays) || 22),
            employees: Array.isArray(payload.employees) ? payload.employees.map((e) => ({
                name: String((e && e.name) || ''),
                target: Math.max(0, Number(e && e.target) || 0),
                vacation: !!(e && e.vacation)
            })) : [],
            frozenAt: localStamp(new Date())
        };
        fs.writeFileSync(fp, JSON.stringify(body, null, 2), 'utf8');
        return true;
    }
    function snapshotTargets() {
        if (typeof options.readTargetsSnapshot !== 'function') return null;
        try { return options.readTargetsSnapshot() || null; } catch (e) { return null; }
    }
    function ensureClosedMonthFreeze() {
        const prev = previousSaudiMonth();
        if (loadTrackerFreeze(prev)) return;
        const snap = snapshotTargets();
        if (!snap) return;
        writeTrackerFreeze({ month: prev, workingDays: snap.workingDays, employees: snap.employees }, false);
    }
    function collectOrderEvents(order, months, out) {
        const advisor = responsibleAdvisor(order) || order.salesAdvisor || '';
        const hist = Array.isArray(order.history) ? order.history : [];
        hist.forEach((h) => {
            const at = String((h && h.changedAt) || '');
            const month = at.slice(0, 7);
            if (months && months.size && !months.has(month)) return;
            out.push({
                key: order.key || '',
                vin: order.vin || '',
                orderNumber: order.orderNumber || '',
                salesAdvisor: advisor,
                status: (h && h.status) || '',
                oldStatus: (h && h.oldStatus) || '',
                changedAt: at,
                changedBy: (h && h.changedBy) || '',
                recordId: (h && h.recordId) || '',
                source: (h && h.source) || '',
                note: (h && h.note) || ''
            });
        });
    }
    function loadArchiveEvents(months) {
        const out = [];
        try {
            archiveIndex().slice(-48).forEach((item) => {
                const saved = loadArchiveVersion(item.version);
                if (!saved || !Array.isArray(saved.orders)) return;
                saved.orders.forEach((order) => collectOrderEvents(order, months, out));
            });
        } catch (e) { /* ignore */ }
        return out;
    }
    function uniqueEvents(list) {
        const seen = new Set();
        const out = [];
        (list || []).forEach((e) => {
            const id = `${e.vin}|${e.key}|${e.changedAt}|${e.status}|${e.oldStatus}`;
            if (seen.has(id)) return;
            seen.add(id);
            out.push(e);
        });
        return out;
    }
    function freezeDailyTrackerMonth(payload, force) {
        return writeTrackerFreeze(payload || {}, !!force);
    }
    app.get(API + '/tracker', (req, res) => {
        try {
            const now = localStamp(new Date());
            const cur = now.slice(0, 7);
            const prev = previousSaudiMonth();
            const wanted = String(req.query.month || '').trim();
            const month = /^\d{4}-\d{2}$/.test(wanted) ? wanted : '';
            const months = new Set(month ? [month] : [cur, prev]);
            ensureClosedMonthFreeze();
            const live = loadLive();
            const sold = loadSold();
            const events = [];
            (live.orders || []).forEach((order) => collectOrderEvents(order, months, events));
            (sold || []).forEach((order) => collectOrderEvents(order, months, events));
            if (month) loadArchiveEvents(months).forEach((row) => events.push(row));
            const advisorsMap = new Map();
            const employeeStatuses = new Set(['payment', 'in progress', 'cancelled']);
            (live.orders || []).forEach((order) => {
                const name = responsibleAdvisor(order) || order.salesAdvisor || '';
                if (!name) return;
                const row = advisorsMap.get(name) || { salesAdvisor: name, assigned: 0, notUpdated: 0, byStatus: {} };
                row.assigned += 1;
                const st = String(order.status || '').trim();
                if (!employeeStatuses.has(st.toLowerCase())) row.notUpdated += 1;
                else row.byStatus[st] = (row.byStatus[st] || 0) + 1;
                advisorsMap.set(name, row);
            });
            res.json({
                region: trackerRegion,
                updatedAt: live.updatedAt || '',
                now,
                month: month || cur,
                freeze: loadTrackerFreeze(month || cur),
                advisors: Array.from(advisorsMap.values()),
                events: uniqueEvents(events),
                staff: loadStaff().filter((person) => person.active !== false).map((person) => Object.assign({}, publicStaff(person), {
                    center: String(person.center || person.jubailCenter || '').trim()
                }))
            });
        } catch (err) {
            res.status(500).json({ error: err.message || 'tracker failed' });
        }
    });
    app.post(API + '/tracker/refreeze', (req, res) => {
        if (!requireAdmin(req, res)) return;
        const month = String((req.body && req.body.month) || '').trim();
        if (!/^\d{4}-\d{2}$/.test(month)) return res.status(400).json({ error: 'Send month as YYYY-MM.' });
        const snap = snapshotTargets() || {};
        writeTrackerFreeze({
            month,
            workingDays: req.body.workingDays != null ? req.body.workingDays : snap.workingDays,
            employees: Array.isArray(req.body.employees) ? req.body.employees : snap.employees
        }, true);
        res.json({ ok: true, freeze: loadTrackerFreeze(month) });
    });

    return {
        sessionUser,
        staffEditNames,
        freezeDailyTrackerMonth,
        refreshFromBuffers(esalesBuffer, boBuffer, names) {
            if (!esalesBuffer || !esalesBuffer.length) {
                if (boRulesApi) boRulesApi.reanalyzeActive((names && names.req) || null, 'BO_FILE_UPDATED');
                return null;
            }
            const sheets = sheetGridsFromBuffer(esalesBuffer);
            const bo = backOrderFromBuffer(boBuffer);
            const meta = names || {};
            const rtlSheets = meta.rtlBuffer && meta.rtlBuffer.length
                ? sheetGridsFromBuffer(meta.rtlBuffer)
                : (meta.rtlSheets && meta.rtlSheets.length ? meta.rtlSheets : sheetsFromStored(options.readStoredRtl));
            const salesSheets = meta.salesBuffer && meta.salesBuffer.length
                ? sheetGridsFromBuffer(meta.salesBuffer)
                : (meta.salesSheets && meta.salesSheets.length ? meta.salesSheets : sheetsFromStored(options.readStoredSales));
            const reservedSheets = meta.reservedBuffer && meta.reservedBuffer.length
                ? sheetGridsFromBuffer(meta.reservedBuffer)
                : (meta.reservedSheets || []);
            return publish(sheets, bo, Object.assign({}, meta, { rtlSheets, salesSheets, reservedSheets }));
        },
        reanalyzeActive(req) {
            if (boRulesApi) boRulesApi.reanalyzeActive(req || null, 'BO_FILE_UPDATED');
        }
    };
}

module.exports = {
    DEFAULT_STATUSES,
    get STATUSES() { return getStatuses(); },
    get STATUS_SET() { return new Set(getStatuses().map((s) => s.toLowerCase())); },
    getStatuses,
    syncStatusCache,
    isKnownStatus,
    parseDottedDmy,
    parseExcelDate,
    parseLocalStamp,
    displayStamp,
    localStamp,
    normalizeVin,
    normalizePayment,
    ensureOrderExpiry,
    normalizeStatus,
    sheetGridsFromBuffer,
    backOrderTableFromBuffer,
    firstWorksheetTableFromBuffer,
    calculateQueueNumber,
    getNextThreeOrders,
    buildReservedDataset,
    reconcileLiveOrders,
    publicOrder,
    attachReservedOrders
};