const test=require('node:test'); const assert=require('node:assert');
const L=require('../logic.js');
const missions=[{title:'Verify shop',description:'x',country:'Nigeria',city:'Lagos',category:'Verify a place',language:'Pidgin',status:'open'},
{title:'Price check',description:'y',country:'Kenya',city:'Nairobi',category:'Price check',language:'Swahili',status:'open'}];
test('filters by country/category/language/search',()=>{
  assert.equal(L.filterMissions(missions,{country:'Nigeria'}).length,1);
  assert.equal(L.filterMissions(missions,{category:'Price check'}).length,1);
  assert.equal(L.filterMissions(missions,{query:'nairobi'}).length,1);
  assert.equal(L.filterMissions(missions,{language:'All languages'}).length,2);
});
test('validates mission and blocks scams',()=>{
  assert.equal(L.validateMission({title:'Verify a shop open',description:'Go there and photograph the entrance and hours sign please',category:'Verify a place',country:'Ghana',city:'Accra',language:'English',reward:2}).ok,true);
  assert.equal(L.validateMission({title:'Send seed phrase now',description:'Give me your seed phrase and password right away please',category:'Verify a place',country:'Ghana',city:'Accra',language:'English',reward:2}).ok,false);
  assert.equal(L.validateMission({title:'x',description:'short',category:'Nope',country:'',city:'',language:'',reward:0}).ok,false);
});
test('funding includes 5% fee',()=>{assert.equal(L.fundingAmount(2),2.1);assert.equal(L.fundingAmount(3),3.15);});
test('reputation levels',()=>{assert.equal(L.reputation(0,0,0).level,'New Pioneer');assert.ok(L.reputation(20,100,20).score>=80);});
test('status transitions',()=>{assert.equal(L.canTransition('open','claimed'),true);assert.equal(L.canTransition('open','paid'),false);assert.equal(L.canTransition('approved','paid'),true);});
