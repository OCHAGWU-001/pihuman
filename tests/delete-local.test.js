const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'); const path=require('node:path');
const L=require('../logic.js');
const app=fs.readFileSync(path.join(__dirname,'..','app.js'),'utf8');
test('only own unclaimed local mission can be deleted',()=>{
 assert.equal(L.canDeleteLocalMission({id:'m-1',status:'open',poster:'@9JA360'},'9JA360'),true);
 assert.equal(L.canDeleteLocalMission({id:'demo-1',status:'open',poster:'Demo poster'},'9JA360'),false);
 assert.equal(L.canDeleteLocalMission({id:'m-1',status:'claimed',poster:'@9JA360'},'9JA360'),false);
 assert.equal(L.canDeleteLocalMission({id:'m-1',status:'open',poster:'@other'},'9JA360'),false);
});
test('delete control confirms refund request, not instant',()=>{assert.match(app,/data-delete/);assert.match(app,/request a refund/);assert.match(app,/sent automatically/);assert.match(app,/Approve automatic refund/);assert.match(app,/missions=missions\.filter/);});
