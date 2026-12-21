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
let user = JSON.parse(localStorage.getItem('hm_user')||'null');
let accessToken = null;
const save=()=>localStorage.setItem('hm_missions',JSON.stringify(missions));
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
function deleteMission(id){
 const m=missions.find(x=>x.id===id);
 if(!L.canDeleteLocalMission(m,user?.username)) return toast('Only your own unclaimed local mission can be deleted.');
 if(!confirm(`Delete “${m.title}” from this device? This does not refund or cancel any Pi payment already made.`)) return;
 missions=missions.filter(x=>x.id!==id); save(); refreshFilters(); render();
 const d=$('#detailDialog'); if(d.open) d.close();
 toast('Mission deleted from this device.');
}
function renderProfile(){
 const done=missions.filter(m=>m.status==='paid').length;
 const r=L.reputation(done, done?done*5:0, done);
 $('#profileBox').innerHTML=user?`<p><strong>@${esc(user.username)}</strong> · ${r.level}</p><p class="muted">Reputation score ${r.score}/100 · ${done} paid missions · Proof-of-presence + honest ratings build trust.</p>`
 :`<p class="muted">Sign in with Pi inside Pi Browser to build reputation. Demo mode: explore freely — we will NEVER ask your passphrase, OTP or password.</p>`;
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
 if(m.status==='open') a.innerHTML=`<button class="btn primary wide" id="claimBtn">Claim this mission</button>`;
 else if(m.status==='claimed') a.innerHTML=`<label><strong>Submit proof</strong><textarea id="proofText" rows="3" placeholder="Describe proof: photo taken at place + time, prices seen, translation…"></textarea></label><input type="file" id="proofFile" accept="image/*,audio/*"><button class="btn primary wide" id="proofBtn">Submit proof</button>`;
 else if(m.status==='submitted') a.innerHTML=`<button class="btn primary wide" id="approveBtn">Approve proof & release Pi</button><p class="muted">Poster approval triggers App-to-User Pi payout on Mainnet. Demo mode simulates it.</p>`;
 else a.innerHTML=`<p class="proof">Status: ${esc(m.status)}</p>`;
 if(L.canDeleteLocalMission(m,user?.username)){const del=document.createElement('button');del.className='btn ghost wide';del.textContent='Delete my local mission';del.onclick=()=>deleteMission(id);a.appendChild(del);}
 const claim=$('#claimBtn'); if(claim)claim.onclick=()=>{m.status='claimed';save();render();openMission(id);toast('Mission claimed. Go be the verified human 🌍');};
 const proof=$('#proofBtn'); if(proof)proof.onclick=()=>{const t=$('#proofText').value.trim();const f=$('#proofFile').files[0];if(t.length<10&&!f)return toast('Add proof text or a photo first.');m.proof=t+(f?` [file: ${f.name}]`:'');m.status='submitted';save();render();openMission(id);toast('Proof submitted for approval ✓');};
 const appr=$('#approveBtn'); if(appr)appr.onclick=async()=>{await payout(m);m.status='paid';save();render();openMission(id);toast('Approved. Pioneer paid in Pi 🎉 (demo simulated outside Pi Browser)');};
 $('#detailDialog').showModal();
}
$('#closeDetail').onclick=()=>$('#detailDialog').close();
['q','countryFilter','categoryFilter','languageFilter'].forEach(id=>$('#'+id).addEventListener('input',render));

// Pi SDK — real calls, graceful demo outside Pi Browser
const sandbox = L.isSandboxHost(location.hostname, location.search);
if(sandbox){document.title='[TESTNET] '+document.title;const b=document.createElement('div');b.textContent='🧪 Pi Testnet staging — free test Pi only, no real Pi moves here.';b.style.cssText='background:#7c3aed;color:#fff;text-align:center;padding:8px;font-weight:700';document.body.prepend(b);}
let piInitPromise=null;
function initPi(){
  if(!window.Pi) return Promise.resolve(false);
  if(!piInitPromise) piInitPromise=Pi.init({version:'2.0',sandbox}).then(()=>true).catch(e=>{console.warn('Pi.init',e);piInitPromise=null;return false;});
  return piInitPromise;
}
async function onIncompletePayment(payment){
  if(payment?.transaction?.txid){ await fetch('/api/payments/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paymentId:payment.identifier,txid:payment.transaction.txid})}).catch(()=>{}); }
}
async function ensurePiAuth(){
  if(!window.Pi) return false;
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
    $('#authBtn').textContent='@'+user.username; $('#modeBanner').textContent='Signed in with Pi ✓ Real Pi payments enabled in Pi Browser.';
    renderProfile();
    return true;
  }catch(e){ accessToken=null; console.warn('Pi authenticate',e); return false; }
}
async function signIn(){
  if(!window.Pi) return toast('Open inside Pi Browser for real Pi sign-in. Demo mode active.');
  if(await ensurePiAuth()) toast('Welcome, Pioneer @'+user.username);
  else toast('Pi sign-in failed. Please try again in Pi Browser.');
}
$('#authBtn').onclick=signIn;
async function fundMission(m){
  const amount=L.fundingAmount(m.reward);
  if(!window.Pi){ toast(`Demo funding simulated: ${amount} Pi (reward + 5% fee). Real funding in Pi Browser.`); return true; }
  if(!await ensurePiAuth()){ toast('Pi sign-in is required to fund this mission. Nothing was posted.'); return false; }
  return new Promise((resolve)=>{
    Pi.createPayment({amount,memo:`Fund mission: ${m.title}`.slice(0,120),metadata:{missionId:m.id,kind:'mission_funding'}},{
      onReadyForServerApproval: async paymentId=>{
        try{
          const res=await fetch('/api/payments/approve',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${accessToken}`},body:JSON.stringify({paymentId})});
          if(!res.ok) throw new Error('Server approval failed ('+res.status+')');
        }catch(e){ console.error(e); toast('Payment approval failed — mission not funded.'); resolve(false); }
      },
      onReadyForServerCompletion: async (paymentId,txid)=>{
        try{
          const res=await fetch('/api/payments/complete',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({paymentId,txid})});
          if(!res.ok) throw new Error('Server completion failed ('+res.status+')');
          resolve(true);
        }catch(e){ console.error(e); toast('Payment completion could not be confirmed — mission not posted.'); resolve(false); }
      },
      onCancel:()=>{toast('Payment cancelled — mission not funded.');resolve(false);},
      onError:(e)=>{console.error(e);toast('Payment error — mission not funded.');resolve(false);}
    });
  });
}
async function payout(m){
  // A2U payout is server-side only; endpoint requires admin review in production.
  try{ await fetch('/api/payments/payout',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({missionId:m.id,amount:m.reward,uid:m.claimantUid||null})}); }catch(e){}
}
const form=$('#missionForm');
function fundingNote(){const r=Number(form.reward.value||0);$('#fundingNote').textContent=r?`Funding total: ${L.fundingAmount(r)} Pi (${r} Pi reward + 5% fee). Pi-only, no fiat, no other tokens.`:'';}
form.reward.addEventListener('input',fundingNote);
form.addEventListener('submit',async e=>{
  e.preventDefault();
  const m=Object.fromEntries(new FormData(form).entries()); m.reward=Number(m.reward);
  const v=L.validateMission(m);
  if(!v.ok){$('#formMsg').textContent=v.errors.join(' ');return;}
  m.id='m-'+Date.now(); m.status='open'; m.poster='Demo poster'; m.demo=!window.Pi;
  const funded=await fundMission(m);
  if(!funded){$('#formMsg').textContent='Funding not completed — mission not posted.';return;}
  if(user) m.poster='@'+user.username; m.demo=!window.Pi;
  missions.unshift(m); save(); refreshFilters(); render(); form.reset(); fundingNote();
  $('#formMsg').textContent='Mission live on the board 🎉'; toast('Mission posted 🌍');
  document.querySelector('#board').scrollIntoView({behavior:'smooth'});
});
if(user)$('#authBtn').textContent='@'+user.username;
refreshFilters(); render(); fundingNote(); initPi();
