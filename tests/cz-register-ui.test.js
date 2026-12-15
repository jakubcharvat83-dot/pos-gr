const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const source = fs.readFileSync(require.resolve('../frontend/static/script/js/modules/js/registers.js'), 'utf8');
const cs = require('../languages/cs.json');
function setup(dict = cs) {
  const dom = new JSDOM('<table><tbody id="register_overview_body"></tbody></table><span id="register_overview_branch"></span><input id="cash_button_amount"><input id="cash_button_note"><input id="cash_outbutton_amount"><input id="cash_outbutton_note"><span id="expected_cash_amount">100.50</span><input id="reg_upd_id" value="session-id">');
  const $ = require('jquery')(dom.window);
  const calls = [], alerts = [];
  const pos = { local:{get:k=>k==='userRegisterStatus'?'Closed':''}, i18n:{t:(k,f)=>dict[k]||f}, registers:{}, request:p=>calls.push(p), alert:(...a)=>alerts.push(a) };
  function method(name,end){
    const a=source.indexOf(name+': function'), b=source.indexOf(end,a);
    assert.ok(a>=0&&b>a);
    return new Function('$','PosnicPro','return ({'+source.slice(a,b).trim().replace(/,$/,'')+'}).'+name)($,pos);
  }
  return {dom,$,pos,calls,alerts,method};
}
test('register overview translates states and actions without changing register IDs',()=>{
  const e=setup();try{
    const rows=[{register_id:'1',register_name:'Pokladna <b>',in_use:true,in_use_by_me:true},{register_id:'2',register_name:'Druhá',in_use:true,in_use_by:'Čeněk <b>'},{register_id:'3',register_name:'Třetí'}];
    e.method('renderOverview','/* Row\'s Open/Resume')({register_data:rows});
    const body=e.$('#register_overview_body');
    assert.match(body.text(),/Otevřeno – vaše směna/);
    assert.match(body.text(),/Pokračovat/);
    assert.match(body.text(),/Otevřeno – Čeněk <b>/);
    assert.match(body.text(),/Zavřeno/);
    assert.equal(body.find('button').last().text().trim(),'Otevřít');
    assert.equal(body.find('b').length,0);
    assert.equal(body.find('button').last().attr('data-idx'),'2');
    assert.equal(e.pos.registers._overviewRows[2].register_id,'3');
  }finally{e.dom.window.close();}
});
test('cash withdrawal compares the full available amount, not truncated crowns',()=>{
  const e=setup();try{
    const submit=e.method('registerInOutSubmit','//different cash,card calculation');
    e.$('#cash_outbutton_amount').val('100.50');
    submit();
    assert.equal(e.calls.length,1);
    assert.equal(JSON.parse(e.calls[0].data).out_amount,'100.50');
    e.$('#cash_outbutton_amount').val('100.51');
    submit();
    assert.equal(e.calls.length,1);
    assert.equal(e.alerts.length,1);
  }finally{e.dom.window.close();}
});
