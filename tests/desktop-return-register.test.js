'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync('frontend/static/script/js/modules/js/sales.js', 'utf8');
for (const [label, session, enabled, expected] of [
  ['open session', '0123456789abcdef01234567', true, '0123456789abcdef01234567'],
  ['no session', '', true, ''],
  ['disabled register with stale id', '0123456789abcdef01234567', false, ''],
]) {
  test('desktop refund submits actual register helper output: ' + label, () => {
    const dom = new JSDOM('<input id="sales_new_customer_name" value="Walk-In"><span id="extraDisc">0</span><table id="sales_new_items_table"><tbody></tbody></table><table id="sales_return_items_table"><tbody></tbody></table>', { runScripts: 'outside-only' });
    try {
      const w = dom.window;
      w.eval(fs.readFileSync('frontend/static/script/js/jquery.min.js', 'utf8'));
      w.$.fn.modal = () => {};
      let request;
      w.PosnicPro = { local: { get: key => key === 'general_settings' ? JSON.stringify({ cash_register_enable: enabled }) : key === 'cash_register_id' ? session : '' },
        sales: { refundSaleAction: true, paymentOnlyMode: true, refundSaleId: 'invoice', EditRecentSaleParams: {}, extraDiscount: { sales_round_off: 0 } },
        request: params => { request = params; } };
      const helper = source.indexOf('PosnicPro.sales.saleRegisterId = function');
      w.eval(source.slice(helper, source.indexOf('\n};', helper) + 3));
      const start = source.indexOf('cartOrderSubmit: function', source.indexOf('cartOrderSubmit: function') + 1);
      const end = source.indexOf('\n};', start);
      Object.assign(w.PosnicPro.sales, w.eval('({' + source.slice(start, end) + '})'));
      w.PosnicPro.sales.cartOrderSubmit();
      assert.equal(request.url, 'sales/returnSales');
      assert.equal(JSON.parse(request.data).return_register_id, expected);
      assert.equal(JSON.parse(request.data).sales_id, 'invoice');
    } finally { dom.window.close(); }
  });
}
