'use strict';
/**
 * Delivery dashboard of the Sales Report (Jeddah).
 *   GET /api/report-delivery/board?month=YYYY-MM[&rev=…]
 * Reads the live copy of the Delivery data collector (delivery-transformation/lib/routes.js, "live mirror")
 * and sends only what the dashboard draws. Customer names and phone numbers are never sent.
 */
const express = require('express');

const text = (v) => String(v == null ? '' : v).trim();
const day = (v) => { const m = text(v).match(/^\d{4}-\d{2}-\d{2}/); return m ? m[0] : ''; };
/** Print times are UTC, the sheet works in Riyadh time. */
const riyadhDay = (v) => {
  const s = text(v);
  const t = /T/.test(s) ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? day(s) : new Date(t + 3 * 3600e3).toISOString().slice(0, 10);
};
const lead = (v) => { const m = text(v).replace(',', '.').match(/^\d+(\.\d+)?/); const n = m ? Number(m[0]) : NaN; return n >= 0 && n <= 400 ? n : null; };

/** Same rule as isClosedDelivery in delivery-transformation/lib/schedule.js (not exported there). */
const isClosedDelivery = (status, invoiceDate) => !!invoiceDate || status === 'Claimed' || status === 'تم التسليم';

function boardRow(v) {
  const raw = v.raw || {};
  const ops = v.ops || {};
  const status = text(ops.opsStatus);
  const cancelled = status === 'الغاء';
  return {
    vin: v.vin,
    order: text(raw.salesOrder),
    product: text(raw.product),
    type: text(raw.salesType),
    status,
    employee: text(ops.assignedEmployeeName),
    employeeId: text(ops.assignedEmployeeId),
    carrier: text(ops.coordinatorPrintCompany || ops.carrier),
    city: text(ops.coordinatorPrintCity || ops.transferCity),
    proforma: day(raw.proformaDate || raw.date),
    guest: day(ops.guestSentDate),
    signed: day(ops.signatureReceivedDate),
    accounts: day(ops.accountsSentDate),
    approved: day(ops.accountsApprovalDate),
    card: day(ops.registrationIssueDate),
    note: riyadhDay(ops.coordinatorPrintedAt),
    invoice: day(raw.invoiceDate),
    lead: lead(raw.leadTime),
    state: cancelled ? 'cancelled' : isClosedDelivery(status, raw.invoiceDate) ? 'delivered' : 'open',
  };
}

function createDeliveryBoard(delivery) {
  const router = express.Router();
  const { store, live, rules } = delivery;
  const targets = new Map();   // month -> { at, byId }

  async function targetsFor(month) {
    const kept = targets.get(month);
    if (kept && Date.now() - kept.at < 5 * 60e3) return kept.byId;
    let byId = kept ? kept.byId : null;
    if (live.state.enabled && live.state.okAt) {
      try {
        const answer = await live.get(`/team-performance?month=${month}`);
        if (answer.status < 300 && answer.json && Array.isArray(answer.json.rows)) {
          byId = {};
          answer.json.rows.forEach((r) => { byId[r.id] = { name: r.name, target: Number(r.target) || 0 }; });
        }
      } catch { /* the board still works without targets */ }
      targets.set(month, { at: Date.now(), byId });
    }
    return byId;
  }

  router.get('/board', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const current = rules.currentMonthKey();
      const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(text(req.query.month)) ? text(req.query.month) : current;
      const all = store.allVehicles();
      const byId = await targetsFor(month);
      const meta = store.data.meta || {};
      const rev = [month, rules.todayKey(), (meta.liveMirror && meta.liveMirror.rev) || meta.updatedAt || '', all.length, JSON.stringify(byId || '').length].join('|');
      const connection = {
        enabled: !!live.state.enabled,
        page: `${live.state.origin}/delivery-transformation/admin.html`,
        checkedAt: live.state.okAt,
        changedAt: (meta.liveMirror && meta.liveMirror.at) || '',
        error: live.state.error,
      };
      if (text(req.query.rev) === rev) return res.json({ rev, unchanged: true, connection });
      const months = new Set([current]);
      all.forEach((v) => { const m = day((v.raw || {}).proformaDate || (v.raw || {}).date).slice(0, 7); if (m) months.add(m); });
      return res.json({
        rev, month, current, today: rules.todayKey(), connection,
        months: [...months].sort(),
        targets: byId,
        rows: all.filter((v) => rules.inMonth(v, month)).map(boardRow),
      });
    } catch (err) {
      console.error('[delivery-board]', err);
      return res.status(500).json({ error: 'The Delivery data could not be read.' });
    }
  });
  return router;
}

module.exports = { createDeliveryBoard, boardRow };
