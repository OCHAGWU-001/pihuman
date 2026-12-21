const L = window.HumanMissionsLogic;
const $ = s => document.querySelector(s);
const seed = [
 {id:'demo-1',demo:true,title:'Verify a pharmacy is open in Lagos',description:'Visit the pharmacy, confirm it is open, photograph the entrance and opening-hours sign. Proof-of-presence with time.',category:'Verify a place',country:'Nigeria',city:'Lagos',language:'English / Pidgin',reward:2,status:'open',poster:'Demo poster',deadline:'2027-01-03'},
 {id:'demo-2',demo:true,title:'Shelf-price check: rice, oil and milk in Nairobi',description:'Photograph shelf prices for three staples in a named supermarket. Real local prices businesses and AI cannot guess.',category:'Price check',country:'Kenya',city:'Nairobi',language:'English / Swahili',reward:3,status:'open',poster:'Demo poster',deadline:'2027-01-03'},
 {id:'demo-3',demo:true,title:'Translate 20 app phrases to Hausa',description:'Translate short app phrases naturally, not word-for-word. Native speaker only, voice note optional.',category:'Translate',country:'Nigeria',city:'Kano',language:'Hausa',reward:4,status:'open',poster:'Demo poster',deadline:'2027-01-04'},
 {id:'demo-4',demo:true,title:'Test a new Pi app on a low-end Android',description:'Open the app in Pi Browser, complete signup, report every slow screen with screenshots. Honest feedback only.',category:'App test',country:'Philippines',city:'Manila',language:'English / Tagalog',reward:2.5,status:'open',poster:'Demo poster',deadline:'2027-01-04'},
 {id:'demo-5',demo:true,title:'Market price of tomatoes in Accra today',description:'Ask three stalls, report prices and photograph the market board. Local knowledge, verified by a real human.',category:'Local knowledge',country:'Ghana',city:'Accra',language:'English / Twi',reward:2,status:'open',poster:'Demo poster',deadline:'2027-01-03'},
 {id:'demo-6',demo:true,title:'Photo proof: new bus stop sign in Jakarta',description:'Photograph the sign and surrounding street so a maps team can verify the location is real and current.',category:'Photo proof',country:'Indonesia',city:'Jakarta',language:'Bahasa Indonesia',reward:1.5,status:'open',poster:'Demo poster',deadline:'2027-01-05'},
 {id:'demo-7',demo:true,title:'Record 10 voice phrases in Pidgin (consented)',description:'Read ten short phrases clearly for language research. Consent required, delete anytime, never impersonation.',category:'Voice & language',country:'Nigeria',city:'Makurdi',language:'Pidgin',reward:3,status:'open',poster:'Demo poster',deadline:'2027-01-05'},
 {id:'demo-8',demo:true,title:'Check a small business accepts Pi in Lima',description:'Visit the listed shop, politely ask if Pi is accepted, photograph any Pi sign. No purchase required.',category:'Business check',country:'Peru',city:'Lima',language:'Spanish',reward:2,status:'open',poster:'Demo poster',deadline:'2027-01-05'}
];
let missions = JSON.parse(localStorage.getItem('hm_missions')||'null') || seed;
let refundRequests = JSON.parse(localStorage.getItem('hm_refund_requests')||'[]');
if(!Array.isArray(refundRequests)) refundRequests=[];
const saveRefunds=()=>{try{localStorage.setItem('hm_refund_requests',JSON.stringify(refundRequests));}catch(e){}};
const REFUND_LABELS={requested_pending_operator_payout:'Refund approved — automatic payout pending outgoing wallet. Not sent yet.',refund_sent_automatic:'Refund sent automatically ✓',refund_sent_manual:'Refund paid manually ✓',requested_payment_unverified:'Refund requested — operator must verify the original payment first. Not sent yet.',no_refund_demo:'Demo — no real Pi paid, no refund needed.'};
// Voluntary PUBLIC payout address (manual-pay fallback): optional field
// shown to the completer at claim/proof and to a refund recipient on
// retry. Sent only to the server with the Pi token, tied to the signed-in
// uid there, never shown publicly and never saved in localStorage.
// Public address only (starts with G) — NEVER a seed/passphrase.
const payoutAddressFieldHtml=(id,keepNote)=>`<label><strong>Public Pi payout address (optional)</strong><input id="${id}" type="text" autocomplete="off" spellcheck="false" maxlength="56" placeholder="G... (public address only)"><span class="muted">Voluntary: helps the operator pay you manually from the app receiving wallet if automatic payout is blocked. Public address only — NEVER enter your seed phrase/passphrase or secret seed.${keepNote?' Leave blank to keep the address already saved.':''}</span></label>`;
function readPayoutAddress(id){
  const el=document.querySelector('#'+id);
  const value=el?el.value:''; // no trim: whitespace tricks are rejected
  if(!value) return {address:null};
  const v=L.validatePublicPiAddress(value);
  return v.ok?{address:v.address}:{error:'That is not a valid public Pi address (starts with G, 56 characters). Never enter a seed phrase or secret seed.'};
}

// Refund requests must never hang the UI (Isaac, 21 Dec 2026: the
// "Approving…" button stuck forever). Every refund fetch and the Pi
// sign-in check before it time out after 20s; on timeout the refund
// stays pending (never marked sent) and the button is restored so the
// same idempotent retry can be tapped again safely.
const REFUND_TIMEOUT_MS=20000;
async function refundFetch(payload){
  const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
  const timer=ctrl?setTimeout(()=>ctrl.abort(),REFUND_TIMEOUT_MS):null;
  try{
    return await fetch('/api/payments/refund-request',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify(payload),signal:ctrl?ctrl.signal:undefined});
  } finally { if(timer) clearTimeout(timer); }
}
function refundNotice(msg){
  try{ if(typeof toast==='function') return toast(msg); }catch(e){}
  const el=document.querySelector('#reqMsg'); if(el) el.textContent=msg;
}
async function ensurePiAuthWithTimeout(){
  return Promise.race([ensurePiAuth(),new Promise((_,rej)=>setTimeout(()=>rej(Object.assign(new Error('Pi sign-in timed out'),{name:'TimeoutError'})),REFUND_TIMEOUT_MS))]);
}

// Refund approval button: retries the automatic refund payout for a pending
// refund (same idempotency key server-side, so it can never double-pay).
document.addEventListener('click',async e=>{
  const b=e.target.closest&&e.target.closest('[data-approve-refund]'); if(!b) return;
  const r=refundRequests.find(x=>x.id===b.dataset.approveRefund); if(!r||!r.paymentId) return;
  // Optional voluntary public address typed beside this refund: sent to
  // the server only, never saved into refundRequests/localStorage.
  const addrInput=b.parentElement&&b.parentElement.querySelector('[data-refund-address]');
  const addrValue=addrInput?addrInput.value:'';
  let payoutAddress=null;
  if(addrValue){
    const v=L.validatePublicPiAddress(addrValue);
    if(!v.ok) return refundNotice('That is not a valid public Pi address (starts with G, 56 characters). Never enter a seed phrase or secret seed.');
    payoutAddress=v.address;
  }
  b.disabled=true; b.textContent='Approving…';
  try{
    if(!await ensurePiAuthWithTimeout()){ refundNotice('Pi sign-in is required — refund still pending, not sent yet.'); return; }
    const res=await refundFetch({itemId:r.itemId,paymentId:r.paymentId,amount:r.amount,...(payoutAddress?{payoutAddress}:{})});
    const data=await res.json().catch(()=>({}));
    if(data.refundStatus) r.status=data.refundStatus;
    if(data.txid) r.txid=data.txid;
    if(data.payoutAddressMasked) r.payoutAddressMasked=data.payoutAddressMasked;
    saveRefunds(); renderProfile();
    refundNotice(data.refundSent?(data.paidManual||r.status==='refund_sent_manual'?'Refund paid manually ✓':'Refund sent automatically ✓'):(REFUND_LABELS[r.status]||data.note||'Refund still pending — not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'));
  }catch(err){
    if(!['refund_sent_automatic','refund_sent_manual'].includes(r.status)) r.status='requested_pending_operator_payout';
    saveRefunds();
    refundNotice(err&&(err.name==='AbortError'||err.name==='TimeoutError')
      ?'Refund check timed out — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.'
      :'Refund check failed — still pending, not sent yet. Tap Approve automatic refund to retry safely; it cannot double-pay.');
  }finally{
    if(b.isConnected){ b.disabled=false; b.textContent='Approve automatic refund'; }
  }
});

let user = JSON.parse(localStorage.getItem('hm_user')||'null');
const sandbox=L.isSandboxHost(location.hostname,location.search);
let inPiBrowser=L.detectPiBrowserContext({hostname:location.hostname,referrer:document.referrer,ancestorOrigins:Array.from(location.ancestorOrigins||[]),userAgent:navigator.userAgent});
let authVerified=false;
let accessToken = null;
const save=()=>{try{localStorage.setItem('hm_missions',JSON.stringify(missions));}catch(e){}};
// Cross-device records (optional server store): merge server missions /
// own refunds into the local lists. Any failure or store-not-configured
// answer keeps the device-local board exactly as before.
async function serverFetch(path,opts){
  const ctrl=(typeof AbortController!=='undefined')?new AbortController():null;
  const timer=ctrl?setTimeout(()=>ctrl.abort(),(opts&&opts.timeoutMs)||10000):null;
  try{
    const res=await fetch(path,Object.assign({},opts||{},{signal:ctrl?ctrl.signal:undefined,
      headers:Object.assign({'Content-Type':'application/json'},(opts&&opts.headers)||{},
        accessToken?{Authorization:`Bearer ${accessToken}`}:{})}));
    const data=await res.json().catch(()=>({}));
    return {ok:res.ok,status:res.status,data};
  }catch(e){ return {ok:false,status:0,data:{}}; }
  finally{ if(timer) clearTimeout(timer); }
}
async function mergeServerMissions(){
  const r=await serverFetch('/api/missions');
  if(r.ok&&r.data.stored&&Array.isArray(r.data.missions)){
    missions=L.mergeMissions(missions,r.data.missions);
    save(); refreshFilters(); render();
  }
  return r;
}
async function mergeServerRefunds(){
  if(!accessToken) return;
  const r=await serverFetch('/api/refunds');
  if(r.ok&&r.data.stored&&Array.isArray(r.data.refunds)){
    refundRequests=L.mergeRefunds(refundRequests,r.data.refunds);
    saveRefunds(); renderProfile();
  }
}
async function serverMissionAction(action,payload){
  // Approve runs the full A2U payout chain server-side (Pi + Horizon);
  // 10s aborted it client-side while the server kept going.
  const r=await serverFetch('/api/missions',{method:'POST',timeoutMs:action==='approve'?65000:10000,body:JSON.stringify(Object.assign({action},payload||{}))});
  if(r.data&&r.data.mission){
    missions=L.mergeMissions(missions,[r.data.mission]); save(); refreshFilters();
  }
  return r;
}
function toast(msg){const t=$('#toast');t.textContent=msg;t.classList.add('show');setTimeout(()=>t.classList.remove('show'),3400);}
function esc(s){return String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function fillSelect(el, values, all){el.innerHTML=[all,...values].map(v=>`<option>${esc(v)}</option>`).join('');}
function refreshFilters(){
 fillSelect($('#countryFilter'),[...new Set(missions.map(m=>m.country))].sort(),'All countries');
 fillSelect($('#categoryFilter'),L.CATEGORIES,'All categories');
 fillSelect($('#languageFilter'),[...new Set(missions.map(m=>m.language))].sort(),'All languages');
 fillSelect($('#categoryInput'),L.CATEGORIES,'Choose category'); $('#categoryInput').firstChild.value='';
}
function render(){
 const list=L.filterMissions(missions,{query:$('#q').value,country:$('#countryFilter').value,category:$('#categoryFilter').value,language:$('#languageFilter').value});
 $('#missionGrid').innerHTML=list.map(m=>`<article class="card">
   <div><span class="pill">${esc(m.category)}</span> ${m.demo?'<span class="pill demo">DEMO</span>':''} <span class="pill">${esc(m.status)}</span></div>
   <h3>${esc(m.title)}</h3><p>${esc(m.description)}</p>
   <div class="meta">📍 ${esc(m.city)}, ${esc(m.country)}<br>🗣️ ${esc(m.language)} · ⏰ ${esc(m.deadline||'')}</div>
   <div class="cardFoot"><span class="price">${m.reward} Pi</span><span><button class="btn small" data-open="${m.id}">View mission</button>${L.canDeleteLocalMission(m,user?.username)?` <button class="btn small ghost" data-delete="${m.id}">Delete</button>`:''}</span></div></article>`).join('');
 $('#empty').hidden=list.length>0; $('#statMissions').textContent=missions.length;
 document.querySelectorAll('[data-open]').forEach(b=>b.onclick=()=>openMission(b.dataset.open));
 document.querySelectorAll('[data-delete]').forEach(b=>b.onclick=()=>deleteMission(b.dataset.delete));
 renderProfile();
}
async function deleteMission(id){
 const m=missions.find(x=>x.id===id);
 const refund=L.refundOnDelete(m,user?.username);
 if(!refund.eligible) return toast(refund.label);
 const ask=refund.refundNeeded
   ? `Delete “${m.title}” and request a refund of ${refund.amount} Pi? The refund is approved and sent automatically from the app outgoing wallet after checking your original payment; if that wallet is not ready yet, it stays pending and the Approve automatic refund button retries it. Pi network fees already paid cannot be returned.`
   : `Delete “${m.title}” from this device? ${refund.label}`;
 if(!confirm(ask)) return;
 let status=refund.status;
 if(refund.refundNeeded && refund.paymentId && inPiBrowser){
   let refundAuth=false; try{ refundAuth=await ensurePiAuthWithTimeout(); }catch(e){ refundAuth=false; } if(!refundAuth) return toast('Pi sign-in is required to request this refund. Mission not deleted.');
   try{
     const res=await refundFetch({itemId:m.id,paymentId:refund.paymentId,amount:refund.amount});
     if(res.ok){ const data=await res.json(); status=data.refundStatus||status; if(data.txid)refund.txid=data.txid; }
     else if([400,401,403].includes(res.status)){ const data=await res.json().catch(()=>({})); return toast('Refund request rejected: '+(data.error||res.status)+'. Mission not deleted.'); }
     else status='requested_payment_unverified';
   }catch(e){ status='requested_pending_operator_payout'; }
 }
 if(refund.refundNeeded && !refundRequests.some(r=>r.itemId===m.id||(refund.paymentId&&r.paymentId===refund.paymentId))){
   refundRequests.unshift({id:'refund-'+Date.now(),itemId:m.id,title:m.title,amount:refund.amount,paymentId:refund.paymentId,txid:refund.txid,status,createdAt:new Date().toISOString()});
   saveRefunds();
 }
 if(m.server&&accessToken) await serverMissionAction('delete',{missionId:m.id}).catch(()=>{});
 missions=missions.filter(x=>x.id!==id); save(); refreshFilters(); render();
 const d=$('#detailDialog'); if(d.open) d.close();
 toast(refund.refundNeeded?`Mission deleted. ${REFUND_LABELS[status]||status}`:'Mission deleted from this device.');
}
function renderProfile(){
 const done=missions.filter(m=>m.status==='paid').length;
 const r=L.reputation(done, done?done*5:0, done);
 const refundsHtml=refundRequests.length?`<h3>My refund requests</h3>`+refundRequests.map(r=>`<p class="muted">“${esc(r.title)}” · ${r.amount} Pi · ${esc(REFUND_LABELS[r.status]||r.status)}${r.payoutAddressMasked?` · payout address ${esc(r.payoutAddressMasked)}`:''}${r.status==='requested_pending_operator_payout'&&r.paymentId?` <label>Public Pi payout address (optional, G... only — never a seed) <input type="text" data-refund-address autocomplete="off" spellcheck="false" maxlength="56" placeholder="G..."></label> <button class="btn small" data-approve-refund="${esc(r.id)}">Approve automatic refund</button>`:''}</p>`).join(''):'';
 $('#profileBox').innerHTML=(user?`<p><strong>@${esc(user.username)}</strong>${authVerified?'':' · saved username — not signed in yet'} · ${r.level}</p><p class="muted">Reputation score ${r.score}/100 · ${done} paid missions · Proof-of-presence + honest ratings build trust.</p>`
 :`<p class="muted">Sign in with Pi inside Pi Browser to build reputation. Demo mode: explore freely — we will NEVER ask your passphrase, OTP or password.</p>`)+refundsHtml;
}
function openMission(id){
 const m=missions.find(x=>x.id===id); if(!m)return;
 $('#detailBody').innerHTML=`<span class="pill">${esc(m.category)}</span> ${m.demo?'<span class="pill demo">DEMO MISSION</span>':''}
 <h2>${esc(m.title)}</h2><p>${esc(m.description)}</p>
 <p class="meta">📍 ${esc(m.city)}, ${esc(m.country)}<br>🗣️ ${esc(m.language)}<br>⏰ Deadline ${esc(m.deadline||'')}<br>👤 Poster: ${esc(m.poster||'Pioneer')}<br>🛡️ Proof-of-presence required · proof before pay</p>
 <p class="price">${m.reward} Pi reward</p>
 ${m.proof?`<p class="proof">Proof submitted: ${esc(m.proof)}</p>`:''}
 <div id="detailActions"></div>`;
 const a=$('#detailActions');
 const isClaimant=Boolean(m.server&&user&&m.claimantUsername&&user.username===m.claimantUsername);
 if(m.status==='open') a.innerHTML=`${m.server?payoutAddressFieldHtml('payoutAddressInput',false):''}<button class="btn primary wide" id="claimBtn">Claim this mission</button>`;
 else if(m.status==='claimed') a.innerHTML=`<label><strong>Submit proof</strong><textarea id="proofText" rows="3" placeholder="Describe proof: photo taken at place + time, prices seen, translation…"></textarea></label><input type="file" id="proofFile" accept="image/*,audio/*">${m.server?payoutAddressFieldHtml('payoutAddressInput',true):''}<button class="btn primary wide" id="proofBtn">Submit proof</button>`;
 else if(m.status==='submitted'||m.status==='approved_pending_payout') a.innerHTML=`<button class="btn primary wide" id="approveBtn">${m.status==='approved_pending_payout'?'Retry payout':'Approve proof & release Pi'}</button><p class="muted">${m.status==='approved_pending_payout'?'Proof approved — payout queued but not sent yet (outgoing wallet pending). Retrying can never double-pay.':'Poster approval triggers the automatic App-to-User Pi payout to the Pioneer who claimed this mission.'}</p>${isClaimant?`${payoutAddressFieldHtml('payoutAddressInput',true)}<button class="btn wide" id="payoutAddressBtn">Save payout address</button>`:''}`;
 else if(m.status==='paid') a.innerHTML=`<p class="proof">${m.payoutStatus==='manual_sent'?'Paid manually ✓':'Paid ✓'}</p>`;
 else a.innerHTML=`<p class="proof">Status: ${esc(m.status)}</p>`;
 if(L.canDeleteLocalMission(m,user?.username)){const del=document.createElement('button');del.className='btn ghost wide';del.textContent='Delete my local mission';del.onclick=()=>deleteMission(id);a.appendChild(del);}
 const claim=$('#claimBtn'); if(claim)claim.onclick=async()=>{
   if(m.server){
     const addr=readPayoutAddress('payoutAddressInput');
     if(addr.error) return toast(addr.error);
     if(!await ensurePiAuth()) return toast('Pi sign-in is required to claim a funded mission.');
     const r=await serverMissionAction('claim',{missionId:m.id,...(addr.address?{payoutAddress:addr.address}:{})});
     if(!r.ok) return toast(r.data.error||'Claim failed — mission may already be claimed.');
     render(); openMission(id); return toast('Mission claimed. Go be the verified human 🌍');
   }
   m.status='claimed';save();render();openMission(id);toast('Mission claimed. Go be the verified human 🌍');};
 const proof=$('#proofBtn'); if(proof)proof.onclick=async()=>{const t=$('#proofText').value.trim();const f=$('#proofFile').files[0];if(t.length<10&&!f)return toast('Add proof text or a photo first.');const proofText=t+(f?` [file: ${f.name}]`:'');
   if(m.server){
     const addr=readPayoutAddress('payoutAddressInput');
     if(addr.error) return toast(addr.error);
     if(!await ensurePiAuth()) return toast('Pi sign-in is required to submit proof.');
     const r=await serverMissionAction('proof',{missionId:m.id,proof:proofText,...(addr.address?{payoutAddress:addr.address}:{})});
     if(!r.ok) return toast(r.data.error||'Proof submission failed.');
     render(); openMission(id); return toast('Proof submitted for approval ✓');
   }
   m.proof=proofText;m.status='submitted';save();render();openMission(id);toast('Proof submitted for approval ✓');};
 const addrBtn=$('#payoutAddressBtn'); if(addrBtn)addrBtn.onclick=async()=>{
   const addr=readPayoutAddress('payoutAddressInput');
   if(addr.error||!addr.address) return toast(addr.error||'Enter your public Pi address (starts with G). Never enter a seed phrase or secret seed.');
   if(!await ensurePiAuth()) return toast('Pi sign-in is required to save a payout address.');
   const r=await serverMissionAction('payout-address',{missionId:m.id,payoutAddress:addr.address});
   if(!r.ok) return toast(r.data.error||'Payout address could not be saved.');
   return toast(`Payout address saved privately (${r.data.payoutAddressMasked||'masked'}) ✓`);};
 const appr=$('#approveBtn'); if(appr)appr.onclick=async()=>{
   if(m.server){
     if(!await ensurePiAuth()) return toast('Pi sign-in is required to approve proof.');
     appr.disabled=true; appr.textContent='Approving…';
     const r=await serverMissionAction('approve',{missionId:m.id});
     render(); openMission(id);
     if(r.data.payoutSent) return toast(r.data.paidManual?'Approved ✓ Pioneer already paid manually ✓':'Approved ✓ Pioneer paid in Pi 🎉');
     return toast(r.data.note||r.data.error||'Approved ✓ Payout queued — not sent yet; approving again retries safely and cannot double-pay.');
   }
   m.status=inPiBrowser?'approved_pending_payout':'paid';save();render();openMission(id);toast(inPiBrowser?'Approved ✓ Payout queued — Pi is released automatically once the outgoing wallet is approved/funded.':'Approved. Pioneer paid in Pi 🎉 (demo simulated outside Pi Browser)');};
 $('#detailDialog').showModal();
}
$('#closeDetail').onclick=()=>$('#detailDialog').close();
['q','countryFilter','categoryFilter','languageFilter'].forEach(id=>$('#'+id).addEventListener('input',render));

// Pi SDK — real calls, graceful demo outside Pi Browser
function updateAuthUi(){
  const ui=L.authUiState({savedUsername:user&&user.username,verifiedUsername:authVerified&&user&&user.username,inPiBrowser,sandbox});
  const ab=document.querySelector('#authBtn'); if(ab)ab.textContent=ui.authLabel;
  const wb=document.querySelector('#piSignInBtn'); if(wb){wb.hidden=!ui.showWebSignIn;wb.style.display=ui.showWebSignIn?'':'none';}
  const banner=document.querySelector('#modeBanner'); if(banner)banner.textContent=ui.banner;
  return ui;
}
{const sw=L.networkSwitcher(sandbox);if(sandbox&&!document.title.startsWith('[TESTNET]'))document.title='[TESTNET] '+document.title;const b=document.createElement('div');b.className='networkBanner';b.style.cssText='background:'+(sandbox?'#7c3aed':'#4c1d95')+';color:#fff;text-align:center;padding:8px;font-weight:700';b.append(document.createTextNode(sw.label+' '));const a=document.createElement('a');a.href=sw.href;a.target=sw.target;a.rel='noopener';a.textContent=sw.linkText;a.style.cssText='color:#fff;text-decoration:underline';a.onclick=e=>{try{if(window.top&&window.top!==window){e.preventDefault();window.top.location.href=sw.href;}}catch(err){}};b.append(a);document.body.prepend(b);const sb=document.querySelector('#piSignInBtn');if(sb){sb.textContent=sw.signInLabel;sb.title='Sign in with your Pi account on '+sw.network+' (web, outside Pi Browser). Same Pi username; network is set by this separate app.';}updateAuthUi();}
async function detectPiBrowser(){
  if(inPiBrowser){updateAuthUi();return true;}
  if(!window.Pi||!await initPi()){updateAuthUi();return false;}
  try{
    const checks=[];
    if(Pi.getPiHostAppInfo)checks.push(Pi.getPiHostAppInfo().then(info=>/pi/i.test(String(info&&info.hostApp||''))));
    if(Pi.nativeFeaturesList)checks.push(Pi.nativeFeaturesList().then(features=>Array.isArray(features)&&features.length>0));
    if(checks.length)inPiBrowser=await Promise.race([Promise.allSettled(checks).then(rs=>rs.some(r=>r.status==='fulfilled'&&r.value)),new Promise(r=>setTimeout(()=>r(false),1500))]);
  }catch(e){}
  updateAuthUi();return inPiBrowser;
}
let piInitPromise=null;
function initPi(){
  if(!window.Pi) return Promise.resolve(false);
  if(!piInitPromise) piInitPromise=Pi.init({version:'2.0',sandbox}).then(()=>true).catch(e=>{console.warn('Pi.init',e);piInitPromise=null;return false;});
  return piInitPromise;
}
async function onIncompletePayment(payment){
  if(payment?.transaction?.txid){ await paymentPost('/api/payments/complete',{paymentId:payment.identifier,txid:payment.transaction.txid}).catch(()=>{}); }
}
let authInFlight=null;
async function ensurePiAuth(){
  if(authInFlight) return authInFlight;
  authInFlight=ensurePiAuthOnce().finally(()=>{authInFlight=null;});
  return authInFlight;
}
async function ensurePiAuthOnce(){
  if(!window.Pi||(!inPiBrowser&&!await detectPiBrowser())) return false;
  if(accessToken) return true;
  // A restored username is not an auth session: accessToken is memory-only,
  // so authenticate again before any payment after a reload.
  if(!await initPi()) return false;
  try{
    const auth=await Pi.authenticate(['username','payments'],onIncompletePayment);
    if(!auth?.accessToken) return false;
    accessToken=auth.accessToken;
    const res=await fetch('/api/verify',{method:'POST',headers:{Authorization:`Bearer ${accessToken}`}});
    const data=res.ok?await res.json():null;
    user={username:data?.username||auth.user.username,uid:data?.uid||auth.user.uid};
    localStorage.setItem('hm_user',JSON.stringify(user));
    authVerified=true; updateAuthUi();
    renderProfile();
    mergeServerMissions(); mergeServerRefunds();
    return true;
  }catch(e){ accessToken=null; authVerified=false; updateAuthUi(); console.warn('Pi authenticate',e); return false; }
}
async function signIn(){
  if(!inPiBrowser&&!await detectPiBrowser()) return toast('Open inside Pi Browser for SDK sign-in, or use the web sign-in button here.');
  if(await ensurePiAuth()) toast('Welcome, Pioneer @'+user.username);
  else toast('Pi sign-in failed. Please try again in Pi Browser.');
}
$('#authBtn').onclick=signIn;
// Payment smoothness: Pi SDK retries approval/completion callbacks roughly
// every 10s on failure, so server calls must be retry-safe and a transient
// failure must never settle the funding promise while the Pi overlay is
// still open (the user could still pay and lose the item).
let paymentInFlight=false;
async function paymentPost(path,body){
  const retryable=[408,425,429,500,502,503,504];
  let lastErr=null;
  for(let attempt=0;attempt<3;attempt++){
    try{
      const ctrl=typeof AbortController!=='undefined'?new AbortController():null;
      const timer=ctrl?setTimeout(()=>ctrl.abort(),10000):null;
      let res;
      try{
        res=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json',...(accessToken?{Authorization:`Bearer ${accessToken}`}:{})},body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
      }finally{ if(timer)clearTimeout(timer); }
      if(res.ok) return res;
      const err=new Error('Server approval/completion failed ('+res.status+')'); err.status=res.status;
      if(!retryable.includes(res.status)) throw err;
      lastErr=err;
    }catch(e){
      if(e&&e.status&&!retryable.includes(e.status)) throw e;
      lastErr=e;
    }
    if(attempt<2) await new Promise(r=>setTimeout(r,attempt?1500:600));
  }
  throw lastErr||new Error('Payment server call failed');
}
async function fundMission(m){
  const amount=L.fundingAmount(m.reward);
  if(!inPiBrowser){ toast(`Demo funding simulated: ${amount} Pi (reward + 5% fee). Real funding in Pi Browser.`); return {ok:true,demo:true,amount}; }
  if(paymentInFlight){ toast('A Pi payment is already in progress — finish or cancel it first.'); return {ok:false}; }
  if(!await ensurePiAuth()){ toast('Pi sign-in is required to fund this mission. Nothing was posted.'); return {ok:false}; }
  paymentInFlight=true;
  return new Promise((resolve)=>{
    let settled=false, txidSeen=null;
    const settle=(val)=>{ if(settled) return; settled=true; paymentInFlight=false; resolve(val); };
    const paidPending=(pid,txid)=>settle({ok:true,paymentId:pid,txid,amount,network:sandbox?'testnet':'mainnet',completionPending:true});
    try{
      Pi.createPayment({amount,memo:`Fund mission: ${m.title}`.slice(0,120),metadata:{missionId:m.id,kind:'mission_funding'}},{
        onReadyForServerApproval: async pid=>{
          // Never settle here: SDK retries this callback ~every 10s and the
          // user may still complete payment in the Pi overlay.
          try{ await paymentPost('/api/payments/approve',{paymentId:pid}); }
          catch(e){ console.error('approval pending',e); }
        },
        onReadyForServerCompletion: async (pid,txid)=>{
          txidSeen=txid;
          try{
            await paymentPost('/api/payments/complete',{paymentId:pid,txid});
            settle({ok:true,paymentId:pid,txid,amount,network:sandbox?'testnet':'mainnet'});
          }catch(e){
            // Pi already moved on-chain: keep the item, completion is
            // finished later via onIncompletePayment on next sign-in.
            console.error('completion pending',e);
            toast('Pi paid ✓ Confirmation still syncing — your item is saved.');
            paidPending(pid,txid);
          }
        },
        onCancel:(pid)=>{ if(txidSeen) return paidPending(pid,txidSeen); toast('Payment cancelled — mission not funded.'); settle({ok:false}); },
        onError:(e,payment)=>{
          console.error(e);
          const txid=payment&&payment.transaction&&payment.transaction.txid;
          if(txid) return paidPending(payment.identifier,txid);
          toast('Payment error — nothing was charged. Please try again.'); settle({ok:false});
        }
      });
    }catch(e){ console.error(e); toast('Payment could not start — nothing was charged.'); settle({ok:false}); }
  });
}
// A2U payout is server-side only: owner approval of a stored mission
// (POST /api/missions action=approve) pays the captured claimant uid via
// the durable queue. The client never calls the admin payout endpoint.
const form=$('#missionForm');
function fundingNote(){const r=Number(form.reward.value||0);$('#fundingNote').textContent=r?`Funding total: ${L.fundingAmount(r)} Pi (${r} Pi reward + 5% fee). Pi-only, no fiat, no other tokens.`:'';}
form.reward.addEventListener('input',fundingNote);
form.addEventListener('submit',async e=>{
  e.preventDefault();
  const btn=form.querySelector('[type="submit"]'); if(btn&&btn.disabled) return;
  if(btn){btn.disabled=true;btn.textContent='Processing…';}
  try{
  const m=Object.fromEntries(new FormData(form).entries()); m.reward=Number(m.reward);
  const v=L.validateMission(m);
  if(!v.ok){$('#formMsg').textContent=v.errors.join(' ');return;}
  m.id='m-'+Date.now(); m.status='open'; m.poster='Demo poster'; m.demo=!inPiBrowser;
  const funding=await fundMission(m);
  if(!funding.ok){$('#formMsg').textContent='Funding not completed — mission not posted.';return;}
  m.funding=funding;
  if(user) m.poster='@'+user.username; m.demo=!inPiBrowser;
  let storedNote='';
  if(inPiBrowser&&funding.paymentId){
    const r=await serverMissionAction('create',{mission:m});
    if(r.ok&&r.data.stored){ m.server=true; }
    else storedNote=' Saved on this device only (server store unavailable); refund still works from here.';
  }
  if(!missions.some(x=>x.id===m.id)) missions.unshift(m);
  save(); refreshFilters(); render(); form.reset(); fundingNote();
  $('#formMsg').textContent='Mission live on the board 🎉'+storedNote; toast('Mission posted 🌍');
  document.querySelector('#board').scrollIntoView({behavior:'smooth'});
  }finally{ if(btn){btn.disabled=false;btn.textContent='Create mission & fund with Pi';} }
});
updateAuthUi();
refreshFilters(); render(); fundingNote(); detectPiBrowser(); mergeServerMissions();
