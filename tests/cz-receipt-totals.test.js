const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const { renderSale } = require('../src/escpos-receipt');
const source = fs.readFileSync(require.resolve('../frontend/static/script/js/core/receipt-data.js'), 'utf8');
test('Czech receipt extracts the total, DPH and signed cash rounding from localized HTML', () => {
    const dom = new JSDOM('', {runScripts:'outside-only'});
    try {
        const win = dom.window;
        win.$ = require('jquery')(win);
        win.PosnicPro = {};
        win.eval(source);
        const row = (label, value, cls = '') => '<div class="row"><div class="invoice-footer-value">' + label + '</div><div class="invoice-footer-value ' + cls + '">' + value + '</div></div>';
        const html = '<span class="print_store_gst" data-tax-label="DIČ">DIČ: CZ12345678</span>' +
            '<div class="receipt-row-item-holder"><span class="invoice-content-heading">Čaj</span><span class="item-qty">1</span><span class="item-total">Kč 71.49</span></div>' +
            row('Dílčí součet', 'Kč 59.08', 'print-subtotal') +
            row('DPH 21%', 'Kč 12.41') +
            row('Zaokrouhlení', 'Kč-0.49') +
            row('Celkem', 'Kč 71.00', 'print-total');
        const sale = win.PosnicPro.receiptData(html);
        assert.equal(sale.total, 71);
        assert.equal(sale.subTotal, 59.08);
        assert.equal(sale.roundOff, -0.49);
        assert.equal(sale.currency, 'Kč');
        assert.equal(sale.gstin, 'CZ12345678');
        assert.equal(sale.taxRegistrationLabel, 'DIČ');
        assert.equal(sale.taxes.length, 1);
        assert.equal(sale.taxes[0].amount, 12.41);
        assert.equal(sale.extras.length, 0);
        const raw = renderSale(sale, {paperWidth:'80',symbolGlyphs:false}).toString('ascii');
        assert.match(raw, /TOTAL\s+Kc71\.00/);
        assert.match(raw, /DPH 21%\s+Kc12\.41/);
        assert.match(raw, /Round off\s+Kc-0\.49/);
        assert.match(raw, /DIC: CZ12345678/);
        assert.doesNotMatch(raw, /DIC: DIC:/);
    } finally { dom.window.close(); }
});

test('Czech decimal comma, grouped thousands and negative discounts survive thermal extraction', () => {
    const dom = new JSDOM('', {runScripts:'outside-only'});
    try {
        const win = dom.window;
        win.$ = require('jquery')(win);
        win.PosnicPro = {};
        win.eval(source);
        const row = (label, value, cls = '') => '<div class="row"><div class="invoice-footer-value">' + label + '</div><div class="invoice-footer-value ' + cls + '">' + value + '</div></div>';
        for (const [subtotal, discount, tax, total] of [
            ['Kč 1 234,50', 'Kč -10,00', 'Kč 257,15', '1 481,65 Kč'],
            ['Kč 1,234.50', 'Kč -10.00', 'Kč 257.15', 'Kč 1,481.65'],
        ]) {
            const html = '<div class="receipt-row-item-holder"><span class="invoice-content-heading">Čaj</span><span class="item-qty">1</span><span class="item-total">' + subtotal + '</span></div>' +
                row('Dílčí součet', subtotal, 'print-subtotal') + row('Sleva', discount, 'view_sales_discount') +
                row('DPH 21%', tax) + row('Celkem', total, 'print-total');
            const sale = win.PosnicPro.receiptData(html);
            assert.equal(sale.items[0].amount, 1234.50);
            assert.equal(sale.subTotal, 1234.50);
            assert.equal(sale.discount, 10);
            assert.equal(sale.taxes[0].amount, 257.15);
            assert.equal(sale.total, 1481.65);
            assert.equal(sale.currency, 'Kč');
            const raw = renderSale(sale, {paperWidth:'80',symbolGlyphs:false}).toString('ascii');
            assert.match(raw, /Discount\s+-Kc10\.00/);
            assert.match(raw, /TOTAL\s+Kc1481\.65/);
        }
    } finally { dom.window.close(); }
});

test('receipt extraction forwards selected language without guessing it from the currency', () => {
    const dom = new JSDOM('', {runScripts:'outside-only'});
    try {
        const w = dom.window;
        w.$ = require('jquery')(w);
        w.PosnicPro = {i18n:{code:()=> 'cs'}};
        w.eval(source);
        const html = '<div class="row"><div class="invoice-footer-value">Celkem</div><div class="invoice-footer-value print-total">Kč 71.00</div></div>';
        const sale = w.PosnicPro.receiptData(html);
        assert.equal(sale.receiptLanguage,'cs');
        const raw = renderSale(sale,{paperWidth:'80',symbolGlyphs:false}).toString('ascii');
        assert.match(raw,/CELKEM\s+71,00 Kc/);
        w.PosnicPro.i18n.code = ()=> 'en';
        assert.equal(w.PosnicPro.receiptData(html).receiptLanguage,'en');
    } finally {dom.window.close();}
});
