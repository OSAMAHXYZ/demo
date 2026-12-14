'use strict';

const fs = require('fs');
const path = require('path');

const BUCKET_LABEL = {
  contacted: 'Contacted',
  not_contacted: 'Not Contacted',
  in_progress: 'In Progress',
  unknown: 'Unknown',
  unmatched: 'Unmatched — No Contact Record',
  contact_only: 'Contact tracking only',
};

function text(value) {
  if (value == null || value === '') return '';
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Math.abs(value - Math.round(value)) < 1e-6) return String(Math.round(value));
    return String(value);
  }
  return String(value).replace(/\s+/g, ' ').trim();
}

function headerText(value) {
  return text(value).toLowerCase().replace(/[_./#]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function matchKey(value) {
  let key = text(value).replace(/^'/, '').replace(/\.0+$/, '').replace(/\s+/g, '').toUpperCase();
  if (!key) return '';
  if (/^\d+$/.test(key)) key = key.replace(/^0+/, '') || '0';
  return key;
}

function personName(value) {
  return text(value).toLowerCase().replace(/[^a-z0-9\u0600-\u06ff]+/gi, ' ').replace(/\s+/g, ' ').trim();
}

function columnLetter(index) {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function stampOf(value) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.getTime();
  if (typeof value === 'number' && value > 20000 && value < 80000) {
    return Math.round((value - 25569) * 86400 * 1000);
  }
  const parsed = Date.parse(text(value));
  return Number.isNaN(parsed) ? 0 : parsed;
}

function contactBucket(value) {
  const raw = headerText(value);
  if (!raw) return 'unknown';
  if (/^(not[\s-]*contact|no[\s-]*contact|uncontact|did not|not yet|no answer|unsuccessful|failed|لم)/.test(raw) || raw === 'no' || raw === 'n') {
    return 'not_contacted';
  }
  if (/in[\s-]*progress|pending|follow[\s-]*up|open|working|قيد|جاري/.test(raw)) return 'in_progress';
  if (/contacted|successful|answered|connected|^yes$|^y$|^done$|تم/.test(raw)) return 'contacted';
  return 'unknown';
}

function readWorkbook(buffer, xlsx, prefer) {
  const book = xlsx.read(buffer, { type: 'buffer', cellDates: true });
  const names = book.SheetNames || [];
  let sheetName = names.find((name) => prefer(name)) || '';
  let warned = '';
  if (!sheetName) {
    if (names.length === 1) {
      sheetName = names[0];
      warned = `No matching worksheet; used “${sheetName}”.`;
    } else {
      const error = new Error(`Worksheet not found. Sheets: ${names.join(', ') || 'none'}`);
      error.errors = [error.message];
      throw error;
    }
  }
  const sheet = book.Sheets[sheetName];
  if (!sheet || !sheet['!ref']) return { sheetName, rows: [], warning: warned };
  const rows = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true, blankrows: false });
  return { sheetName, rows, warning: warned };
}

function headerIndex(rows) {
  const hints = ['transaction', 'lead', 'status', 'contact', 'employee', 'prospect', 'customer', 'model', 'centre', 'center', 'source', 'phone', 'mobile', 'created'];
  let best = 0;
  let score = -1;
  const limit = Math.min(rows.length, 30);
  for (let i = 0; i < limit; i += 1) {
    const line = rows[i] || [];
    let points = 0;
    line.forEach((cell) => {
      const name = headerText(cell);
      if (name && hints.some((hint) => name.includes(hint))) points += 1;
    });
    if (points > score) {
      score = points;
      best = i;
    }
  }
  return score > 0 ? best : 0;
}

function fillRate(rows, start, column) {
  let seen = 0;
  let filled = 0;
  for (let i = start; i < rows.length; i += 1) {
    if (!(rows[i] || []).some((cell) => text(cell))) continue;
    seen += 1;
    if (matchKey(rows[i][column])) filled += 1;
  }
  return { seen, filled, rate: seen ? filled / seen : 0 };
}

function contactFixedLayout(rows, start) {
  const lead = fillRate(rows, start + 1, 2);
  if (lead.rate < 0.2 && !(lead.filled > 0 && lead.seen <= 5)) return null;
  let flagged = 0;
  let names = 0;
  let seen = 0;
  for (let i = start + 1; i < rows.length; i += 1) {
    const line = rows[i] || [];
    if (!line.some((cell) => text(cell))) continue;
    seen += 1;
    if (text(line[4])) names += 1;
    const bucket = contactBucket(line[6]);
    if (bucket === 'contacted' || bucket === 'not_contacted' || bucket === 'in_progress') flagged += 1;
  }
  if (!seen || flagged < 1 || names < 1) return null;
  if (flagged / seen < 0.4) return null;
  return { leadNumber: 2, status: 3, employeeName: 4, contactFlag: 6 };
}

function crmKeyColumn(rows, start, contactKeys) {
  if (contactKeys && contactKeys.size) {
    const width = rows.slice(start, Math.min(rows.length, start + 80)).reduce((max, line) => Math.max(max, (line || []).length), 0);
    let best = { index: -1, hits: 0 };
    for (let column = 0; column < width; column += 1) {
      let hits = 0;
      for (let i = start + 1; i < rows.length; i += 1) {
        const key = matchKey((rows[i] || [])[column]);
        if (key && contactKeys.has(key)) hits += 1;
      }
      if (hits > best.hits) best = { index: column, hits };
    }
    if (best.index >= 0 && best.hits > 0) {
      const header = text((rows[start] || [])[best.index]) || 'lead number';
      return {
        index: best.index,
        warning: best.index === 2 ? '' : `CRM lead numbers were matched on column ${columnLetter(best.index)} (${header}).`,
      };
    }
  }
  return keyColumn(rows, start);
}

function resolveModelColumn(headers) {
  const norm = headers.map(headerText);
  const columnH = norm[7] || '';
  const namedOther = /source|status|date|phone|mobile|employee|centre|center|branch|type|prospect|customer|transaction|created|telephone/;
  if (/model|موديل|طراز|vehicle/.test(columnH)) return 7;
  const named = pickColumn(norm, [(name) => /model|موديل|طراز/.test(name) && !/year/.test(name)]);
  if (columnH && namedOther.test(columnH) && named >= 0) return named;
  return 7;
}

function keyColumn(rows, start) {
  const headers = (rows[start] || []).map(headerText);
  const primary = fillRate(rows, start + 1, 2);
  if (primary.rate >= 0.2 || (primary.filled > 0 && primary.seen <= 5)) {
    return { index: 2, warning: '' };
  }
  const idHeader = /transaction|lead\s*(no|num|number|id)|trx|txn/;
  for (let column = 0; column < headers.length; column += 1) {
    if (column === 2 || !idHeader.test(headers[column])) continue;
    const rate = fillRate(rows, start + 1, column);
    if (rate.rate >= 0.2) {
      return {
        index: column,
        warning: `Column C was empty, so rows were matched on column ${columnLetter(column)} (${text(rows[start][column]) || 'identifier'}).`,
      };
    }
  }
  if (primary.filled) return { index: 2, warning: '' };
  return { index: -1, warning: '' };
}

function isEmployeeNameHeader(name) {
  if (!name) return false;
  if (/date|time|phone|mobile|number|\bno\b|\bid\b|code/.test(name)) return false;
  return /employee name|salesman|sales advisor|sales consultant|consultant|assigned|assignee|owner|responsible|salesperson|sales person|advisor/.test(name);
}

function identityFromFields(fields) {
  let name = '';
  let number = '';
  Object.keys(fields || {}).forEach((key) => {
    const header = headerText(key);
    const value = text(fields[key]);
    if (!value) return;
    if (!number && /employee\s*(no|num|number|id|code)|emp\s*(no|num|number|id)|staff\s*(id|no|number)/.test(header)) number = value;
    if (!name && isEmployeeNameHeader(header)) name = value;
  });
  return { name, number };
}

function employeeIdentity(row) {
  let name = text(row.employeeName);
  let number = text(row.employeeNumber);
  const extra = identityFromFields(row.fields);
  if (!name) name = extra.name;
  if (!number) number = extra.number;
  if (/^\d{4,7}$/.test(name)) {
    if (!number) number = name;
    name = '';
  }
  if (/^(unassigned|not assigned|غير محدد)$/i.test(name)) name = '';
  return { name, number };
}

function pickColumn(headers, tests) {
  for (let i = 0; i < tests.length; i += 1) {
    const index = headers.findIndex((name) => name && tests[i](name));
    if (index >= 0) return index;
  }
  return -1;
}

function mapColumns(headers, role) {
  const statusTests = role === 'contact'
    ? [
      (name) => /contact status|call status|contact result/.test(name),
      (name) => name === 'status' || name === 'contacted',
    ]
    : [
      (name) => /crm status|lead status|transaction status/.test(name),
      (name) => name === 'status',
    ];
  return {
    leadNumber: pickColumn(headers, [(name) => /lead\s*(no|num|number|id|#)/.test(name) || name === 'lead']),
    prospect: pickColumn(headers, [(name) => /prospect|customer name|client name/.test(name) || name === 'name' || name === 'customer']),
    model: pickColumn(headers, [(name) => /\bmodel\b/.test(name) && !/year|code/.test(name)]),
    employeeNumber: pickColumn(headers, [(name) => /employee\s*(no|num|number|id|code)|emp\s*(no|num|number|id)|staff\s*(id|no|number)/.test(name)]),
    employeeName: pickColumn(headers, [
      (name) => isEmployeeNameHeader(name),
      (name) => name === 'employee' || name === 'assigned' || name === 'owner' || name === 'advisor',
    ]),
    centre: pickColumn(headers, [(name) => /centre|center|branch|showroom/.test(name)]),
    leadSource: pickColumn(headers, [(name) => /lead source|^source$|enquiry source|inquiry source|مصدر|channel|القناة/.test(name)]),
    leadType: pickColumn(headers, [(name) => /lead type/.test(name) || name === 'type']),
    initialContact: pickColumn(headers, [(name) => /initial contact|first contact/.test(name) && !/status/.test(name)]),
    status: pickColumn(headers, statusTests),
    created: pickColumn(headers, [(name) => /created date|creation date|created on/.test(name) || name === 'created']),
    telephone: pickColumn(headers, [(name) => /telephone|phone|mobile/.test(name) && !/status/.test(name)]),
  };
}

function rowObject(line, columns, keyIndex, role) {
  const valueAt = (index) => (index >= 0 ? line[index] : '');
  const statusRaw = text(valueAt(columns.status));
  const flagRaw = columns.contactFlag >= 0 ? text(valueAt(columns.contactFlag)) : '';
  const createdRaw = valueAt(columns.created);
  const employeeName = text(valueAt(columns.employeeName));
  const employeeNumber = text(valueAt(columns.employeeNumber));
  const fields = {};
  const headerNames = columns.headers || [];
  headerNames.forEach((name, index) => {
    if (!name || index === keyIndex || Object.values(columns).includes(index)) return;
    const shown = text(line[index]);
    if (shown && Object.keys(fields).length < 16) fields[text(name)] = shown;
  });
  return {
    kind: role === 'contact' ? 'contact' : 'crm',
    leadNumber: text(valueAt(columns.leadNumber)),
    transactionNo: text(line[keyIndex]),
    matchKey: matchKey(line[keyIndex]),
    prospect: text(valueAt(columns.prospect)),
    model: text(valueAt(columns.model)),
    employeeName,
    employeeNumber,
    employeeKey: `${employeeNumber.toUpperCase()}|${personName(employeeName)}`,
    centre: text(valueAt(columns.centre)),
    leadSource: text(valueAt(columns.leadSource)),
    leadType: text(valueAt(columns.leadType)),
    initialContact: text(valueAt(columns.initialContact)),
    contactStatusRaw: role === 'contact' ? (flagRaw || statusRaw) : '',
    dataStatus: role === 'contact' && columns.contactFlag >= 0 ? statusRaw : '',
    crmStatus: role === 'crm' ? statusRaw : '',
    bucket: role === 'contact' ? contactBucket(columns.contactFlag >= 0 ? flagRaw : statusRaw) : 'unmatched',
    createdDate: text(createdRaw),
    createdSort: stampOf(createdRaw),
    telephone: text(valueAt(columns.telephone)),
    fields,
  };
}

function parseSheet(table, role, contactKeys) {
  const warnings = [];
  if (table.warning) warnings.push(table.warning);
  const rows = table.rows || [];
  if (!rows.length) {
    const error = new Error(`${role === 'contact' ? 'Contact tracking' : 'CRM'} file has no rows.`);
    error.errors = [error.message];
    throw error;
  }
  const start = headerIndex(rows);
  const fixed = role === 'contact' ? contactFixedLayout(rows, start) : null;
  const key = role === 'crm' ? crmKeyColumn(rows, start, contactKeys) : keyColumn(rows, start);
  if (fixed) key.index = fixed.leadNumber;
  if (key.index < 0) {
    const error = new Error(`${role === 'contact' ? 'Contact tracking' : 'CRM'} file has no identifier in column C.`);
    error.errors = [error.message];
    throw error;
  }
  if (key.warning) warnings.push(key.warning);
  if (fixed) warnings.push('Data sheet read as column C lead, column D status, column E employee, column G contacted.');
  const headers = (rows[start] || []).map((cell) => text(cell));
  const columns = mapColumns(headers.map(headerText), role);
  columns.headers = headers;
  columns.contactFlag = -1;
  if (fixed) {
    columns.leadNumber = fixed.leadNumber;
    columns.status = fixed.status;
    columns.employeeName = fixed.employeeName;
    columns.contactFlag = fixed.contactFlag;
    if (columns.employeeNumber === fixed.employeeName) columns.employeeNumber = -1;
  }
  if (role === 'crm') {
    columns.model = resolveModelColumn(headers);
    if (columns.leadNumber < 0) columns.leadNumber = key.index;
  }
  const data = [];
  for (let i = start + 1; i < rows.length; i += 1) {
    const line = rows[i] || [];
    if (!line.some((cell) => text(cell))) continue;
    data.push(rowObject(line, columns, key.index, role));
  }
  if (!data.length) {
    const error = new Error(`${role === 'contact' ? 'Contact tracking' : 'CRM'} file has headers but no data rows.`);
    error.errors = [error.message];
    throw error;
  }
  return { rows: data, warnings, sheetName: table.sheetName, columns };
}

function indexByKey(rows) {
  const groups = new Map();
  rows.forEach((row) => {
    if (!row.matchKey) return;
    if (!groups.has(row.matchKey)) groups.set(row.matchKey, []);
    groups.get(row.matchKey).push(row);
  });
  return groups;
}

function buildDataset(contactTable, crmTable) {
  const contact = parseSheet(contactTable, 'contact');
  const contactKeys = new Set(contact.rows.map((row) => row.matchKey).filter(Boolean));
  const crm = parseSheet(crmTable, 'crm', contactKeys);
  const warnings = contact.warnings.concat(crm.warnings);
  const contactGroups = indexByKey(contact.rows);
  const crmGroups = indexByKey(crm.rows);
  const contactMissingId = contact.rows.filter((row) => !row.matchKey).length;
  const crmMissingId = crm.rows.filter((row) => !row.matchKey).length;
  const contactUnresolved = contact.rows.filter((row) => row.matchKey && contactGroups.get(row.matchKey).length > 1).length;
  const crmUnresolved = crm.rows.filter((row) => row.matchKey && crmGroups.get(row.matchKey).length > 1).length;
  if (contact.columns.status < 0) {
    warnings.push('No contact-status column was found. Matched rows stay Unknown and are not counted as Not Contacted.');
  }

  const usedContact = new Set();
  let employeeIssueCount = 0;
  let unknownStatus = 0;
  const merged = [];

  crm.rows.forEach((row) => {
    const next = { ...row, fields: { ...row.fields } };
    const group = row.matchKey ? contactGroups.get(row.matchKey) : null;
    const crmDup = row.matchKey && crmGroups.get(row.matchKey).length > 1;
    if (!row.matchKey || crmDup || !group || group.length !== 1) {
      next.bucket = 'unmatched';
      next.contactStatus = BUCKET_LABEL.unmatched;
      merged.push(next);
      return;
    }
    const source = group[0];
    usedContact.add(source);
    next.bucket = source.bucket;
    next.contactStatusRaw = source.contactStatusRaw;
    next.dataStatus = source.dataStatus || '';
    next.contactStatus = BUCKET_LABEL[source.bucket] || BUCKET_LABEL.unknown;
    if (source.bucket === 'unknown') unknownStatus += 1;
    if (source.leadNumber) next.leadNumber = source.leadNumber;
    if (!next.initialContact) next.initialContact = source.initialContact;
    if (!next.telephone) next.telephone = source.telephone;
    if (personName(row.employeeName) && personName(source.employeeName) && personName(row.employeeName) !== personName(source.employeeName)) {
      employeeIssueCount += 1;
      next.fields['Employee name check'] = `CRM ${row.employeeName} / data ${source.employeeName}`;
    }
    if (source.employeeName) next.employeeName = source.employeeName;
    else if (!next.employeeName) next.employeeName = source.employeeName;
    if (source.employeeNumber) next.employeeNumber = source.employeeNumber;
    else if (!next.employeeNumber) next.employeeNumber = source.employeeNumber;
    next.employeeKey = `${text(next.employeeNumber).toUpperCase()}|${personName(next.employeeName)}`;
    merged.push(next);
  });

  contact.rows.forEach((row) => {
    if (usedContact.has(row) || !row.matchKey || (contactGroups.get(row.matchKey) || []).length !== 1) return;
    if (crmGroups.has(row.matchKey) && crmGroups.get(row.matchKey).length === 1) return;
    merged.push({
      ...row,
      kind: 'contact',
      bucket: 'contact_only',
      contactStatus: BUCKET_LABEL.contact_only,
      fields: { ...row.fields },
    });
  });

  merged.forEach((row, index) => {
    row.id = `r${index + 1}`;
  });

  const matched = merged.filter((row) => row.kind === 'crm' && row.bucket !== 'unmatched').length;
  const unmatched = merged.filter((row) => row.bucket === 'unmatched').length;
  const contacted = merged.filter((row) => row.bucket === 'contacted').length;
  const notContacted = merged.filter((row) => row.bucket === 'not_contacted').length;
  const inProgress = merged.filter((row) => row.bucket === 'in_progress').length;
  const contactOnly = merged.filter((row) => row.bucket === 'contact_only').length;
  const reconciliation = {
    equation: `CRM ${matched + unmatched} = Matched ${matched} + Unmatched ${unmatched}. Matched = Contacted ${contacted} + Not Contacted ${notContacted} + In Progress ${inProgress} + Unknown ${unknownStatus}`,
    contactOnly,
    contactUnresolved,
    crmUnresolved,
    contactMissingId,
    crmMissingId,
    unknownStatus,
    employeeIssueCount,
    matched,
    unmatched,
    duplicates: contactUnresolved + crmUnresolved,
  };
  const columns = {
    centre: merged.some((row) => row.centre),
    source: merged.some((row) => row.leadSource),
    leadType: merged.some((row) => row.leadType),
    crmStatus: merged.some((row) => row.crmStatus),
  };
  return {
    rows: merged,
    warnings,
    reconciliation,
    columns,
    contactSheet: contact.sheetName,
    crmSheet: crm.sheetName,
    contactRows: contact.rows.length,
    crmRows: crm.rows.length,
  };
}

function unique(rows, field) {
  return [...new Set(rows.map((row) => row[field]).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function namesByNumber(rows) {
  const map = new Map();
  (rows || []).forEach((row) => {
    if (!row || row.kind !== 'crm') return;
    const identity = employeeIdentity(row);
    if (!identity.number || !identity.name) return;
    const key = identity.number.toUpperCase();
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(personName(identity.name));
  });
  return map;
}

function employeeGroupKey(row, known) {
  const identity = employeeIdentity(row);
  const number = identity.number.toUpperCase();
  if (number) {
    const names = known && known.get(number);
    if (!identity.name || (names && names.size === 1)) return `n:${number}`;
    return `n:${number}|${personName(identity.name)}`;
  }
  return `name:${personName(identity.name) || 'unassigned'}`;
}

function selected(rows, query) {
  const contact = String(query.contact || '');
  const q = String(query.q || '').trim().toLowerCase();
  const known = namesByNumber(rows);
  return rows.filter((row) => {
    if (query.employee && employeeGroupKey(row, known) !== query.employee) return false;
    if (query.centre && row.centre !== query.centre) return false;
    if (query.source && row.leadSource !== query.source) return false;
    if (query.leadType && row.leadType !== query.leadType) return false;
    if (query.crm && row.crmStatus !== query.crm) return false;
    if (contact === 'contact_only') {
      if (row.bucket !== 'contact_only') return false;
    } else if (contact === 'matched') {
      if (!(row.kind === 'crm' && row.bucket !== 'unmatched')) return false;
    } else if (contact) {
      if (row.bucket !== contact) return false;
    } else if (row.kind !== 'crm') return false;
    if (q) {
      const hay = `${row.leadNumber} ${row.transactionNo} ${row.prospect} ${row.telephone}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function rate(part, whole) {
  if (!whole) return null;
  return Math.round((part / whole) * 1000) / 10;
}

function tally(rows, field, limit) {
  const map = new Map();
  rows.forEach((row) => {
    const label = text(row[field]);
    if (!label) return;
    map.set(label, (map.get(label) || 0) + 1);
  });
  return [...map.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, limit);
}

function summarize(dataset, query) {
  const rows = selected(dataset.rows, query || {});
  const crmRows = rows.filter((row) => row.kind === 'crm');
  const matchedRows = crmRows.filter((row) => row.bucket !== 'unmatched');
  const count = (bucket) => rows.filter((row) => row.bucket === bucket).length;
  const totalCrm = crmRows.length;
  const matched = matchedRows.length;
  const exportContacted = count('contacted');
  const exportNotContacted = count('not_contacted');
  const inProgress = count('in_progress');
  const distribution = ['contacted', 'not_contacted', 'in_progress', 'unknown', 'unmatched'].map((key) => ({
    key,
    label: BUCKET_LABEL[key],
    count: crmRows.filter((row) => row.bucket === key).length,
  })).filter((item) => item.count || item.key === 'contacted' || item.key === 'not_contacted');
  distribution.forEach((item) => { item.pct = rate(item.count, totalCrm) || 0; });
  const barMap = new Map();
  crmRows.forEach((row) => {
    const label = row.crmStatus || '(blank)';
    barMap.set(label, (barMap.get(label) || 0) + 1);
  });
  const employees = new Map();
  const knownNames = namesByNumber(rows);
  rows.forEach((row) => {
    if (row.kind !== 'crm') return;
    const identity = employeeIdentity(row);
    const groupKey = employeeGroupKey(row, knownNames);
    const current = employees.get(groupKey) || {
      key: groupKey,
      name: identity.name || 'Unassigned',
      number: identity.number || '',
      matched: 0,
      contacted: 0,
      notContacted: 0,
      inProgress: 0,
    };
    if ((!current.name || current.name === 'Unassigned') && identity.name) current.name = identity.name;
    if (!current.number && identity.number) current.number = identity.number;
    if (row.bucket !== 'unmatched') current.matched += 1;
    if (row.bucket === 'contacted') current.contacted += 1;
    if (row.bucket === 'not_contacted') current.notContacted += 1;
    if (row.bucket === 'in_progress') current.inProgress += 1;
    employees.set(groupKey, current);
  });
  const employeeRows = [...employees.values()].map((row) => ({
    ...row,
    contactRate: rate(row.contacted, row.matched),
    achPct: rate(row.contacted, row.contacted + row.notContacted),
  })).sort((a, b) => {
    const score = (item) => (item.achPct == null ? -1 : item.achPct);
    return score(b) - score(a) || b.contacted - a.contacted || b.matched - a.matched || a.name.localeCompare(b.name);
  });
  employeeRows.forEach((row, index) => { row.rank = index + 1; });
  const all = dataset.rows;
  return {
    kpis: {
      totalCrm,
      matched,
      exportContacted,
      contactedOfCrm: rate(exportContacted, totalCrm),
      exportNotContacted,
      notContactedOfCrm: rate(exportNotContacted, totalCrm),
      inProgress,
      contactRate: rate(exportContacted, matched),
      achPct: rate(exportContacted, exportContacted + exportNotContacted),
    },
    contactedSources: tally(matchedRows.filter((row) => row.bucket === 'contacted'), 'leadSource', 8),
    notContactedSources: tally(matchedRows.filter((row) => row.bucket === 'not_contacted'), 'leadSource', 8),
    modelBars: tally(matchedRows, 'model', 8),
    distribution,
    crmBars: [...barMap.entries()].map(([label, itemCount]) => ({ label, count: itemCount })).sort((a, b) => b.count - a.count),
    employees: employeeRows,
    advisorAchievement: advisorAchievement(rows),
    options: {
      employees: [...new Map(all.filter((row) => employeeIdentity(row).name || employeeIdentity(row).number).map((row) => {
        const identity = employeeIdentity(row);
        const key = employeeGroupKey(row, namesByNumber(all));
        return [key, {
          key,
          label: [identity.name, identity.number].filter(Boolean).join(' · ') || 'Unassigned',
        }];
      })).values()].sort((a, b) => a.label.localeCompare(b.label)),
      centres: unique(all, 'centre'),
      sources: unique(all, 'leadSource'),
      leadTypes: unique(all, 'leadType'),
      crmStatuses: unique(all, 'crmStatus'),
    },
    columns: dataset.columns,
    reconciliation: dataset.reconciliation,
  };
}

function queryLeads(rows, query) {
  const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 25));
  const page = Math.max(1, Number(query.page) || 1);
  const list = selected(rows, query).slice();
  const sort = String(query.sort || 'createdSort');
  const dir = query.dir === 'asc' ? 1 : -1;
  list.sort((a, b) => {
    const av = a[sort];
    const bv = b[sort];
    if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
    return String(av || '').localeCompare(String(bv || '')) * dir;
  });
  const start = (page - 1) * pageSize;
  return {
    rows: list.slice(start, start + pageSize).map(publicLead),
    total: list.length,
    page,
    pageSize,
  };
}

function publicLead(row) {
  return {
    id: row.id,
    leadNumber: row.leadNumber,
    transactionNo: row.transactionNo,
    prospect: row.prospect,
    model: row.model,
    employeeName: row.employeeName,
    employeeNumber: row.employeeNumber,
    centre: row.centre,
    leadSource: row.leadSource,
    leadType: row.leadType,
    initialContact: row.initialContact,
    bucket: row.bucket,
    contactStatus: row.contactStatus || BUCKET_LABEL[row.bucket] || '',
    contactStatusRaw: row.contactStatusRaw || '',
    crmStatus: row.crmStatus,
    createdDate: row.createdDate,
    createdSort: row.createdSort,
    telephone: row.telephone,
    fields: row.fields || {},
  };
}

function emptyIndex() {
  return { activeId: '', publications: [], audit: [] };
}

function profileSheet(rows) {
  const start = headerIndex(rows || []);
  const headers = ((rows || [])[start] || []).map(headerText).filter(Boolean);
  let dataRows = 0;
  for (let i = start + 1; i < (rows || []).length; i += 1) {
    if (((rows || [])[i] || []).some((cell) => text(cell))) dataRows += 1;
  }
  return { start, headers, fixed: !!contactFixedLayout(rows || [], start), dataRows };
}

function sheetRole(profile) {
  const blob = (profile.headers || []).join(' | ');
  if (/sales response/.test(blob) && /transaction/.test(blob) && !/contact status|initial contact/.test(blob)) return '';
  const hasId = /lead\s*(no|num|number|id)|transaction/.test(blob);
  const hasContact = /initial contact|contact status|contact result/.test(blob);
  const hasEmployee = /employee|advisor|consultant|owner|salesman|sales advisor/.test(blob);
  if (profile.fixed || (hasId && hasContact && hasEmployee)) return 'contact';
  const hasCrm = /model|crm status|lead status|transaction status/.test(blob);
  if (hasId && hasCrm && !hasContact) return 'crm';
  return '';
}

function selectPushTables(files) {
  const diagnostics = [];
  const contacts = [];
  const crms = [];
  (files || []).forEach((file) => {
    (file.sheets || []).forEach((sheet) => {
      const profile = profileSheet(sheet.rows || []);
      const role = sheetRole(profile);
      const blob = `${file.name || ''} ${sheet.sheetName || ''}`.toLowerCase();
      let score = profile.dataRows;
      if (role === 'contact' && /export|contact|tracking/.test(blob)) score += 100000;
      if (role === 'crm' && /\bcrm\b/.test(blob)) score += 100000;
      diagnostics.push({
        slot: file.id || '',
        fileName: file.name || '',
        sheet: sheet.sheetName || '',
        headers: profile.headers.slice(0, 40),
        dataRows: profile.dataRows,
        fixedLayout: profile.fixed,
        role: role || 'unused',
      });
      if (role === 'contact') contacts.push({ file, sheet, profile, score });
      if (role === 'crm') crms.push({ file, sheet, profile, score });
    });
  });
  contacts.sort((a, b) => b.score - a.score);
  crms.sort((a, b) => b.score - a.score);
  return { contact: contacts[0] || null, crm: crms[0] || null, diagnostics };
}

function sheetsFromBuffer(buffer, xlsx) {
  const book = xlsx.read(buffer, { type: 'buffer', cellDates: true });
  return (book.SheetNames || []).map((sheetName) => {
    const sheet = book.Sheets[sheetName];
    if (!sheet || !sheet['!ref']) return { sheetName, rows: [] };
    return {
      sheetName,
      rows: xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true, blankrows: false }),
    };
  });
}

function buildFromPush(files, xlsx) {
  const parsed = (files || []).map((file) => ({
    id: file.id,
    name: file.name || file.id,
    sheets: file.sheets || (file.buffer && xlsx ? sheetsFromBuffer(file.buffer, xlsx) : []),
  }));
  const selected = selectPushTables(parsed);
  const scan = selected.diagnostics.map((item) => ({
    slot: item.slot,
    file: item.fileName,
    sheet: item.sheet,
    rows: item.dataRows,
    role: item.role,
    headers: item.headers,
  }));
  console.info('[contact-performance] admin push sheets %s', JSON.stringify(scan));
  if (!selected.contact || !selected.crm) {
    return {
      dataset: null,
      source: {
        origin: 'missing',
        message: parsed.length
          ? 'The latest Admin Push does not include both a contact-tracking sheet and a CRM sheet.'
          : 'No Admin Push files are available yet.',
        diagnostics: selected.diagnostics,
        pushFiles: parsed.length,
      },
    };
  }
  const dataset = buildDataset(
    { sheetName: selected.contact.sheet.sheetName, rows: selected.contact.sheet.rows, warning: '' },
    { sheetName: selected.crm.sheet.sheetName, rows: selected.crm.sheet.rows, warning: '' }
  );
  const joined = dataset.rows.filter((row) => row.kind === 'crm').length;
  console.info(
    '[contact-performance] loaded contact %s/%s rows=%s crm %s/%s rows=%s joined=%s',
    selected.contact.file.name,
    selected.contact.sheet.sheetName,
    selected.contact.profile.dataRows,
    selected.crm.file.name,
    selected.crm.sheet.sheetName,
    selected.crm.profile.dataRows,
    joined
  );
  return {
    dataset,
    source: {
      origin: 'admin-push',
      contactSlot: selected.contact.file.id || '',
      contactFile: selected.contact.file.name || '',
      contactSheet: selected.contact.sheet.sheetName || '',
      contactRows: selected.contact.profile.dataRows,
      crmSlot: selected.crm.file.id || '',
      crmFile: selected.crm.file.name || '',
      crmSheet: selected.crm.sheet.sheetName || '',
      crmRows: selected.crm.profile.dataRows,
      joined,
      diagnostics: selected.diagnostics,
    },
  };
}

function achievementBucket(row) {
  if (row.bucket === 'contacted' || row.bucket === 'not_contacted' || row.bucket === 'in_progress') return row.bucket;
  return 'unknown';
}

function advisorAchievement(rows) {
  const leads = [];
  const seen = new Set();
  (rows || []).forEach((row) => {
    if (!row || row.kind !== 'crm' || !row.matchKey || seen.has(row.matchKey)) return;
    seen.add(row.matchKey);
    leads.push(row);
  });
  const known = namesByNumber(leads);
  const groups = new Map();
  const totals = { contacted: 0, notContacted: 0, inProgress: 0, unknown: 0, total: 0 };
  leads.forEach((row) => {
    const bucket = achievementBucket(row);
    const identity = employeeIdentity(row);
    const key = employeeGroupKey(row, known);
    const current = groups.get(key) || {
      key,
      name: identity.name || 'Unassigned',
      number: identity.number || '',
      contacted: 0,
      notContacted: 0,
      inProgress: 0,
      unknown: 0,
      total: 0,
    };
    if ((!current.name || current.name === 'Unassigned') && identity.name) current.name = identity.name;
    if (!current.number && identity.number) current.number = identity.number;
    if (bucket === 'contacted') current.contacted += 1;
    else if (bucket === 'not_contacted') current.notContacted += 1;
    else if (bucket === 'in_progress') current.inProgress += 1;
    else current.unknown += 1;
    current.total += 1;
    if (bucket === 'contacted') totals.contacted += 1;
    else if (bucket === 'not_contacted') totals.notContacted += 1;
    else if (bucket === 'in_progress') totals.inProgress += 1;
    else totals.unknown += 1;
    totals.total += 1;
    groups.set(key, current);
  });
  const advisors = [...groups.values()].map((row) => ({
    ...row,
    achPct: rate(row.contacted, row.total),
    notContactedPct: rate(row.notContacted, row.total),
    inProgressPct: rate(row.inProgress, row.total),
  })).sort((a, b) => (b.achPct || 0) - (a.achPct || 0) || b.total - a.total || a.name.localeCompare(b.name));
  return { advisors, totals: { ...totals, achPct: rate(totals.contacted, totals.total) }, leadCount: leads.length };
}

function attachContactPerformance(app, options) {
  const dir = options.dir;
  const xlsx = options.xlsx;
  const password = String(options.password || '');
  const readPushFiles = options.readPushFiles;
  const indexFile = path.join(dir, 'index.json');
  const drafts = new Map();
  let pushCache = { key: '', dataset: null, source: null };

  function loadAdminPush() {
    if (typeof readPushFiles !== 'function') return null;
    let payload;
    try {
      payload = readPushFiles() || { at: 0, files: [] };
    } catch (err) {
      console.error('[contact-performance] admin push read failed', err && err.message);
      if (pushCache.dataset) {
        return { dataset: pushCache.dataset, source: { ...pushCache.source, warning: 'The latest Admin Push could not be read. Showing the last loaded dataset.' }, stale: true };
      }
      return { dataset: null, source: { origin: 'missing', message: 'The latest Admin Push could not be read.', diagnostics: [] } };
    }
    const files = Array.isArray(payload.files) ? payload.files : [];
    if (!files.length) return null;
    const key = `${Number(payload.at) || 0}:${files.map((file) => `${file.id}:${file.buffer ? file.buffer.length : (file.sheets || []).length}`).join('|')}`;
    if (pushCache.key === key && pushCache.dataset) return { dataset: pushCache.dataset, source: pushCache.source };
    try {
      const built = buildFromPush(files, xlsx);
      if (payload.at) built.source.pushAt = Number(payload.at) || 0;
      if (!built.dataset) return { dataset: null, source: built.source };
      pushCache = { key, dataset: built.dataset, source: built.source };
      return { dataset: built.dataset, source: built.source };
    } catch (err) {
      console.error('[contact-performance] admin push parse failed', err && err.message);
      if (pushCache.dataset) {
        return { dataset: pushCache.dataset, source: { ...pushCache.source, warning: 'The latest Admin Push could not be parsed. Showing the last loaded dataset.' }, stale: true };
      }
      return { dataset: null, source: { origin: 'missing', message: err.message || 'The Admin Push workbooks could not be parsed.', diagnostics: [] } };
    }
  }

  function resolveDataset(requestedId) {
    const index = readIndex();
    const requested = String(requestedId || '');
    if (requested) {
      const item = readPublication(requested);
      if (item) {
        return {
          dataset: item,
          source: { origin: 'publication', contactFile: item.contactFile, crmFile: item.crmFile, pushAt: item.at },
        };
      }
    }
    const pushed = loadAdminPush();
    if (pushed && pushed.dataset) return pushed;
    const active = readPublication(index.activeId);
    if (active) {
      return {
        dataset: active,
        source: { origin: 'publication', contactFile: active.contactFile, crmFile: active.crmFile, pushAt: active.at },
      };
    }
    if (pushed && pushed.source) return { dataset: null, source: pushed.source };
    return {
      dataset: null,
      source: { origin: 'missing', message: 'No contact-tracking workbook and CRM export are in the latest Admin Push.', diagnostics: [] },
    };
  }

  function ensure() {
    fs.mkdirSync(path.join(dir, 'publications'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sources'), { recursive: true });
  }
  function readIndex() {
    ensure();
    try {
      if (!fs.existsSync(indexFile)) return emptyIndex();
      const parsed = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      return { ...emptyIndex(), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    } catch (err) {
      return emptyIndex();
    }
  }
  function writeIndex(index) {
    ensure();
    const tmp = `${indexFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(index, null, 2));
    fs.renameSync(tmp, indexFile);
  }
  function publicationPath(id) {
    if (!/^cp-\d+$/.test(id)) return '';
    return path.join(dir, 'publications', `${id}.json`);
  }
  function readPublication(id) {
    const file = publicationPath(id);
    if (!file || !fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  }
  function authorized(req) {
    return String(req.get('x-admin-password') || '') === password;
  }
  function deny(res) {
    return res.status(403).json({ error: 'Wrong password' });
  }
  function broadcast(detail) {
    if (typeof options.broadcast === 'function') options.broadcast(detail || {});
  }
  function queryFrom(req) {
    return {
      employee: String(req.query.employee || ''),
      centre: String(req.query.centre || ''),
      source: String(req.query.source || ''),
      leadType: String(req.query.leadType || ''),
      contact: String(req.query.contact || ''),
      crm: String(req.query.crm || ''),
      q: String(req.query.q || ''),
      page: req.query.page,
      pageSize: req.query.pageSize,
      sort: req.query.sort,
      dir: req.query.dir,
    };
  }

  app.get('/api/contact-performance/meta', (_req, res) => {
    const index = readIndex();
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      activeId: index.activeId || '',
      periods: (index.publications || []).map((item) => ({ id: item.id, period: item.period, at: item.at, active: item.id === index.activeId })),
    });
  });

  app.get('/api/contact-performance/summary', (req, res) => {
    const index = readIndex();
    const loaded = resolveDataset(req.query.publication);
    if (!loaded.dataset) {
      return res.json({ empty: true, error: loaded.source.message || '', source: loaded.source, periods: index.publications || [] });
    }
    const item = loaded.dataset;
    const summary = summarize(item, queryFrom(req));
    const source = loaded.source || {};
    return res.json({
      empty: false,
      stale: !!loaded.stale,
      publicationId: source.origin === 'publication' ? item.id : '',
      period: item.period || '',
      contactFile: source.contactFile || item.contactFile || '',
      crmFile: source.crmFile || item.crmFile || '',
      publishedAt: source.pushAt || item.at || 0,
      source,
      ...summary,
    });
  });

  app.get('/api/contact-performance/leads/:id', (req, res) => {
    const loaded = resolveDataset(req.query.publication);
    const item = loaded.dataset;
    if (!item) return res.status(404).json({ error: loaded.source.message || 'No published dataset' });
    const row = (item.rows || []).find((entry) => entry.id === req.params.id);
    if (!row) return res.status(404).json({ error: 'Lead not found' });
    return res.json(publicLead(row));
  });

  app.get('/api/contact-performance/leads', (req, res) => {
    const loaded = resolveDataset(req.query.publication);
    if (!loaded.dataset) return res.json({ rows: [], total: 0, page: 1, pageSize: 25, error: loaded.source.message || '' });
    return res.json(queryLeads(loaded.dataset.rows || [], queryFrom(req)));
  });

  app.post('/api/contact-performance/preview', (req, res) => {
    if (!authorized(req)) return deny(res);
    try {
      const body = req.body || {};
      if (!/^\d{4}-\d{2}$/.test(String(body.period || ''))) {
        return res.status(400).json({ error: 'Choose a reporting period.', errors: ['Choose a reporting period.'] });
      }
      const contactFile = body.contactFile || {};
      const crmFile = body.crmFile || {};
      if (!contactFile.base64 || !crmFile.base64) {
        return res.status(400).json({ error: 'Select both files.', errors: ['Select both the contact-tracking file and the CRM export.'] });
      }
      const contactBuffer = Buffer.from(String(contactFile.base64), 'base64');
      const crmBuffer = Buffer.from(String(crmFile.base64), 'base64');
      const contactTable = readWorkbook(contactBuffer, xlsx, (name) => /^export$/i.test(name) || /\bexport\b/i.test(name));
      const crmTable = readWorkbook(crmBuffer, xlsx, (name) => /\bcrm\b/i.test(name));
      const dataset = buildDataset(contactTable, crmTable);
      const draftId = `draft-${Date.now()}`;
      drafts.set(draftId, {
        at: Date.now(),
        period: body.period,
        publishedBy: text(body.publishedBy).slice(0, 80) || 'Administrator',
        contactFile: text(contactFile.name).slice(0, 180) || 'contact.xlsx',
        crmFile: text(crmFile.name).slice(0, 180) || 'crm.xlsx',
        contactBuffer,
        crmBuffer,
        dataset,
      });
      return res.json({
        draftId,
        contactSheet: dataset.contactSheet,
        contactRows: dataset.contactRows,
        crmSheet: dataset.crmSheet,
        crmRows: dataset.crmRows,
        reconciliation: dataset.reconciliation,
        warnings: dataset.warnings,
      });
    } catch (err) {
      const errors = err.errors || [err.message || 'The files could not be read.'];
      return res.status(400).json({ error: errors[0], errors });
    }
  });

  app.post('/api/contact-performance/publish', (req, res) => {
    if (!authorized(req)) return deny(res);
    const draft = drafts.get(String((req.body || {}).draftId || ''));
    if (!draft) return res.status(400).json({ error: 'Validate the files again before publishing.' });
    const id = `cp-${Date.now()}`;
    const record = {
      id,
      period: draft.period,
      contactFile: draft.contactFile,
      crmFile: draft.crmFile,
      contactSheet: draft.dataset.contactSheet,
      crmSheet: draft.dataset.crmSheet,
      at: Date.now(),
      by: draft.publishedBy,
      warnings: draft.dataset.warnings,
      reconciliation: draft.dataset.reconciliation,
      columns: draft.dataset.columns,
      rows: draft.dataset.rows,
    };
    ensure();
    fs.writeFileSync(path.join(dir, 'publications', `${id}.json`), JSON.stringify(record));
    fs.writeFileSync(path.join(dir, 'sources', `${id}-contact`), draft.contactBuffer);
    fs.writeFileSync(path.join(dir, 'sources', `${id}-crm`), draft.crmBuffer);
    const index = readIndex();
    index.publications.unshift({
      id,
      period: record.period,
      contactFile: record.contactFile,
      crmFile: record.crmFile,
      contactSheet: record.contactSheet,
      at: record.at,
      by: record.by,
      counts: {
        matched: record.reconciliation.matched,
        crmOnly: record.reconciliation.unmatched,
        duplicates: record.reconciliation.duplicates,
      },
      status: 'Published',
    });
    index.activeId = id;
    index.audit.unshift({ at: record.at, event: 'Published', message: `${record.period} · ${record.contactFile} + ${record.crmFile}` });
    index.audit = index.audit.slice(0, 200);
    writeIndex(index);
    drafts.delete(String(req.body.draftId));
    broadcast({ publicationId: id, at: record.at });
    return res.json({ ok: true, id, period: record.period, at: record.at });
  });

  app.post('/api/contact-performance/cancel', (req, res) => {
    if (!authorized(req)) return deny(res);
    drafts.delete(String((req.body || {}).draftId || ''));
    return res.json({ ok: true });
  });

  app.get('/api/contact-performance/history', (req, res) => {
    if (!authorized(req)) return deny(res);
    const index = readIndex();
    return res.json({
      publications: (index.publications || []).map((item) => ({ ...item, active: item.id === index.activeId })),
      audit: index.audit || [],
    });
  });

  app.get('/api/contact-performance/publication/:id', (req, res) => {
    if (!authorized(req)) return deny(res);
    const item = readPublication(req.params.id);
    if (!item) return res.status(404).json({ error: 'Publication not found' });
    return res.json({
      id: item.id,
      period: item.period,
      contactFile: item.contactFile,
      crmFile: item.crmFile,
      contactSheet: item.contactSheet,
      at: item.at,
      by: item.by,
      reconciliation: item.reconciliation,
      warnings: item.warnings || [],
    });
  });

  app.post('/api/contact-performance/rollback', (req, res) => {
    if (!authorized(req)) return deny(res);
    const id = String((req.body || {}).publicationId || '');
    const item = readPublication(id);
    if (!item) return res.status(404).json({ error: 'Publication not found' });
    const index = readIndex();
    index.activeId = id;
    index.audit.unshift({ at: Date.now(), event: 'Rollback', message: `${item.period} is active` });
    writeIndex(index);
    broadcast({ publicationId: id, at: Date.now() });
    return res.json({ ok: true, publicationId: id });
  });

  app.get('/api/contact-performance/source/:id/:which', (req, res) => {
    if (!authorized(req)) return deny(res);
    if (!/^cp-\d+$/.test(req.params.id) || !['contact', 'crm'].includes(req.params.which)) {
      return res.status(404).json({ error: 'File not found' });
    }
    const file = path.join(dir, 'sources', `${req.params.id}-${req.params.which}`);
    if (!fs.existsSync(file)) return res.status(404).json({ error: 'File not found' });
    const item = readPublication(req.params.id);
    const name = item ? (req.params.which === 'crm' ? item.crmFile : item.contactFile) : `${req.params.which}.xlsx`;
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(name)}"`);
    return res.sendFile(file);
  });
}

module.exports = {
  attachContactPerformance,
  readWorkbook,
  buildDataset,
  summarize,
  queryLeads,
  selectPushTables,
  buildFromPush,
  advisorAchievement,
};
