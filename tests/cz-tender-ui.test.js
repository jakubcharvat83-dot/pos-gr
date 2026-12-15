const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(require.resolve('../frontend/static/script/js/modules/js/sales.js'), 'utf8');
const cs = require('../languages/cs.json');
for (const [label, dict, expected] of [
    ['Czech', cs, ['Zbývá doplatit Kč 21.00', 'Přesná částka', 'Vrátit Kč 29.00', 'Nezaplaceno', 'Částečně zaplaceno', 'Zaplaceno']],
    ['English fallback', {}, ['Kč 21.00 still to pay', 'Exact amount', 'Kč 29.00 change to give back', 'Unpaid', 'Partially Paid', 'Paid']]
]) {
    test(label + ': payment states and change are correctly localized', () => {
        const dom = new JSDOM('<div id="tender_status"></div><input type="checkbox" id="unpaid_payment_toggle"><input id="sales_new_customer_partial_balance"><div id="payment_status_label"></div>', {runScripts:'outside-only'});
        try {
            const w = dom.window, $ = require('jquery')(w);
            w.$ = $;
            w.PosnicPro = {local:{get:()=> 'Kč'},i18n:{t:(k,f)=>dict[k]||f}};
            const start = source.indexOf('showTenderStatus: function');
            const end = source.indexOf('calculateDenominations: function',start);
            const show = w.eval('({' + source.slice(start,end).trim().replace(/,$/,'') + '}).showTenderStatus');
            for (const [i,amount,klass] of [[0,50,'is-short'],[1,71,'is-exact'],[2,100,'is-over']]) {
                show(amount,71);
                assert.equal($('#tender_status').text(),expected[i]);
                assert.equal($('#tender_status').hasClass(klass),true);
            }
            show(0,71);
            assert.equal($('#tender_status').text(),'');
            const a = source.indexOf('function updatePaymentStatusLabel()');
            const b = source.indexOf('$(".table-selection-close")',a);
            w.eval(source.slice(a,b));
            w.updatePaymentStatusLabel();
            assert.equal($('#payment_status_label').text(),expected[3]);
            $('#unpaid_payment_toggle').prop('checked',true);
            $('#sales_new_customer_partial_balance').val('Partial');
            w.updatePaymentStatusLabel();
            assert.equal($('#payment_status_label').text(),expected[4]);
            $('#sales_new_customer_partial_balance').val('');
            w.updatePaymentStatusLabel();
            assert.equal($('#payment_status_label').text(),expected[5]);
        } finally { dom.window.close(); }
    });
}
