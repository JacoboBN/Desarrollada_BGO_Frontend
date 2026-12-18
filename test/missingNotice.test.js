const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../user.js'), 'utf8');
function renderer(send) {
  const context = vm.createContext({
    api: {
      'send-deduped-email': send,
      'compare-invoice-database': async () => context.comparison,
      'compare-selected-invoices-database': async () => ({ comparedItems: [context.comparison] }),
      'compare-pending-invoices-database': async () => ({ comparedItems: [context.comparison] })
    },
    getCurrentSessionEmail: async () => 'test@example.invalid',
    buildDatabaseComparisonEmailPayload: () => ({ notificationType: 'comparison_mismatch', subject: 'Final' }),
    moveDatabaseComparisonDocuments: async () => {},
    showStatus() {}, updateQueueStep() {}, console: { warn() {} },
    item: { fileName: 'F.pdf' }, analysisText: ''
  });
  for (const name of ['formatAlbaranesListLabel', 'escapeHtml', 'sendMissingAlbaranesAlertForPendingFactura',
    'sendDedupedEmail', 'sendDatabaseComparisonEmailIfNeeded', 'compareSelectedInvoicesByDatabaseAndMove',
    'comparePendingInvoicesByDatabaseAndMove']) {
    const start = source.search(new RegExp('^(async )?function ' + name + '\\(', 'm'));
    assert.notEqual(start, -1, name);
    vm.runInContext(source.slice(start, source.indexOf('\n}', source.indexOf(') {', start)) + 2), context);
  }
  const start = source.indexOf("const comparison = await api['compare-invoice-database']");
  const end = source.indexOf('// Flujo TXT/Drive', start);
  assert.ok(start >= 0 && end > start);
  context.processInvoice = vm.runInContext('(async () => { do {' + source.slice(start, end) + '} while(false) })', context);
  return context;
}

function pending(missing = ['A', 'B', 'C']) {
  return {
    invoice: { id: 'id-1', invoiceNumber: 'F1', sourceFileName: 'F.pdf' },
    result: { pending: true, needsReview: false, expectedAlbaranes: ['A', 'B', 'C'],
      matchedAlbaranes: ['A', 'B', 'C'].filter(n => !missing.includes(n)), missingAlbaranes: missing }
  };
}

test('la factura nueva avisa una vez y la comparación final tiene otra clave', async () => {
  const sent = new Map();
  const send = async payload => {
    const key = JSON.stringify(payload.metadata.dedupeKey);
    if (sent.has(key)) return { skipped: true };
    sent.set(key, payload);
    return { skipped: false };
  };
  const ui = renderer(send);
  ui.comparison = pending();
  await Promise.all([ui.processInvoice(), ui.processInvoice()]);
  assert.equal(sent.size, 1);
  const [notice] = sent.values();
  assert.equal(notice.notificationType, 'comparison_mismatch');
  assert.equal(notice.invoiceId, 'id-1');
  assert.deepEqual({ ...notice.metadata.dedupeKey }, { invoiceId: 'id-1', notification: 'missing_delivery_notes' });
  assert.match(notice.text, /Albaranes faltantes: A, B, C/);
  assert.match(notice.html, /A, B, C/);
  const restarted = renderer(send);
  restarted.comparison = pending(['C']);
  await restarted.processInvoice();
  assert.equal(sent.size, 1);
  restarted.comparison.result = { pending: false, ok: false };
  await restarted.compareSelectedInvoicesByDatabaseAndMove(['id-1']);
  assert.equal(sent.size, 2);
  assert.equal([...sent.values()][1].metadata.dedupeKey.status, 'mismatch');
});

test('sin avisos en barridos, recepción parcial, revisión o datos incompletos', async () => {
  const calls = [];
  const ui = renderer(payload => calls.push(payload));
  ui.comparison = pending(['C']);
  await ui.comparePendingInvoicesByDatabaseAndMove();
  await ui.compareSelectedInvoicesByDatabaseAndMove(['id-1']);
  ui.comparison.result.needsReview = true;
  await ui.processInvoice();
  ui.comparison = pending([]);
  await ui.processInvoice();
  ui.comparison = pending();
  delete ui.comparison.invoice.id;
  await ui.processInvoice();
  assert.equal(calls.length, 0);
});
