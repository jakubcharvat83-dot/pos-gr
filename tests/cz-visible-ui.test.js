const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const sales = fs.readFileSync(require.resolve('../frontend/static/script/js/modules/js/sales.js'), 'utf8');
const settings = fs.readFileSync(require.resolve('../frontend/static/script/js/modules/js/settings.js'), 'utf8');
const cs = require('../languages/cs.json');
function method(source, name, end, env) {
    const start = source.indexOf(name + ': function');
    const stop = source.indexOf(end, start);
    assert.ok(start >= 0 && stop > start);
    const code = source.slice(start, stop).trim().replace(/,$/, '');
    return new Function('$', 'PosnicPro', 'window', 'return ({' + code + '}).' + name)(env.$, env.pos, env.dom.window);
}
function setup(dict) {
    const dom = new JSDOM('<div class="loader-product"></div><div id="sales_new_productList"></div><div id="sales_new_categoryList"></div><div id="feature_intro_demo_yes"></div><div id="feature_intro_demo_no"></div><div id="feature_intro_demo_status"></div><div id="feature_intro_step_label"></div><div id="feature_intro_sub"></div>');
    const $ = require('jquery')(dom.window);
    $.fn.number = function () { return this; };
    const pos = {
        i18n: { t: (key, fallback) => dict[key] || fallback },
        local: { get: () => 'Malá Skála $& <b>' },
        features: { _blob: () => ({}) },
        sales: { loadSalesTilePage: (offset, category, cb) => cb({type:'success',data:[]}),
            itemsMenu: {variantPop:{close(){}},clickEffect(){}} }
    };
    return { dom, $, pos };
}
for (const [label, dict, expected] of [
    ['Czech', cs, ['Žádné položky','Přidat položku','Krok 3 ze 3','Malá Skála $& <b> – připraveno k prvnímu prodeji.']],
    ['English fallback', {}, ['No items','Add item','Step 3 of 3','Malá Skála $& <b> is set up and ready to take its first sale.']]
]) {
    test(label + ': empty catalog renders localized text and link', () => {
        const env = setup(dict);
        method(sales,'onlineProductList','/* One tile for the whole family',env)('',0);
        assert.equal(env.$('#item-lists p').text(), expected[0]);
        assert.equal(env.$('#item-lists a').text(), expected[1]);
        assert.equal(env.$('#item-lists a').attr('href'), '#/items/new');
        env.dom.window.close();
    });
    test(label + ': wizard choice and step label use language pack', () => {
        const env = setup(dict);
        const choice = method(settings,'paintDemoChoice','chooseDemoData:',env);
        choice(true);
        assert.equal(env.$('#feature_intro_demo_status').text(), dict.lang_sample_data_selected_it_will_install_in_th || 'Sample data selected. It will install in the background after Next.');
        choice(false);
        assert.equal(env.$('#feature_intro_demo_status').text(), dict.lang_intro_clean_catalogue || 'Clean catalogue selected. You can add sample data later under Manage > Demo Data.');
        method(settings,'showIntroStep','nextIntroStep:',env)(2);
        assert.equal(env.$('#feature_intro_step_label').text(), expected[2]);
        env.dom.window.close();
    });
    test(label + ': wizard greeting preserves Unicode and renders name as text', () => {
        const env = setup(dict);
        const start = settings.indexOf('renderIntro: function');
        const end = settings.lastIndexOf('/*', settings.indexOf('Two different true sentences',start));
        assert.ok(start >= 0 && end > start);
        const renderGreeting = new Function('$','PosnicPro','return ({' + settings.slice(start,end) + '}}).renderIntro')(env.$,env.pos);
        renderGreeting();
        assert.equal(env.$('#feature_intro_sub').text(), expected[3]);
        assert.equal(env.$('#feature_intro_sub b').length,0);
        env.pos.local.get = () => 'null';
        renderGreeting();
        assert.equal(env.$('#feature_intro_sub').text(), dict.lang_intro_till_ready || 'Your till is set up and ready to take its first sale.');
        env.dom.window.close();
    });
}
