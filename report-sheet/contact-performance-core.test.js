'use strict';

const assert = require('assert');
const core = require('./contact-performance-core');

function table(sheetName, rows) {
  return { sheetName, rows, warning: '' };
}

const contact = table('Export', [
    ['Seq', 'Employee name', 'Transaction No', 'Contact status', 'Employee number', 'Initial contact'],
    ['1', 'Sara Ali', '1001', 'Contacted', 'E1', '01 Oct 2026'],
    ['2', 'Omar Nasser', '1002', 'Not Contacted', 'E2', ''],
    ['3', 'Sara Ali', '1003', 'In Progress', 'E1', ''],
    ['4', 'Sara Ali', '1004', 'Call back later', 'E1', ''],
    ['5', 'Hana', '1005', 'Contacted', 'E3', ''],
    ['6', 'Hana', '1005', 'Contacted', 'E3', ''],
    ['7', 'Nora', '', 'Contacted', 'E4', ''],
    ['8', 'Lina', '2001', 'Contacted', 'E5', ''],
  ]);
const crm = table('CRM', [
    ['Lead Number', 'Prospect', 'Transaction No', 'Model', 'Employee name', 'Employee number', 'Centre', 'Lead source', 'Lead type', 'Status', 'Created date', 'Telephone'],
    ['L-1', 'Ahmad', '1001', 'Camry', 'Sara Ali', 'E1', 'Jeddah', 'Web', 'New', 'Open', '2026-10-01', '0500000001'],
    ['L-2', 'Maha', '1002', 'Yaris', 'Omar Nasser', 'E2', 'Riyadh', 'Showroom', 'Used', 'Open', '2026-10-02', '0500000002'],
    ['L-3', 'Faisal', '1003', 'Hilux', 'Wrong Name', 'E1', 'Jeddah', 'Web', 'New', 'Won', '2026-10-03', '0500000003'],
    ['L-4', 'Nada', '1004', 'Corolla', 'Sara Ali', 'E1', 'Jeddah', 'Web', 'New', 'Open', '2026-10-04', '0500000004'],
    ['L-9', 'No contact', '3001', 'Raize', 'Sara Ali', 'E1', 'Jeddah', 'Web', 'New', 'Lost', '2026-10-05', '0500000009'],
  ]);

const dataset = core.buildDataset(contact, crm);
const byKey = new Map(dataset.rows.filter((row) => row.kind === 'crm').map((row) => [row.transactionNo, row]));

assert.strictEqual(byKey.get('1001').bucket, 'contacted');
assert.strictEqual(byKey.get('1002').bucket, 'not_contacted');
assert.strictEqual(byKey.get('1003').bucket, 'in_progress');
assert.strictEqual(byKey.get('1004').bucket, 'unknown', 'unrecognized status stays unknown');
assert.strictEqual(byKey.get('3001').bucket, 'unmatched');
assert.strictEqual(dataset.reconciliation.contactUnresolved, 2);
assert.strictEqual(dataset.reconciliation.contactMissingId, 1);
assert.strictEqual(dataset.reconciliation.employeeIssueCount, 1);
assert.strictEqual(dataset.reconciliation.unknownStatus, 1);
assert.ok(dataset.rows.some((row) => row.transactionNo === '2001' && row.bucket === 'contact_only'));
assert.ok(!dataset.rows.some((row) => row.kind === 'crm' && row.transactionNo === '1005'));

const summary = core.summarize(dataset, {});
assert.strictEqual(summary.kpis.totalCrm, 5);
assert.strictEqual(summary.kpis.matched, 4);
assert.strictEqual(summary.kpis.exportContacted, 1);
assert.strictEqual(summary.kpis.exportNotContacted, 1);
assert.strictEqual(summary.kpis.inProgress, 1);
assert.ok(summary.kpis.contactRate > 0);
assert.ok(summary.employees.some((row) => row.name === 'Sara Ali' && row.contacted === 1));

const onlySara = core.summarize(dataset, { employee: 'n:E1' });
assert.strictEqual(onlySara.kpis.totalCrm, 4);
assert.strictEqual(byKey.get('1003').employeeName, 'Sara Ali');
const leads = core.queryLeads(dataset.rows, { contact: 'contacted', page: 1, pageSize: 25 });
assert.strictEqual(leads.total, 1);
assert.strictEqual(leads.rows[0].prospect, 'Ahmad');

const shifted = table('Export', [
  ['Transaction No', 'Contact status', '', 'Employee name'],
  ['1001', 'Contacted', '', 'Sara Ali'],
]);
const shiftedCrm = table('Leads', [
  ['Lead Number', 'Prospect', 'Transaction No', 'Status'],
  ['L-1', 'Ahmad', '1001', 'Open'],
]);
const shiftedData = core.buildDataset(shifted, shiftedCrm);
assert.strictEqual(shiftedData.rows.find((row) => row.kind === 'crm').bucket, 'contacted');
assert.ok(shiftedData.warnings.some((line) => /column A/i.test(line)));

const ownerCrm = table('CRM', [
  ['Lead Number', 'Prospect', 'Transaction No', 'Owner', 'Status'],
  ['L-1', 'Ahmad', '1001', 'Sara Ali', 'Open'],
  ['L-2', 'Maha', '1002', '50651', 'Open'],
]);
const ownerContact = table('Export', [
  ['Transaction No', 'Contact status'],
  ['1001', 'Contacted'],
  ['1002', 'In Progress'],
]);
const ownerData = core.buildDataset(ownerContact, ownerCrm);
assert.strictEqual(ownerData.rows.find((row) => row.transactionNo === '1001').employeeName, 'Sara Ali');
const ownerSummary = core.summarize(ownerData, {});
assert.ok(ownerSummary.employees.some((row) => row.name === 'Sara Ali' && row.number === ''));
assert.ok(ownerSummary.employees.some((row) => row.number === '50651' && row.name === 'Unassigned'));
assert.strictEqual(ownerSummary.employees[0].contactRate, 100);
assert.ok(ownerSummary.employees[0].rank < ownerSummary.employees.find((row) => row.contactRate === 0).rank);

const stored = {
  rows: [
    { kind: 'crm', bucket: 'contacted', employeeName: '', employeeNumber: '', employeeKey: '|', fields: { Owner: 'Nora Saleh' } },
    { kind: 'crm', bucket: 'in_progress', employeeName: '', employeeNumber: '50648', employeeKey: '50648|', fields: {} },
    { kind: 'crm', bucket: 'unmatched', employeeName: '', employeeNumber: '', employeeKey: '|', fields: {} },
  ],
};
const recovered = core.summarize(stored, {});
assert.ok(recovered.employees.some((row) => row.name === 'Nora Saleh' && row.contacted === 1));
assert.ok(recovered.employees.some((row) => row.number === '50648' && row.matched === 1 && row.inProgress === 1));
assert.ok(recovered.employees.some((row) => row.name === 'Unassigned' && row.matched === 0));
const zero = { contactRate: 0, contacted: 0, matched: 10, name: 'Zero' };
const missing = { contactRate: null, contacted: 0, matched: 0, name: 'Missing' };
assert.ok((zero.contactRate == null ? -1 : zero.contactRate) > (missing.contactRate == null ? -1 : missing.contactRate));

const dataSheet = table('Data', [
  ['A', 'B', 'Lead number', 'Status', 'Employee name', 'F', 'Contact result'],
  ['', '', '5001', 'Open', 'Haifa Alhasani', '', 'Contacted'],
  ['', '', '5002', 'Open', 'Haifa Alhasani', '', 'Not Contacted'],
  ['', '', '5003', 'Won', 'Omar Mahlawi', '', 'Yes'],
  ['', '', '5004', 'Lost', 'Omar Mahlawi', '', 'No'],
  ['', '', '5005', 'Open', 'Haifa Alhasani', '', 'Contacted'],
]);
const crmSheet = table('CRM', [
  ['Lead Number', 'Prospect', 'Txn', 'Note', 'Owner', 'Code', 'Centre', 'Model', 'Lead source'],
  ['5001', 'A', '', '', 'Other', '', 'Jeddah', 'Camry', 'Web'],
  ['5002', 'B', '', '', 'Other', '', 'Jeddah', 'Yaris', 'Showroom'],
  ['5003', 'C', '', '', 'Other', '', 'Riyadh', 'Camry', 'Web'],
  ['5004', 'D', '', '', 'Other', '', 'Riyadh', 'Hilux', 'Web'],
  ['5005', 'E', '', '', 'Other', '', 'Jeddah', 'Camry', 'Campaign'],
]);
const fixed = core.buildDataset(dataSheet, crmSheet);
const fixedSummary = core.summarize(fixed, {});
assert.strictEqual(fixedSummary.kpis.exportContacted, 3);
assert.strictEqual(fixedSummary.kpis.exportNotContacted, 2);
assert.strictEqual(fixedSummary.kpis.achPct, 60);
const haifa = fixedSummary.employees.find((row) => row.name === 'Haifa Alhasani');
const omar = fixedSummary.employees.find((row) => row.name === 'Omar Mahlawi');
assert.ok(haifa && haifa.contacted === 2 && haifa.notContacted === 1 && haifa.achPct === 66.7);
assert.ok(omar && omar.contacted === 1 && omar.notContacted === 1 && omar.achPct === 50);
assert.deepStrictEqual(fixedSummary.contactedSources.map((item) => item.label), ['Web', 'Campaign']);
assert.deepStrictEqual(fixedSummary.notContactedSources.map((item) => item.label), ['Showroom', 'Web']);
assert.strictEqual(fixedSummary.modelBars[0].label, 'Camry');
assert.strictEqual(fixedSummary.modelBars[0].count, 3);
assert.strictEqual(fixed.rows.find((row) => row.transactionNo === '5001').model, 'Camry');
assert.strictEqual(fixed.rows.find((row) => row.transactionNo === '5001').employeeName, 'Haifa Alhasani');

const achievement = require('./contact-achievement');
const leadSheet = [
  ['Lead Number', 'Employee name', 'Initial Contact', 'Lead source', 'Centre'],
  ['1001', 'Sara Ali', 'Contacted', 'Web', 'Jeddah'],
  ['1001', 'Sara Ali', 'Contacted', 'Web', 'Jeddah'],
  ['1002', 'Sara  Ali', 'Not Contacted', 'Showroom', 'Jeddah'],
  ['1003', 'Omar Mahlawi', 'In Progress', 'Web', 'Riyadh'],
  ['1004', 'Omar Mahlawi', '', 'Web', 'Riyadh'],
  ['', 'Sara Ali', 'Contacted', 'Web', 'Jeddah'],
  ['N/A', 'Sara Ali', 'Contacted', 'Web', 'Jeddah'],
  ['ABC', 'Sara Ali', 'Contacted', 'Web', 'Jeddah'],
];
const extracted = achievement.extractLeadRows(leadSheet);
assert.strictEqual(extracted.rows.length, 5);
const summaryAch = achievement.summarizeAdvisorAchievement(extracted.rows);
assert.strictEqual(summaryAch.leadCount, 4);
const sara = summaryAch.advisors.find((row) => row.name === 'Sara Ali');
const omarAch = summaryAch.advisors.find((row) => row.name === 'Omar Mahlawi');
assert.ok(sara && sara.contacted === 1 && sara.notContacted === 1 && sara.inProgress === 0 && sara.unknown === 0 && sara.total === 2 && sara.achPct === 50);
assert.ok(omarAch && omarAch.contacted === 0 && omarAch.inProgress === 1 && omarAch.unknown === 1 && omarAch.total === 2 && omarAch.achPct === 0);
assert.strictEqual(summaryAch.totals.contacted, 1);
assert.strictEqual(summaryAch.totals.notContacted, 1);
assert.strictEqual(summaryAch.totals.inProgress, 1);
assert.strictEqual(summaryAch.totals.unknown, 1);
assert.strictEqual(summaryAch.totals.total, 4);
assert.strictEqual(summaryAch.totals.achPct, 25);
assert.strictEqual(summaryAch.totals.notContactedPct, 25);
assert.strictEqual(summaryAch.totals.inProgressPct, 25);
const webOnly = achievement.summarizeAdvisorAchievement(achievement.filterLeadRows(extracted.rows, { source: 'Web' }, extracted.fields));
assert.strictEqual(webOnly.leadCount, 3);
assert.strictEqual(achievement.extractLeadRows([['Name', 'Status'], ['A', 'Open']]), null);

const gecSheet = {
  id: 'gec',
  name: 'GEC File.xlsx',
  sheets: [{
    sheetName: 'Lead Data',
    rows: [
      ['Transaction No', 'Created Date', 'Employee Number', 'Sales Response', 'Status', 'Model', 'Consultant'],
      ['9001', '2026-10-01', '50648', '2026-10-01 10:00', 'Open', 'Camry', 'Omar'],
      ['9002', '2026-10-02', '50651', '2026-10-02 11:00', 'Won', 'Yaris', 'Haifa'],
    ],
  }],
};
const pushed = core.buildFromPush([
  gecSheet,
  { id: 'sales', name: 'contact-tracking.xlsx', sheets: [{ sheetName: 'Export', rows: contact.rows }] },
  { id: 'central', name: 'crm-export.xlsx', sheets: [{ sheetName: 'CRM', rows: crm.rows }] },
], null);
assert.strictEqual(pushed.source.origin, 'admin-push');
assert.strictEqual(pushed.source.contactSheet, 'Export');
assert.strictEqual(pushed.source.crmSheet, 'CRM');
assert.strictEqual(pushed.source.contactRows, 8);
assert.strictEqual(pushed.source.crmRows, 5);
assert.strictEqual(pushed.source.joined, 5);
assert.ok(pushed.source.diagnostics.some((item) => item.slot === 'gec' && item.role === 'unused'));
const pushedSummary = core.summarize(pushed.dataset, {});
assert.strictEqual(pushedSummary.kpis.totalCrm, 5);
const ach = pushedSummary.advisorAchievement;
assert.strictEqual(ach.leadCount, 5);
assert.strictEqual(ach.totals.contacted, 1);
assert.strictEqual(ach.totals.notContacted, 1);
assert.strictEqual(ach.totals.inProgress, 1);
assert.strictEqual(ach.totals.unknown, 2);
assert.strictEqual(ach.totals.total, 5);
assert.strictEqual(ach.totals.achPct, 20);
const saraAch = ach.advisors.find((row) => row.name === 'Sara Ali');
assert.ok(saraAch && saraAch.contacted === 1 && saraAch.inProgress === 1 && saraAch.unknown === 2 && saraAch.total === 4 && saraAch.achPct === 25);
const filteredAch = core.summarize(pushed.dataset, { employee: 'n:E1' }).advisorAchievement;
assert.strictEqual(filteredAch.leadCount, 4);
assert.strictEqual(filteredAch.totals.contacted + filteredAch.totals.notContacted + filteredAch.totals.inProgress + filteredAch.totals.unknown, 4);

console.log('contact-performance-core tests passed');
