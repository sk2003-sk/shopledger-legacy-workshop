var assert = require('node:assert/strict');
var test = require('node:test');

var coupons = require('../lib/coupons');
var invoice = require('../lib/invoice');
var orders = require('../lib/orders');
var pricing = require('../lib/pricing');
var reports = require('../lib/reports');

function billOrder(items, coupon) {
  var db = { nextOrderId: 1001, orders: [] };
  var code = coupons.normalizeCode(coupon);
  var validation = coupons.validate(code, pricing.subtotal(items));
  assert.equal(validation.valid, true);

  var totals = pricing.computeTotals(items, code);
  // Mirror the order route's persisted fields using an in-memory order list.
  var order = orders.add(db, {
    date: '2021-11-17',
    items: items,
    coupon: code,
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total
  });
  return { db: db, order: order, totals: totals };
}

function billMixedSlabs() {
  return billOrder([
    { id: 1, sku: 'RICE', name: 'Rice', hsn: '1006', qty: 2, price: 500 },
    { id: 2, sku: 'GHEE', name: 'Ghee', hsn: '0405', qty: 1, price: 1000 }
  ], ' save10 ');
}

test('checkout caps SAVE10 and charges GST on discounted lines at their HSN rates', function () {
  var billed = billMixedSlabs();

  assert.equal(billed.order.coupon, 'SAVE10');
  assert.equal(billed.order.subtotal, 2000);
  assert.equal(billed.order.discount, 150);
  assert.equal(billed.order.tax, 157.25);
  assert.equal(billed.order.total, 2007.25);
  assert.equal(billed.totals.taxable, 1850);
  assert.equal(billed.totals.cgst, 78.63);
  assert.equal(billed.totals.sgst, 78.62);
  assert.deepEqual(billed.totals.lines.map(function (line) {
    return [line.gstPercent, line.discount, line.taxable, line.tax];
  }), [
    [5, 75, 925, 46.25],
    [12, 75, 925, 111]
  ]);
});

test('invoice uses checkout rules for explicit percentage, decimal, and zero GST rates', function () {
  var billed = billOrder([
    { id: 1, name: 'Percentage rate', qty: 1, price: 100, gstRate: 5 },
    { id: 2, name: 'Decimal rate', qty: 1, price: 100, gstRate: 0.05 },
    { id: 3, name: 'Zero rate', qty: 1, price: 100, gstRate: 0 }
  ]);
  var figures = invoice.computeInvoiceFigures(billed.order);

  assert.deepEqual(billed.totals.lines.map(function (line) {
    return line.tax;
  }), [5, 5, 0]);
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 5], [5, 5], [0, 0]]);
  assert.equal(billed.order.total, 310);
  assert.equal(figures.total, 310);
});

test('invoice GST total and split reconcile with rounded line taxes', function () {
  var billed = billOrder([
    { id: 1, name: 'First item', qty: 1, price: 0.07 },
    { id: 2, name: 'Second item', qty: 1, price: 0.07 }
  ]);
  var figures = invoice.computeInvoiceFigures(billed.order);

  assert.equal(billed.order.tax, 0.02);
  assert.equal(billed.order.total, 0.16);
  assert.deepEqual(figures.rows.map(function (row) {
    return row.lineTax;
  }), [0.01, 0.01]);
  assert.equal(figures.tax, 0.02);
  assert.equal(figures.cgst, 0.01);
  assert.equal(figures.sgst, 0.01);
  assert.equal(figures.total, 0.16);
});

test('printed invoice shows the billed GST and total without a discrepancy notice', function () {
  var html = invoice.render(billMixedSlabs().order);

  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td class="r">₹157\.25/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹2007\.25/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice|Item-level GST could not be reconstructed/);
});

test('reconciliation reports ledger and invoice amounts and skips cancelled orders', function () {
  var billed = billMixedSlabs();
  billed.db.orders.push(Object.assign({}, billed.order, { id: 1002, status: 'cancelled' }));
  var result = reports.getGstReconciliation(billed.db);

  assert.equal(result.totalChecked, 1);
  assert.equal(result.mismatchCount, 0);
  assert.equal(result.totalDelta, 0);
  assert.deepEqual(result.rows[0], {
    orderId: 1001,
    date: '2021-11-17',
    customer: 'Walk-in',
    coupon: 'SAVE10',
    ledgerSubtotal: 2000,
    ledgerDiscount: 150,
    ledgerTax: 157.25,
    ledgerTotal: 2007.25,
    invoiceDiscount: 150,
    invoiceTax: 157.25,
    invoiceTotal: 2007.25,
    delta: 0,
    matched: true
  });
});

test('historical invoice preserves billed amounts when item GST cannot be reconstructed', function () {
  var billed = billOrder([{ id: 1, name: 'Item', qty: 1, price: 100 }]);
  billed.order.discount = 5;
  billed.order.tax = 17;
  billed.order.total = 112;

  var figures = invoice.computeInvoiceFigures(billed.order);
  assert.deepEqual([figures.subtotal, figures.discount, figures.tax, figures.total], [100, 5, 17, 112]);
  assert.equal(figures.rows[0].gstPercent, null);
  assert.equal(figures.rows[0].lineTax, null);

  var html = invoice.render(billed.order);
  assert.match(html, /Item-level GST could not be reconstructed/);
  assert.match(html, /Invoice Total<\/td><td class="r">₹112\.00/);

  var reconciliation = reports.getGstReconciliation(billed.db);
  assert.equal(reconciliation.rows[0].matched, true);
  assert.equal(reconciliation.rows[0].invoiceTax, 17);
});

test('the invoice matches the billed total, discount, and GST breakdown for a mixed-slab order', function () {
  var billed = billMixedSlabs();
  var figures = invoice.computeInvoiceFigures(billed.order);

  assert.deepEqual(
    [figures.total, figures.discount, figures.tax, figures.cgst, figures.sgst],
    [2007.25, 150, 157.25, 78.63, 78.62]
  );
  assert.deepEqual(figures.rows.map(function (row) {
    return [row.gstPercent, row.lineTax];
  }), [[5, 46.25], [12, 111]]);
});
