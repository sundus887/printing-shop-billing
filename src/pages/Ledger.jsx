import React, { useEffect, useMemo, useState } from 'react';

const money = value => Number(value || 0).toLocaleString('en-PK', {
  minimumFractionDigits: 2, maximumFractionDigits: 2
});
const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[ch]));
const balanceLabel = value => Math.round(Number(value) * 100) < 0 ? 'Advance / Credit' : 'Balance Due';

// Use the existing ledger transaction order and saved invoice totals.
// Item area is length x width (per piece); line_total stays authoritative.
const ledgerQty = value => {
  if (value == null || value === '') return '—';
  const n = Number(value);
  return Number.isFinite(n)
    ? n.toLocaleString('en-PK', { maximumFractionDigits: 4, useGrouping: false })
    : String(value);
};
const ledgerAmount = value => value == null || value === '' ? '—' : money(value);

// Display dates as DD-MM-YYYY without changing stored dates or chronological sorting.
function formatLedgerDate(value) {
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return '—';
    return [String(value.getDate()).padStart(2, '0'), String(value.getMonth() + 1).padStart(2, '0'), String(value.getFullYear()).padStart(4, '0')].join('-');
  }
  const raw = String(value ?? '').trim();
  if (!raw) return '—';
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  if (iso) return iso[3] + '-' + iso[2] + '-' + iso[1];
  const dmy = raw.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (dmy) return dmy[1].padStart(2, '0') + '-' + dmy[2].padStart(2, '0') + '-' + dmy[3];
  return raw;
}

async function loadLedgerInvoiceDetails(api, statement, customerId, onProgress, isClosed) {
  const invoiceRows = statement.rows.filter(row => row.type === 'invoice');
  const details = new Map();
  // Fetch only when the report is opened, not for every customer summary.
  // Batches keep long histories from starting hundreds of IPC calls at once.
  const batchSize = 12;
  for (let offset = 0; offset < invoiceRows.length; offset += batchSize) {
    if (isClosed()) return null;
    const batch = invoiceRows.slice(offset, offset + batchSize);
    const records = await Promise.all(batch.map(async row => {
      const id = Number(row.id);
      if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error('Invoice ' + (row.ref || '') + ' is missing a valid record ID.');
      }
      const result = await api.getInvoice(id);
      if (!result?.invoice || !Array.isArray(result.items)) {
        throw new Error('Could not load the full details of invoice ' + (row.ref || id) + '.');
      }
      const invoice = result.invoice;
      const correctCustomer = customerId === 'walkin'
        ? invoice.customer_id == null
        : invoice.customer_id != null && String(invoice.customer_id) === String(customerId);
      if (!correctCustomer || Number(invoice.id) !== id ||
          Math.abs(Number(invoice.total || 0) - Number(row.debit || 0)) > 0.005 ||
          String(invoice.date || '').slice(0, 10) !== String(row.date || '').slice(0, 10)) {
        throw new Error('Invoice ' + (row.ref || id) + ' changed while the ledger was loading. Please reopen the report.');
      }
      return [String(id), result];
    }));
    for (const [id, result] of records) details.set(id, result);
    onProgress(Math.min(offset + batchSize, invoiceRows.length), invoiceRows.length);
  }
  return details;
}

// Preserve the actual recorded dates. On a shared date, place a payment
// linked to a saved invoice immediately after that invoice. Other payments
// keep their recorded ledger order and belong to the current account period.
function makeContinuousLedgerGroups(statement) {
  const initialBalance = Number(statement.opening_balance ?? statement.previous_balance ?? 0);
  const byDate = new Map();
  for (const row of statement.rows) {
    const day = String(row.date || '').slice(0, 10);
    if (!byDate.has(day)) byDate.set(day, []);
    byDate.get(day).push(row);
  }
  const ordered = [];
  for (const day of [...byDate.keys()].sort((a,b) => a.localeCompare(b))) {
    const rows = byDate.get(day);
    const invoices = rows.filter(r => r.type === 'invoice').sort((a,b) => Number(a.id) - Number(b.id));
    const payments = rows.filter(r => r.type === 'payment');
    const used = new Set();
    for (const invoice of invoices) {
      ordered.push(invoice);
      for (const p of payments) {
        if (!used.has(p) && p.invoice_id != null && String(p.invoice_id) === String(invoice.id)) {
          ordered.push(p); used.add(p);
        }
      }
    }
    for (const p of payments) if (!used.has(p)) ordered.push(p);
    if (rows.some(r => r.type !== 'invoice' && r.type !== 'payment')) {
      throw new Error('Unknown ledger transaction type.');
    }
  }
  let balance = initialBalance;
  const groups = [];
  let current = null;
  for (const row of ordered) {
    if (row.type === 'invoice') {
      const previous = balance;
      const bill = Number(row.debit || 0);
      balance += bill;
      current = { type: 'invoice', invoiceRow: row, previous, billed: bill, received: 0, payments: [], pending: balance };
      groups.push(current);
    } else {
      if (!current) {
        current = { type: 'payments', previous: balance, billed: 0, received: 0, payments: [], pending: balance };
        groups.push(current);
      }
      const received = Number(row.credit || 0);
      current.received += received;
      balance -= received;
      current.pending = balance;
      current.payments.push({ ...row, computedBalance: balance });
    }
  }
  const expected = Number(statement.closing_balance ?? (initialBalance + Number(statement.total_billed || 0) - Number(statement.total_paid || 0)));
  if (Math.abs(balance - expected) > 0.01) throw new Error('Ledger balance did not reconcile; reopen the report.');
  return { groups, initialBalance, pending: balance };
}

function buildItemizedLedgerHTML(statement, details, customer, period, generatedAt = new Date()) {
  const e = escapeHTML;
  const { groups, initialBalance, pending: closing } = makeContinuousLedgerGroups(statement);
  const billed = Number(statement.total_billed || 0);
  const received = Number(statement.total_paid || 0);
  const name = customer.name || 'Customer';
  const phone = customer.phone || '';
  const range = period.from || period.to
    ? (period.from ? formatLedgerDate(period.from) : 'Start') + ' to ' + (period.to ? formatLedgerDate(period.to) : 'End')
    : 'Full history';
  const invoiceCount = statement.rows.filter(r => r.type === 'invoice').length;
  const paymentCount = statement.rows.filter(r => r.type === 'payment').length;
  const signedBalance = value => money(value);
  const paymentDetails = payments => payments.length ? `
    <div class="payment-list">
      <div class="payment-label">Payments received</div>
      <table class="payment-table">
        <colgroup><col style="width:17%"><col style="width:17%"><col style="width:49%"><col style="width:17%"></colgroup>
        <thead><tr><th>Date</th><th>Method</th><th>Reference / Notes</th><th class="right">Received (PKR)</th></tr></thead>
        <tbody>${payments.map(p => `<tr>
          <td>${e(formatLedgerDate(p.date))}</td><td>${e(p.method || '—')}</td>
          <td>${e(p.ref || '—')}${p.invoice_ref ? ' · ' + e(p.invoice_ref) : ''}${p.notes ? '<div class="item-note">' + e(p.notes) + '</div>' : ''}</td>
          <td class="right credit">${money(p.credit)}</td>
        </tr>`).join('')}</tbody>
      </table>
    </div>` : '';
  const invoiceSummary = group => `<table class="amounts">
    <tr><td><strong>Total Bill</strong></td><td><strong>Rs. ${money(group.billed)}</strong></td></tr>
    <tr><td>Previous Balance</td><td>Rs. ${signedBalance(group.previous)}</td></tr>
    <tr><td>Total Received</td><td class="credit">Rs. ${money(group.received)}</td></tr>
    <tr class="balance-row"><td>Pending Amount</td><td>Rs. ${signedBalance(group.pending)}</td></tr>
  </table>`;
  const sections = groups.map(group => {
    // Account payments made before the first shown invoice still affect the
    // balance and appear once, on their recorded dates.
    if (group.type === 'payments') {
      return `<section class="payment-block"><div class="payment-heading"><strong>Account payments before first invoice</strong></div>
        ${paymentDetails(group.payments)}
        <div class="invoice-foot"><div></div>${invoiceSummary(group)}</div>
      </section>`;
    }
    const row = group.invoiceRow;
    if (row.type !== 'invoice') throw new Error('Unknown ledger transaction type.');
    const record = details.get(String(row.id));
    if (!record) throw new Error('Missing details for invoice ' + (row.ref || row.id));
    const inv = record.invoice;
    const items = record.items;
    const normalizeParticular = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
    const itemRows = items.map((item, index) => {
      const length = Number(item.length);
      const width = Number(item.width);
      const validSize = item.length != null && item.width != null &&
        Number.isFinite(length) && length > 0 && Number.isFinite(width) && width > 0;
      const size = validSize ? ledgerQty(length) + ' ft × ' + ledgerQty(width) + ' ft' : '—';
      const area = validSize ? money(length * width) : '—';
      const itemName = String(item.name ?? '').trim();
      const itemNote = String(item.note ?? '').trim();
      const particular = itemName || itemNote || 'Item';
      // Show a name only once, but retain genuinely different saved notes.
      const distinctNote = itemName && itemNote && normalizeParticular(itemName) !== normalizeParticular(itemNote) ? itemNote : '';
      return `<tr>
        <td class="center">${index + 1}</td>
        <td><strong>${e(particular)}</strong>${distinctNote ? '<span class="particular-note"> — ' + e(distinctNote) + '</span>' : ''}</td>
        <td class="center">${e(size)}</td>
        <td class="center">${e(ledgerQty(item.qty))}</td>
        <td class="right">${e(area)}</td>
        <td class="right">${e(ledgerAmount(item.unit_rate))}</td>
        <td class="right">${e(ledgerAmount(item.line_total))}</td>
      </tr>`;
    }).join('');
    const total = group.billed;
    const tax = Number(inv.tax || 0);
    const discount = Number(inv.discount || 0);
    const hasAdjustments = tax !== 0 || discount !== 0 ||
      (inv.subtotal != null && Math.abs(Number(inv.subtotal) - total) > 0.005);
    const adjustments = hasAdjustments ? `<div class="adjustments">
      ${inv.subtotal != null ? 'Subtotal: Rs. ' + money(inv.subtotal) : ''}
      ${discount !== 0 ? '<span>Discount: Rs. ' + money(discount) + '</span>' : ''}
      ${tax !== 0 ? '<span>Tax: Rs. ' + money(tax) + '</span>' : ''}
    </div>` : '';
    return `<section class="invoice-block">
      <table class="items">
        <colgroup><col style="width:6%"><col style="width:30%"><col style="width:16%"><col style="width:8%"><col style="width:11%"><col style="width:12%"><col style="width:17%"></colgroup>
        <thead>
          <tr class="invoice-title"><th colspan="7">
            <div class="invoice-heading"><div>Invoice # <strong class="invoice-ref">${e(row.ref || inv.invoice_no || ('INV-' + row.id))}</strong></div><div>Date <strong>${e(formatLedgerDate(row.date || inv.date))}</strong></div></div>
          </th></tr>
          <tr class="column-head"><th>S.No.</th><th>Particulars</th><th>Size</th><th>Qty</th><th class="right">SqFt</th><th class="right">Rate</th><th class="right">Amount</th></tr>
        </thead>
        <tbody>${itemRows || '<tr><td colspan="7" class="empty">No item rows are saved for this invoice.</td></tr>'}</tbody>
      </table>
      <div class="invoice-note"><strong>Total items: ${items.length}</strong>${inv.notes ? '<div class="notes"><strong>Notes:</strong> ' + e(inv.notes) + '</div>' : ''}</div>
      ${adjustments}
      ${paymentDetails(group.payments)}
      <div class="invoice-foot"><div></div>${invoiceSummary(group)}</div>
    </section>`;
  }).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Complete Ledger - ${e(name)}</title>
<style>
  :root{--navy:#1f3a8a;--light:#e5f0fa;--ink:#17223a;--line:#cbd5e1;--green:#2e7d32}
  *{box-sizing:border-box}
  body{margin:0;background:#fff;color:var(--ink);font:13px/1.30 Arial,sans-serif}
  .paper{max-width:210mm;margin:12px auto;background:#fff;padding:9mm 10mm}
  .report-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:1px solid var(--line);padding-bottom:8px;margin-bottom:9px}
  h1{font-size:24px;line-height:1.14;letter-spacing:.2px;color:var(--navy);margin:0 0 8px}
  .client-name{font-size:16px;font-weight:700;margin-bottom:3px;overflow-wrap:anywhere}
  .meta{font-size:12px;color:#475569}
  .right{text-align:right}.center{text-align:center}
  .invoice-block{margin:0 0 11px;padding:0 0 9px;border-bottom:1px solid #dbe5f2}
  table{width:100%;border-collapse:collapse}
  table.items{table-layout:fixed}
  .items th,.items td{padding:4px 5px;border:1px solid var(--line);vertical-align:middle;overflow-wrap:anywhere}
  .items th{font-size:11px;color:var(--navy);background:var(--light);font-weight:700;text-align:center}
  .items th:nth-child(2){text-align:left}
  .items th.right{text-align:right}
  .items td{font-size:12px}
  .items td.right,.items th.right{white-space:nowrap}
  .items tr.invoice-title th{padding:5px 0;background:#fff;border:0;font-size:13px;color:#1f2937}
  .invoice-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left}
  .invoice-ref{display:inline-block;color:var(--navy);background:#e5f0fa;border:1px solid #b7cbe4;padding:2px 5px;border-radius:4px}
  .invoice-foot{display:flex;justify-content:space-between;gap:12px;margin-top:5px;align-items:flex-start}
  .invoice-note{font-size:12px;overflow-wrap:anywhere;margin-top:4px}
  .particular-note{font-size:inherit;color:#526179;white-space:normal;overflow-wrap:anywhere}
  .item-note,.notes{font-size:11px;color:#526179;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:3px}
  .amounts{width:49%;font-size:12px}
  .amounts td{border:1px solid var(--line);padding:4px 6px}
  .amounts td:last-child{text-align:right;white-space:nowrap}
  .balance-row{background:#e8effa;font-weight:700;color:var(--navy)}
  .payment-block{margin:0 0 18px;border:1px solid #b6d4ba;border-left:4px solid var(--green);border-radius:4px;padding:10px 12px;background:#f5faf5}
  .payment-heading{display:flex;justify-content:space-between;gap:8px;color:#21672a;margin-bottom:7px}
  .payment-list{margin-top:5px}
  .payment-label{font-size:12px;font-weight:700;color:var(--green);margin:0 0 4px;break-after:avoid}
  .payment-table{table-layout:fixed;font-size:11px}
  .payment-table th,.payment-table td{padding:3px 5px;border:1px solid #cbdccc;text-align:left;overflow-wrap:anywhere;vertical-align:top}
  .payment-table th{background:#edf6ee;color:#28682d;white-space:normal}
  .payment-table td.right,.payment-table th.right{text-align:right;white-space:nowrap}
  .adjustments{color:#526179;font-size:11px;margin-top:5px;display:flex;gap:12px;flex-wrap:wrap}
  .credit{color:var(--green)}
  .sep{margin:0 6px;color:#74869e}
  .empty{padding:12px;text-align:center;color:#526179}
  .final-summary{border:1px solid var(--line);border-radius:4px;padding:9px;margin-top:11px}
  .final-summary h2{font-size:16px;margin:0 0 9px;color:var(--navy)}
  .final-summary td{padding:6px 8px;border-bottom:1px solid var(--line);font-size:13px}
  .final-summary td:last-child{text-align:right;white-space:nowrap}
  .final-summary tr:last-child td{background:#e8effa;border:0;font-weight:700;color:var(--navy)}
  .footer{font-size:10px;color:#526179;margin-top:12px;text-align:center}
  .toolbar{position:sticky;top:0;display:flex;gap:8px;justify-content:center;align-items:center;z-index:1;background:#eef2f8;padding:10px;border-bottom:1px solid #d1dae8}
  button{font:inherit;padding:9px 16px;color:var(--navy);background:white;border:1px solid #c3cee2;border-radius:6px;font-weight:600;cursor:pointer}
  button.primary{color:#fff;background:var(--navy);border-color:var(--navy)}
  button:disabled{opacity:.55;cursor:wait}
  @page{size:A4;margin:8mm;background:#fff}
  @media print{
    html,body{width:auto;height:auto;background:#fff!important}
    body{font-size:11px;line-height:1.25;print-color-adjust:exact;-webkit-print-color-adjust:exact}
    .paper{max-width:none;width:auto;box-shadow:none;border:0;margin:0;padding:0}
    .toolbar{display:none!important}
    .report-header,.invoice-foot,.final-summary,.footer{break-inside:avoid;page-break-inside:avoid}
    .items thead,.payment-table thead{display:table-header-group}
    .items tr,.payment-table tr{break-inside:avoid;page-break-inside:avoid}
    .items tr.invoice-title{break-after:avoid}
    .invoice-block{break-inside:auto;page-break-inside:auto}
    .items th,.items td{padding:2.5px 4px}
    .items td{font-size:10.5px}
    .items th{font-size:10px}
    .items tr.invoice-title th{font-size:12px;padding:4px 0}
    .amounts,.invoice-note,.payment-table{font-size:11px}
    .amounts td{padding:3px 5px}
    .invoice-block{margin-bottom:8px;padding-bottom:6px}
    .payment-block{margin-bottom:8px;padding:7px 9px}
    .payment-table th,.payment-table td{padding:2.5px 4px}
    .item-note,.notes{margin-top:2px}
    .final-summary td{padding:4px 6px}
  }
  @media screen and (max-width:700px){
    .paper{margin:0;padding:10px}
    .items td,.items th{padding:3px 3px;font-size:10px}
    .items td.right{white-space:normal}
    .amounts{width:55%}
  }
</style></head><body>
<div class="toolbar"><button class="primary" id="downloadBtn">Download PDF</button><button id="printBtn">Print</button><button id="closeBtn">Close</button></div>
<main class="paper">
  <header class="report-header">
    <div><h1>CLIENT LEDGER</h1><div class="client-name">${e(name)}</div>${phone ? '<div>Mobile: ' + e(phone) + '</div>' : ''}</div>
    <div class="right meta"><strong>Period: ${e(range)}</strong><div>Generated: ${e(formatLedgerDate(generatedAt))}</div><div>${invoiceCount} invoices · ${paymentCount} payments</div><div>Currency: PKR</div></div>
  </header>
  ${sections || '<div class="empty">No transactions recorded for this period.</div>'}
  <section class="final-summary"><h2>Complete Ledger Summary</h2>
    <table>
      <tr><td>Previous Balance</td><td>Rs. ${signedBalance(initialBalance)}</td></tr>
      <tr><td>Total Bill</td><td>Rs. ${money(billed)}</td></tr>
      <tr><td>Total Received</td><td class="credit">Rs. ${money(received)}</td></tr>
      <tr><td>Total Pending Amount</td><td>Rs. ${signedBalance(closing)}</td></tr>
    </table>
  </section>
  <footer class="footer">Computer-generated account statement. Payments are listed on their recorded dates.</footer>
</main></body></html>`;
}

export default function Ledger(){
  const [customers, setCustomers] = useState([]);
  const [customerCategory, setCustomerCategory] = useState(''); // Walk-in | Individual | Business
  const [selectedCustomer, setSelectedCustomer] = useState('');
  const [period, setPeriod] = useState({ from: '', to: '' });
  const [ledgerResult, setLedgerResult] = useState({ key: '', data: null, error: '' });

  // Payment modal state
  const [payModal, setPayModal] = useState({ open: false, customer: null });
  const [payForm, setPayForm] = useState({ amount: '', date: new Date().toISOString().slice(0,10), method: 'Cash', notes: '' });
  const [paySaving, setPaySaving] = useState(false);

  useEffect(()=>{ window.api.getCustomers().then(setCustomers); }, []);

  const filteredCustomers = useMemo(()=>{
    if (!customerCategory || customerCategory==='Walk-in') return [];
    return customers.filter(c=> (c.category||'').toLowerCase() === customerCategory.toLowerCase());
  }, [customers, customerCategory]);

  // Load all customer summaries (and allow reload)
  const [summaries, setSummaries] = useState([]);
  const [summariesVersion, setSummariesVersion] = useState(0);
  const [summariesLoadedVersion, setSummariesLoadedVersion] = useState(-1);
  const [summaryError, setSummaryError] = useState('');
  const summariesRefreshing = summariesLoadedVersion !== summariesVersion;
  const reloadSummaries = () => setSummariesVersion(v => v + 1);

  const activeId = selectedCustomer ? Number(selectedCustomer) : customerCategory === 'Walk-in' ? 'walkin' : null;
  const hasSelection = activeId !== null;
  const activeCustomer = selectedCustomer ? customers.find(c => String(c.id) === String(selectedCustomer)) : null;
  const activeName = activeId === 'walkin' ? 'Walk-in' : (activeCustomer?.name || 'Customer');
  const rangeInvalid = Boolean(period.from && period.to && period.from > period.to);
  const ledgerKey = JSON.stringify([activeId, period.from, period.to, summariesVersion]);
  const ledger = hasSelection && !rangeInvalid && ledgerResult.key === ledgerKey ? ledgerResult.data : null;
  const ledgerError = ledgerResult.key === ledgerKey ? ledgerResult.error : '';

  useEffect(() => {
    let cancelled = false;
    if (!hasSelection || rangeInvalid) return;
    setLedgerResult({ key: ledgerKey, data: null, error: '' });
    window.api.getLedger(activeId, period.from || null, period.to || null)
      .then(result => {
        if (!cancelled) {
          if (!result || !Array.isArray(result.rows)) throw new Error('Invalid ledger response');
          setLedgerResult({ key: ledgerKey, data: result, error: '' });
        }
      })
      .catch(err => {
        if (!cancelled) setLedgerResult({ key: ledgerKey, data: null, error: err.message || 'Could not load ledger' });
      });
    return () => { cancelled = true; };
  }, [activeId, hasSelection, rangeInvalid, ledgerKey, period.from, period.to]);

  useEffect(()=>{
    let cancelled = false;
    (async () => {
      const arr = [];
      for (const c of customers) {
        const l = await window.api.getLedger(c.id, null, null);
        const prevBalance = Number(c.previous_balance) || 0;
        const billed = l.total_billed || 0;
        const paid = l.total_paid || 0;
        const due = l.closing_balance ?? (prevBalance + billed - paid);
        arr.push({
          id: c.id,
          name: c.name,
          category: c.category || '',
          billed: billed,
          paid: paid,
          due: due,
          previousBalance: prevBalance,
          transactions: (l.rows||[]).length,
        });
      }
      // Sort by due descending so customers with outstanding balances appear first
      arr.sort((a,b) => b.due - a.due);
      if (!cancelled) {
        setSummaries(arr);
        setSummariesLoadedVersion(summariesVersion);
        setSummaryError('');
      }
    })().catch(err => {
      if (!cancelled) {
        console.error('Unable to load customer summaries', err);
        setSummaryError(err.message || 'Could not load customer summaries');
      }
    });
    return () => { cancelled = true; };
  }, [customers, summariesVersion]);

  // Open payment modal for a customer
  const openPayModal = (customer) => {
    setPayModal({ open: true, customer });
    setPayForm({ amount: '', date: new Date().toISOString().slice(0,10), method: 'Cash', notes: '' });
  };
  const closePayModal = () => setPayModal({ open: false, customer: null });

  // Save payment
  const handleSavePayment = async () => {
    const amt = parseFloat(payForm.amount);
    if (!Number.isFinite(amt) || amt <= 0) {
      alert('Please enter a valid amount');
      return;
    }
    setPaySaving(true);
    try {
      await window.api.addPayment({
        customer_id: payModal.customer.id,
        invoice_id: null,
        amount: amt,
        date: payForm.date,
        method: payForm.method,
        notes: payForm.notes || '',
      });
      // Reload everything so due/paid updates everywhere
      reloadSummaries();
      closePayModal();
    } catch (err) {
      alert('Failed to save payment: ' + (err.message || err));
    } finally {
      setPaySaving(false);
    }
  };

  // Open one continuous report with the full original item rows for every invoice.
  // A new window is opened immediately from the user's click to avoid popup blockers.
  const openCompleteLedger = async (customerId, customer, selectedPeriod = { from: '', to: '' }) => {
    const reportWindow = window.open('', '_blank');
    if (!reportWindow) { alert('Could not open the ledger preview. Please allow pop-ups.'); return; }
    const showStatus = (heading, message) => {
      if (reportWindow.closed) return;
      reportWindow.document.open();
      reportWindow.document.write(`<!doctype html><html><head><meta charset="utf-8"><title>${escapeHTML(heading)}</title></head><body style="font-family:Arial,sans-serif;padding:32px;color:#1f3a8a"><h2>${escapeHTML(heading)}</h2><p id="reportStatus">${escapeHTML(message)}</p></body></html>`);
      reportWindow.document.close();
    };
    try {
      showStatus('Loading complete ledger', 'Fetching the customer’s transaction history…');
      const report = await window.api.getLedger(customerId, selectedPeriod.from || null, selectedPeriod.to || null);
      if (reportWindow.closed) return;
      if (!report || !Array.isArray(report.rows)) throw new Error('Could not load the ledger.');
      const details = await loadLedgerInvoiceDetails(window.api, report, customerId, (done, count) => {
        if (reportWindow.closed) return;
        const status = reportWindow.document.getElementById('reportStatus');
        if (status) status.textContent = 'Loading invoice details: ' + done + ' of ' + count;
      }, () => reportWindow.closed);
      if (!details || reportWindow.closed) return;
      const html = buildItemizedLedgerHTML(report, details, customer, selectedPeriod);
      reportWindow.document.open();
      reportWindow.document.write(html);
      reportWindow.document.close();

      const dlBtn = reportWindow.document.getElementById('downloadBtn');
      const printBtn = reportWindow.document.getElementById('printBtn');
      const closeBtn = reportWindow.document.getElementById('closeBtn');
      if (printBtn) printBtn.addEventListener('click', () => reportWindow.print());
      if (closeBtn) closeBtn.addEventListener('click', () => reportWindow.close());
      if (dlBtn) dlBtn.addEventListener('click', async () => {
        dlBtn.disabled = true;
        dlBtn.textContent = 'Generating PDF…';
        try {
          const safeName = String(customer.name || 'customer').replace(/[^a-z0-9_-]+/gi, '_') || 'customer';
          const result = await window.api.savePDF(html, 'complete_ledger_' + safeName + '.pdf');
          if (result?.error) throw new Error(result.error);
          // Cancellation is normal and does not change any customer data.
        } catch (err) {
          if (!reportWindow.closed) reportWindow.alert('Could not save PDF: ' + (err.message || err));
        } finally {
          if (!reportWindow.closed) {
            dlBtn.disabled = false;
            dlBtn.textContent = 'Download PDF';
          }
        }
      });
      reportWindow.focus();
    } catch (err) {
      if (!reportWindow.closed) {
        showStatus('Unable to open complete ledger', (err.message || String(err)) + ' Close this window and reopen the ledger to retry.');
      }
    }
  };

  // Clicking a customer card or View Complete Ledger opens its full-history document.
  const handleSummaryClick = (s) => {
    const cust = customers.find(c => String(c.id) === String(s.id));
    if (!cust) return;
    setCustomerCategory(cust.category || 'Individual');
    setSelectedCustomer(String(s.id));
    setPeriod({ from: '', to: '' });
    openCompleteLedger(Number(s.id), { name: cust.name || s.name || 'Customer', phone: cust.phone || '' });
  };

  // The manual customer/date filters remain available for a filtered itemized report.
  const exportPDF = () => {
    if (!hasSelection || rangeInvalid) { alert('Please select a customer and a valid date range.'); return; }
    openCompleteLedger(activeId, { name: activeName, phone: activeCustomer?.phone || '' }, { ...period });
  };

  const kpis = useMemo(() => {
    if (!ledger) return { revenue: 0, paid: 0, pending: 0, opening: 0 };
    const revenue = Number(ledger.total_billed || 0);
    const paid = Number(ledger.total_paid || 0);
    const opening = Number(ledger.opening_balance ?? ledger.previous_balance ?? 0);
    return { revenue, paid, opening, pending: ledger.closing_balance ?? (opening + revenue - paid) };
  }, [ledger]);

  const exportCSV = () => {
    if (!hasSelection || !ledger) { alert('Please select a customer and wait for the ledger to load.'); return; }
    const headers = ['Date','Type','Reference','Method','Notes','Debit (PKR)','Credit (PKR)','Balance (PKR)'];
    const lines = [headers, ['', 'Opening Balance', '', '', '', '', '', kpis.opening],
      ...ledger.rows.map(r => [r.date || '', r.type || '', r.ref || '', r.method || '', r.notes || '', r.debit ?? 0, r.credit ?? 0, r.balance ?? 0]),
      ['', 'Totals / Closing Balance', '', '', '', kpis.revenue, kpis.paid, kpis.pending]];
    const esc = value => {
      const raw = String(value ?? '');
      const safe = typeof value === 'number' ? raw : (/^[\s]*[=+@-]/.test(raw) ? "'" + raw : raw);
      return '"' + safe.replace(/"/g, '""') + '"';
    };
    const csv = '\uFEFF' + lines.map(row => row.map(esc).join(',')).join('\r\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeName.replace(/[^a-z0-9_-]+/gi, '_')}_ledger.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Generate customer summary receipt PDF
  const generateReceipt = (s) => {
    const cust = customers.find(c => c.id === s.id);
    const custName = s.name || 'Customer';
    const custPhone = cust?.phone || '';
    const custCategory = s.category || '';
    const today = new Date().toLocaleDateString('en-PK', { year: 'numeric', month: 'long', day: 'numeric' });
    const receiptNo = `RCP-${Date.now().toString(36).toUpperCase()}`;

    const html = `<!doctype html>
    <html><head><meta charset="utf-8"/>
    <title>Receipt - ${escapeHTML(custName)}</title>
    <style>
      :root{ --accent:#1f3a8a; --light:#f0f4ff; --text:#0f172a; }
      body{ font-family: Arial, sans-serif; color:var(--text); background:#fff; padding:24px; }
      .paper{ width:210mm; min-height:297mm; margin:0 auto; background:#fff; padding:14mm 16mm; }
      .header{ border-bottom:3px solid var(--accent); padding-bottom:8mm; margin-bottom:8mm; }
      .title-receipt{ font-size:22pt; font-weight:800; color:var(--accent); letter-spacing:.5px; }
      .subtitle{ font-size:10pt; color:#666; margin-top:2px; }
      .info-grid{ display:flex; justify-content:space-between; margin-bottom:8mm; gap:10mm; }
      .info-grid .left > div, .info-grid .right > div{ margin:2mm 0; font-size:12px; }
      .panel{ border:1px solid #e5e7eb; border-radius:8px; padding:8mm; margin:8mm 0; }
      .panel-title{ font-size:14pt; font-weight:700; color:var(--accent); margin-bottom:6mm; padding-bottom:3mm; border-bottom:2px solid rgba(31,58,138,0.15); }
      .summary-grid{ display:grid; grid-template-columns:1fr 1fr; gap:6mm; }
      .summary-item{ border:1px solid #ddd; border-radius:8px; padding:12px 14px; background:#fafbfc; }
      .summary-item .label{ font-size:10px; color:#666; text-transform:uppercase; letter-spacing:.5px; margin-bottom:2px; }
      .summary-item .value{ font-size:16px; font-weight:700; }
      .total-row{ grid-column:1/-1; background:var(--light); border:2px solid var(--accent); border-radius:8px; padding:14px; }
      .total-row .label{ font-size:12px; color:#666; text-transform:uppercase; letter-spacing:.5px; }
      .total-row .value{ font-size:22px; font-weight:800; }
      .red{ color:#d32f2f; }
      .green{ color:#2e7d32; }
      .blue{ color:var(--accent); }
      .alert-box{ border-radius:8px; padding:12px 16px; margin-top:6mm; font-size:13px; }
      .alert-pending{ background:rgba(211,47,47,0.08); border:1px solid rgba(211,47,47,0.25); }
      .alert-clear{ background:rgba(46,125,50,0.08); border:1px solid rgba(46,125,50,0.25); }
      .footer{ margin-top:12mm; padding-top:6mm; border-top:1px solid #e5e7eb; display:flex; justify-content:space-between; font-size:10px; color:#888; }
      .stamp{ text-align:right; margin-top:16mm; }
      .stamp-line{ border-top:1px solid #333; width:140px; display:inline-block; padding-top:4px; font-size:11px; color:#555; }
      .no-print{ }
      @page { size: A4; margin: 0; }
      @media print{
        body{ margin:0; padding:0; background:#fff; }
        html, body { width:210mm; height:297mm; }
        .paper{ width:210mm; height:297mm; margin:0 !important; padding:14mm !important; }
        .no-print{ display:none !important; }
      }
    </style>
    </head><body>
      <div class="paper">
        <div class="header">
          <div class="title-receipt">CUSTOMER RECEIPT</div>
          <div class="subtitle">Account Summary Statement</div>
        </div>

        <div class="info-grid">
          <div class="left">
            <div><strong>Customer:</strong> ${escapeHTML(custName)}</div>
            ${custPhone ? `<div><strong>Phone:</strong> ${escapeHTML(custPhone)}</div>` : ''}
            <div><strong>Category:</strong> ${escapeHTML(custCategory)}</div>
          </div>
          <div class="right">
            <div><strong>Receipt #:</strong> ${receiptNo}</div>
            <div><strong>Date:</strong> ${today}</div>
            <div><strong>Transactions:</strong> ${s.transactions}</div>
          </div>
        </div>

        <div class="panel">
          <div class="panel-title">Account Summary</div>
          <div class="summary-grid">
            <div class="summary-item">
              <div class="label">Total Billed</div>
              <div class="value blue">PKR ${s.billed.toLocaleString()}</div>
            </div>
            <div class="summary-item">
              <div class="label">Total Received</div>
              <div class="value green">PKR ${s.paid.toLocaleString()}</div>
            </div>
            ${s.previousBalance > 0 ? `
            <div class="summary-item">
              <div class="label">Previous Balance</div>
              <div class="value red">PKR ${s.previousBalance.toLocaleString()}</div>
            </div>` : ''}
            <div class="summary-item total-row">
              <div class="label">${balanceLabel(s.due)}</div>
              <div class="value ${s.due > 0 ? 'red' : 'green'}">PKR ${money(Math.abs(s.due))}</div>
            </div>
          </div>
        </div>

        ${s.due > 0 ? `
        <div class="alert-box alert-pending">
          <strong style="color:#d32f2f;">⚠️ Payment Reminder:</strong>
          <span> An amount of <strong>PKR ${s.due.toLocaleString()}</strong> is still pending against this account.</span>
        </div>` : `
        <div class="alert-box alert-clear">
          <strong style="color:#2e7d32;">✅ Account Clear:</strong>
          <span>${s.due < 0 ? " Advance / credit balance: PKR " + money(Math.abs(s.due)) + "." : " All dues have been settled. Thank you!"}</span>
        </div>`}

        <div class="stamp">
          <div class="stamp-line">Authorized Signature</div>
        </div>

        <div class="footer">
          <div>This is a computer-generated receipt. For any queries, please contact the shop admin.</div>
          <div>Generated on ${today}</div>
        </div>

        <div class="no-print" style="text-align:center; margin-top:10mm; display:flex; gap:10px; justify-content:center;">
          <button id="downloadBtn" type="button" style="padding:10px 24px; font-size:14px; border-radius:8px; border:1px solid rgba(31,58,138,0.25); background:#1f3a8a; color:#fff; cursor:pointer;">📥 Download PDF</button>
          <button id="printBtn" type="button" style="padding:10px 24px; font-size:14px; border-radius:8px; border:1px solid rgba(31,58,138,0.25); background:#fff; color:#1f3a8a; cursor:pointer;">🖨️ Print</button>
        </div>
      </div>
    </body></html>`;

    const win = window.open('', '_blank');
    if (!win) { alert('Pop-up blocked. Please allow pop-ups to generate receipt.'); return; }
    win.document.open();
    win.document.write(html);
    win.document.close();
    setTimeout(()=>{
      try {
        win.focus();
        const dlBtn = win.document.getElementById('downloadBtn');
        if (dlBtn) dlBtn.addEventListener('click', async (e) => {
          e.preventDefault();
          try {
            const res = await window.api.savePDF(html, `receipt_${custName.replace(/[^a-z0-9_-]+/gi,'_')}_${receiptNo}.pdf`);
            if (res?.error) alert('Failed to save PDF: ' + res.error);
          } catch (err) { alert('Failed to save PDF'); }
        });
        const prBtn = win.document.getElementById('printBtn');
        if (prBtn) prBtn.addEventListener('click', (e) => {
          e.preventDefault();
          win.print();
        });
      } catch {}
    }, 400);
  };

  return (
    <div className="p-5 space-y-5">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <div className="text-2xl font-semibold section-accent">Client Ledger</div>
          <div className="opacity-70 text-sm">Customer transaction history</div>
        </div>
      </div>

      {/* KPI Row */}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="card neon-red">
          <div className="text-xs opacity-70">Total Revenue</div>
          <div className="text-2xl font-semibold">PKR {money(kpis.revenue)}</div>
          <div className="text-[11px] opacity-70">All transactions</div>
        </div>
        <div className="card neon-red">
          <div className="text-xs opacity-70">Paid Amount</div>
          <div className="text-2xl font-semibold">PKR {money(kpis.paid)}</div>
          <div className="text-[11px] opacity-70">Collected revenue</div>
        </div>
        <div className="card neon-red">
          <div className="text-xs opacity-70">Pending Amount</div>
          <div className="text-2xl font-semibold">PKR {money(kpis.pending)}</div>
          <div className="text-[11px] opacity-70">Closing account balance</div>
        </div>
        <div className="card neon-red">
          <div className="text-xs opacity-70">Previous Balance</div>
          <div className="text-2xl font-semibold">PKR {money(kpis.opening)}</div>
          <div className="text-[11px] opacity-70">Balance before selected period</div>
        </div>
      </div>

      {/* Filters */}
      <div className="card">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-3 items-end">
          <div className="md:col-span-2">
            <label className="text-sm opacity-80 mb-1 block">Select Customer</label>
            <div className="flex flex-wrap items-end gap-2">
              <div className="flex gap-2">
                {['Walk-in','Individual','Business'].map(cat=> (
                  <button key={cat} className={`chip ${customerCategory===cat? 'tab-active':''}`} onClick={()=>{ setCustomerCategory(cat); setSelectedCustomer(''); }}>
                    {cat}
                  </button>
                ))}
              </div>
              {customerCategory==='Walk-in' ? (
                <div className="chip self-end">{selectedCustomer ? activeName : "Walk-in"}</div>
              ) : (
                <select className="input flex-1 min-w-[240px] self-end" value={selectedCustomer} onChange={e=>setSelectedCustomer(e.target.value)} disabled={!customerCategory}>
                  {(!selectedCustomer) ? <option value="" disabled hidden>Choose a customer…</option> : null}
                  {filteredCustomers.map(c=> <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </div>
            {!customerCategory && (
              <div className="text-xs opacity-70 mt-1">Please select a category first.</div>
            )}
          </div>
          <div>
            <label className="text-sm opacity-80">From</label>
            <input type="date" className="input" value={period.from} onChange={e=>setPeriod(p=>({...p,from:e.target.value}))} />
          </div>
          <div>
            <label className="text-sm opacity-80">To</label>
            <input type="date" className="input" value={period.to} onChange={e=>setPeriod(p=>({...p,to:e.target.value}))} />
          </div>
        </div>
      </div>

      {summaryError && <div className="card text-sm text-red-700">Unable to refresh customer summaries: {summaryError} <button className="btn ml-2" onClick={reloadSummaries}>Retry</button></div>}
      {/* Customer Summary grid */}
      {summaries.length > 0 && (
        <div className="card">
          <div className="flex items-center justify-between mb-3">
            <div className="title">Customer Summary</div>
            <span className="chip">{summariesRefreshing ? "Refreshing…" : summaries.length + " Customers"}</span>
          </div>
          {summaries.length === 0 ? (
            <div className="text-sm opacity-70">No customers yet. Add customers to see their balances here.</div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {summaries.map(s => (
                <div key={s.id} className="list-item cursor-pointer hover:shadow-md transition" onClick={() => handleSummaryClick(s)}>
                  <div className="flex items-start justify-between">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="badge badge-blue">{(s.name||'?').toUpperCase().slice(0,1)}</span>
                        <span className="font-medium">{s.name}</span>
                      </div>
                      <div className="text-xs opacity-70 mt-1">Transactions: {s.transactions}</div>
                    </div>
                    <div className="text-right text-xs space-y-0.5">
                      <div>
                        <span className="opacity-70">Total Bill:</span>
                        <span className="font-semibold ml-1">PKR {s.billed.toLocaleString()}</span>
                      </div>
                      {s.previousBalance > 0 && (
                        <div>
                          <span className="opacity-70">Previous Balance:</span>
                          <span className="font-semibold ml-1 text-[#d32f2f]">PKR {s.previousBalance.toLocaleString()}</span>
                        </div>
                      )}
                      <div>
                        <span className="opacity-70">Total Received:</span>
                        <span className="font-semibold ml-1" style={{color: '#2e7d32'}}>PKR {s.paid.toLocaleString()}</span>
                      </div>
                      <div className="pt-1 border-t border-[rgba(31,58,138,0.10)]">
                        <span className="opacity-70">Pending Amount:</span>
                        <span className="font-bold ml-1" style={{color: s.due > 0 ? '#d32f2f' : '#2e7d32'}}>
                          PKR {money(s.due)}
                        </span>
                      </div>
                    </div>
                  </div>
                  {/* Record Payment button */}
                  {s.due > 0 && (
                    <button
                      className="btn btn-green w-full mt-3 text-xs py-1"
                      disabled={summariesRefreshing}
                      onClick={(e) => { e.stopPropagation(); openPayModal({ id: s.id, name: s.name, due: s.due }); }}
                    >
                      💰 Record Payment
                    </button>
                  )}

                  <button
                    className="btn w-full mt-2 text-xs py-1"
                    style={{
                      background: '#1f3a8a',
                      border: '1px solid #1f3a8a',
                      color: '#ffffff'
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSummaryClick(s);
                    }}
                  >
                    📖 View Complete Ledger
                  </button>

                  {/* Generate Receipt button */}
                  <button
                    className="btn w-full mt-2 text-xs py-1"
                    style={{ background: 'rgba(31,58,138,0.08)', border: '1px solid rgba(31,58,138,0.25)', color: '#1f3a8a' }}
                    disabled={summariesRefreshing}
                    onClick={(e) => { e.stopPropagation(); generateReceipt(s); }}
                  >
                    🧾 Generate Receipt
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* Complete customer transaction history */}
      <div className="card scroll-mt-3" id="complete-ledger">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <div className="title">{hasSelection ? activeName + ' — Complete Ledger' : 'Transaction History'}</div>
            <div className="text-xs opacity-70">
              {hasSelection ? (period.from || period.to ? (period.from ? formatLedgerDate(period.from) : 'Start') + ' to ' + (period.to ? formatLedgerDate(period.to) : 'End') : 'All time · Full history') : 'Select a customer or click View Complete Ledger.'}
              {ledger ? ' · ' + ledger.rows.length + ' transactions' : ''}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button className="btn" disabled={!ledger} onClick={exportCSV}>Export CSV</button>
            <button className="btn" disabled={!ledger} onClick={exportPDF}>Open Itemized Ledger / PDF</button>
          </div>
        </div>

        {hasSelection && (
          <div className="flex flex-wrap items-end gap-3 mb-4">
            <div><label className="text-xs opacity-70 block mb-1">From</label>
              <input type="date" className="input" value={period.from} onChange={e=>setPeriod(p=>({...p,from:e.target.value}))} />
            </div>
            <div><label className="text-xs opacity-70 block mb-1">To</label>
              <input type="date" className="input" value={period.to} onChange={e=>setPeriod(p=>({...p,to:e.target.value}))} />
            </div>
            <button className="btn" onClick={()=>setPeriod({ from: '', to: '' })}>All Time</button>
          </div>
        )}
        {!hasSelection ? (
          <div className="text-sm opacity-70">No customer selected.</div>
        ) : rangeInvalid ? (
          <div className="text-sm text-red-700">From date must be on or before To date.</div>
        ) : ledgerError ? (
          <div className="text-sm text-red-700">Could not load ledger: {ledgerError} <button className="btn ml-2" onClick={reloadSummaries}>Retry</button></div>
        ) : !ledger ? (
          <div className="text-sm opacity-70">Loading transaction history…</div>
        ) : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4">
              {[
                ['Previous Balance', kpis.opening],
                ['Total Billed', kpis.revenue],
                ['Total Received', kpis.paid],
                ['Pending Amount', kpis.pending]
              ].map(([label, amount]) => (
                <div key={label} className="list-item">
                  <div className="text-xs opacity-70">{label}</div>
                  <div className="font-semibold">PKR {money(amount)}</div>
                </div>
              ))}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-[#1f3a8a] text-white">
                  <tr>
                    {['Date','Type','Reference','Method','Notes','Debit (PKR)','Credit (PKR)','Balance (PKR)'].map((label,index)=>(
                      <th key={label} className={'py-3 px-3 whitespace-nowrap ' + (index>=5?'text-right':'text-left')}>{label}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-b bg-slate-50">
                    <td colSpan={7} className="px-3 py-3 font-semibold">Previous Balance</td>
                    <td className="px-3 py-3 text-right font-semibold">{money(kpis.opening)}</td>
                  </tr>
                  {ledger.rows.map((r, idx) => (
                    <tr key={r.type + '-' + (r.id ?? idx)} className="border-b border-[rgba(31,58,138,0.10)] hover:bg-slate-50">
                      <td className="px-3 py-3 whitespace-nowrap">{formatLedgerDate(r.date)}</td>
                      <td className="px-3 py-3"><span className={`badge ${r.type === 'invoice' ? 'badge-red' : 'badge-green'}`}>{r.type.toUpperCase()}</span></td>
                      <td className="px-3 py-3 whitespace-nowrap">{r.ref || '—'}</td>
                      <td className="px-3 py-3">{r.method || '—'}</td>
                      <td className="px-3 py-3 whitespace-pre-wrap break-words min-w-[120px] max-w-[270px]">{r.notes || '—'}</td>
                      <td className="px-3 py-3 text-right text-[#b91c1c] whitespace-nowrap">{r.type === 'invoice' ? money(r.debit) : '—'}</td>
                      <td className="px-3 py-3 text-right text-[#2e7d32] whitespace-nowrap">{r.type === 'payment' ? money(r.credit) : '—'}</td>
                      <td className="px-3 py-3 text-right font-semibold whitespace-nowrap">{money(r.balance)}</td>
                    </tr>
                  ))}
                  {ledger.rows.length === 0 && <tr><td colSpan={8} className="px-3 py-6 text-center opacity-70">No transactions found for this period.</td></tr>}
                </tbody>
                <tfoot>
                  <tr className="bg-slate-100 font-semibold">
                    <td colSpan={5} className="py-3 px-3">Total Pending Amount</td>
                    <td className="py-3 px-3 text-right">{money(kpis.revenue)}</td>
                    <td className="py-3 px-3 text-right">{money(kpis.paid)}</td>
                    <td className="py-3 px-3 text-right">{money(kpis.pending)}</td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </>
        )}
      </div>

      {/* Record Payment Modal */}
      {payModal.open && (
        <div className="fixed inset-0 bg-black/40 grid place-items-center z-50">
          <div className="bg-white rounded-xl shadow-xl p-6 w-full max-w-md text-[#1f3a8a] border border-[rgba(31,58,138,0.15)]">
            <div className="text-lg font-semibold mb-1">💰 Record Payment</div>
            <div className="text-sm opacity-70 mb-4">
              Customer: <strong>{payModal.customer?.name}</strong>
              {payModal.customer?.due > 0 && (
                <span className="ml-2 text-[#d32f2f] font-semibold">
                  (Due: PKR {Number(payModal.customer.due).toLocaleString()})
                </span>
              )}
            </div>

            <div className="space-y-3">
              <div>
                <label className="text-sm opacity-80 block mb-1">Amount (PKR) *</label>
                <input
                  type="number"
                  min="0"
                  step="any"
                  className="input w-full"
                  value={payForm.amount}
                  onChange={e => setPayForm(f => ({ ...f, amount: e.target.value }))}
                  placeholder="Enter amount paid"
                  autoFocus
                />
              </div>
              <div>
                <label className="text-sm opacity-80 block mb-1">Date</label>
                <input
                  type="date"
                  className="input w-full"
                  value={payForm.date}
                  onChange={e => setPayForm(f => ({ ...f, date: e.target.value }))}
                />
              </div>
              <div>
                <label className="text-sm opacity-80 block mb-1">Payment Method</label>
                <select
                  className="input w-full"
                  value={payForm.method}
                  onChange={e => setPayForm(f => ({ ...f, method: e.target.value }))}
                >
                  <option value="Cash">Cash</option>
                  <option value="Bank Transfer">Bank Transfer</option>
                  <option value="JazzCash">JazzCash</option>
                  <option value="EasyPaisa">EasyPaisa</option>
                  <option value="Cheque">Cheque</option>
                  <option value="Other">Other</option>
                </select>
              </div>
              <div>
                <label className="text-sm opacity-80 block mb-1">Notes (optional)</label>
                <input
                  type="text"
                  className="input w-full"
                  value={payForm.notes}
                  onChange={e => setPayForm(f => ({ ...f, notes: e.target.value }))}
                  placeholder="e.g., Paid for invoice INV-001"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 mt-5">
              <button
                onClick={closePayModal}
                className="px-4 py-2 rounded-lg border border-[rgba(31,58,138,0.25)] hover:bg-[rgba(31,58,138,0.06)]"
                disabled={paySaving}
              >
                Cancel
              </button>
              <button
                onClick={handleSavePayment}
                className="btn btn-green"
                disabled={paySaving}
              >
                {paySaving ? '⏳ Saving...' : '✅ Save Payment'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}