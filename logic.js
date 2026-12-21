(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.HumanMissionsLogic = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const CATEGORIES = ['Verify a place','Price check','Translate','App test','Local knowledge','Photo proof','Voice & language','Business check'];
  const BANNED = ['gambling','casino','betting','adult','porn','seed phrase','passphrase','password','otp','fake review','buy followers','weapon','drugs'];
  const FEE_RATE = 0.05;
  function clean(s){return String(s||'').trim();}
  function filterMissions(missions, f={}) {
    const q = clean(f.query).toLowerCase();
    return missions.filter(m =>
      (!f.country || f.country==='All countries' || m.country===f.country) &&
      (!f.category || f.category==='All categories' || m.category===f.category) &&
      (!f.language || f.language==='All languages' || m.language===f.language) &&
      (!f.status || f.status==='All' || m.status===f.status) &&
      (!q || [m.title,m.description,m.city,m.country,m.category,m.language].join(' ').toLowerCase().includes(q))
    );
  }
  function safetyCheck(text) {
    const t = clean(text).toLowerCase();
    const hit = BANNED.find(w => t.includes(w));
    return hit ? {ok:false, reason:`Blocked term: ${hit}. Missions must be safe, legal and honest.`} : {ok:true};
  }
  function validateMission(m) {
    const errors=[];
    if (clean(m.title).length < 8) errors.push('Title needs at least 8 characters.');
    if (clean(m.description).length < 30) errors.push('Describe the mission in at least 30 characters.');
    if (!CATEGORIES.includes(m.category)) errors.push('Choose a valid category.');
    if (!clean(m.country)) errors.push('Country is required.');
    if (!clean(m.city)) errors.push('City or area is required.');
    if (!clean(m.language)) errors.push('Language is required.');
    const reward = Number(m.reward);
    if (!Number.isFinite(reward) || reward < 0.1 || reward > 1000) errors.push('Reward must be between 0.1 and 1000 Pi.');
    const s = safetyCheck(`${m.title} ${m.description}`);
    if (!s.ok) errors.push(s.reason);
    return {ok: errors.length===0, errors};
  }
  function fundingAmount(reward){ const r=Number(reward); return Math.round((r + r*FEE_RATE)*10000)/10000; }
  // Voluntary PUBLIC Pi payout address (manual-pay fallback, 21 Dec 2026).
  // Strict Stellar StrKey account id: 'G' + 55 base32 chars (A-Z2-7),
  // version byte 0x30, CRC16-XModem checksum verified locally — no
  // dependency needed and the server re-validates with this same code.
  // Secret seeds ('S...'), lowercase, embedded/leading/trailing
  // whitespace and bad checksums are all rejected; nothing is trimmed
  // or "fixed up", so a pasted seed can never be stored as an address.
  function validatePublicPiAddress(value){
    if(typeof value!=='string' || value.length!==56 || !/^G[A-Z2-7]{55}$/.test(value)){
      return {ok:false, code:'invalid_payout_address'};
    }
    const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const bytes=[];
    let bits=0, acc=0;
    for(const ch of value){
      acc=(acc<<5)|alphabet.indexOf(ch); bits+=5;
      if(bits>=8){ bits-=8; bytes.push((acc>>bits)&0xff); }
    }
    if(bytes.length!==35 || bytes[0]!==0x30) return {ok:false, code:'invalid_payout_address'};
    let crc=0;
    for(let i=0;i<33;i++){
      crc^=bytes[i]<<8;
      for(let j=0;j<8;j++) crc=(crc&0x8000)?(((crc<<1)^0x1021)&0xffff):((crc<<1)&0xffff);
    }
    if(bytes[33]!==(crc&0xff) || bytes[34]!==((crc>>8)&0xff)){
      return {ok:false, code:'invalid_payout_address'};
    }
    return {ok:true, address:value};
  }
  function maskPayoutAddress(address){
    const s=String(address||'');
    return s.length>10 ? s.slice(0,4)+'...'+s.slice(-4) : null;
  }
  function reputation(completed, ratingSum, ratingCount) {
    const avg = ratingCount ? ratingSum/ratingCount : 0;
    const score = Math.min(100, Math.round(completed*4 + avg*12));
    const level = score>=80?'Trusted Human':score>=55?'Rising Human':score>=30?'Verified Starter':'New Pioneer';
    return {score, average: Math.round(avg*10)/10, level};
  }
  const TRANSITIONS = {open:['claimed','cancelled'], claimed:['submitted','open','cancelled'], submitted:['approved','claimed'], approved:['paid'], paid:[], cancelled:[]};
  function canTransition(from,to){ return (TRANSITIONS[from]||[]).includes(to); }
  // Only a locally created, still-unclaimed mission can be deleted from this
  // device. Seed/demo-board missions and claimed/submitted/paid work are kept.
  function canDeleteLocalMission(m, username){
    if(!m || !/^m-/.test(String(m.id||'')) || m.status!=='open') return false;
    if(!username) return true;
    return m.poster==='@'+username || m.poster==='Demo poster';
  }

  // Refund-on-delete: deleting an unclaimed mission requests a refund of the
  // funded amount. This only classifies the request — Pi has no automatic
  // reversal, so a real refund is a separate App-to-User payout by the
  // operator from the outgoing app wallet. Never claim it is already sent.
  function refundOnDelete(m, username){
    if(!canDeleteLocalMission(m, username)) return {eligible:false, refundNeeded:false, amount:0, status:'not_eligible', label:'Only your own unclaimed local mission can be deleted with a refund request.'};
    const amount = Number(m.funding&&m.funding.amount) || fundingAmount(m.reward);
    if(m.demo || (m.funding&&m.funding.demo)) return {eligible:true, refundNeeded:false, amount:0, status:'no_refund_demo', label:'Demo mission — no real Pi was paid, so no refund is needed.'};
    if(m.funding&&m.funding.paymentId) return {eligible:true, refundNeeded:true, amount, paymentId:m.funding.paymentId, txid:m.funding.txid||null, status:'requested_pending_operator_payout', label:'Refund requested — pending operator payout. Not sent yet.'};
    return {eligible:true, refundNeeded:true, amount, paymentId:null, txid:null, status:'requested_payment_unverified', label:'Refund requested — no payment record on this device; the operator must verify the original payment before paying.'};
  }
  // Exact PiNet app registrations: network is set by the app/domain opened.
  // The Testnet PiNet hostname contains neither "sandbox" nor "staging", so
  // substring-only detection wrongly initialised it as Mainnet.
  const MAINNET_PINET_HOST='humanmissionsfor9473.pinet.com';
  const TESTNET_PINET_HOST='humanmissionsfor8800.pinet.com';
  const SANDBOX_HOST='humanmissions-sandbox.vercel.app';
  const MAINNET_APP_URL='https://'+MAINNET_PINET_HOST;
  const TESTNET_APP_URL='https://'+TESTNET_PINET_HOST;
  function isSandboxHost(hostname, search){
    const h=String(hostname||'').toLowerCase();
    if(h===TESTNET_PINET_HOST||h===SANDBOX_HOST) return true;
    if(h===MAINNET_PINET_HOST) return false;
    return h==='localhost'||h==='127.0.0.1'||h.includes('sandbox')||h.includes('staging')||new URLSearchParams(search||'').has('sandbox');
  }
  function isPiNetHost(hostname){
    const h=String(hostname||'').toLowerCase();
    return h==='pinet.com'||h.endsWith('.pinet.com');
  }
  // window.Pi exists wherever the SDK script loaded, including Chrome, so it
  // is NOT proof of Pi Browser. PiNet serves the app in an iframe: the frame
  // hostname is Vercel while an ancestor origin / referrer is *.pinet.com.
  function detectPiBrowserContext(ctx){
    ctx=ctx||{};
    if(isPiNetHost(ctx.hostname)) return true;
    const ancestors=ctx.ancestorOrigins||[];
    for(const origin of ancestors){ try{ if(isPiNetHost(new URL(origin).hostname)) return true; }catch(e){} }
    try{ if(ctx.referrer&&isPiNetHost(new URL(ctx.referrer).hostname)) return true; }catch(e){}
    return /pibrowser|pi browser/i.test(String(ctx.userAgent||''));
  }
  function networkSwitcher(sandbox){
    return sandbox
      ? {network:'Testnet',label:'🧪 Testnet staging — free test Pi only, no real Pi moves here.',linkText:'Open Mainnet app',href:MAINNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Testnet web)'}
      : {network:'Mainnet',label:'🟣 Mainnet — real Pi moves here.',linkText:'Open Testnet staging',href:TESTNET_APP_URL,target:'_top',signInLabel:'Sign in with Pi (Mainnet web)'};
  }
  // A username restored from localStorage is only a saved label, never a
  // verified session. Web OAuth is unsupported inside Pi Browser, so hide it
  // there and show only the SDK sign-in; in a regular browser show web OAuth.
  function authUiState(opts){
    opts=opts||{};
    const network=opts.sandbox?'Testnet':'Mainnet';
    if(opts.verifiedUsername) return {authLabel:'@'+opts.verifiedUsername,showWebSignIn:false,banner:'Signed in with Pi ✓ '+network+(opts.sandbox?' — free test Pi only.':' — real Pi payments enabled in Pi Browser.')};
    const authLabel=opts.savedUsername?'Saved @'+opts.savedUsername+' — tap to sign in':'Sign in with Pi ('+network+')';
    if(opts.inPiBrowser) return {authLabel,showWebSignIn:false,banner:'Inside Pi Browser ('+network+') — tap Sign in with Pi to verify your account.'+(opts.savedUsername?' Saved username is not signed in yet.':'')};
    return {authLabel,showWebSignIn:true,banner:'Regular browser ('+network+') — demo flow here; use Sign in with Pi ('+network+' web), or open the app in Pi Browser for payments.'};
  }
  // Cross-device merge: server records win by id (they carry the shared
  // claim/proof/payout state), local-only missions (demo seed, unfunded or
  // store-not-configured) are kept untouched. No server data = local board.
  function mergeMissions(local, server){
    const localList=Array.isArray(local)?local:[];
    const serverList=(Array.isArray(server)?server:[]).filter(m=>m&&m.id);
    if(!serverList.length) return localList;
    const serverIds=new Set(serverList.map(m=>String(m.id)));
    const mergedServer=serverList.map(m=>Object.assign({},m,{server:true,demo:false}));
    const localOnly=localList.filter(m=>!serverIds.has(String(m&&m.id)));
    return [...mergedServer,...localOnly];
  }
  // Server refund queue records (sanitized, no uid) merged into the local
  // refund list by paymentId/itemId; local title is preserved, server
  // status wins. status sent -> refund_sent_automatic, else pending.
  function mergeRefunds(local, server){
    const localList=Array.isArray(local)?local:[];
    const serverList=(Array.isArray(server)?server:[]).filter(r=>r&&(r.paymentId||r.itemId));
    if(!serverList.length) return localList;
    const keyOf=r=>String(r.paymentId||r.itemId||'');
    const byKey=new Map(localList.map(r=>[keyOf(r),r]));
    for(const r of serverList){
      const prev=byKey.get(keyOf(r))||{};
      byKey.set(keyOf(r),Object.assign({},prev,{
        id:prev.id||('refund-server-'+keyOf(r)),
        itemId:r.itemId||prev.itemId, title:prev.title||'Mission refund',
        amount:r.amount, paymentId:r.paymentId||prev.paymentId,
        txid:r.txid||prev.txid||null,
        // Server record may carry payoutAddressMasked (own record only);
        // the full address is never sent to the client or stored locally.
        payoutAddressMasked:r.payoutAddressMasked||prev.payoutAddressMasked||null,
        status:r.status==='sent'?'refund_sent_automatic'
          :(r.status==='manual_sent'?'refund_sent_manual':'requested_pending_operator_payout'),
        queueStatus:r.status, attempts:r.attempts||0,
        createdAt:prev.createdAt||r.createdAt,
      }));
    }
    return [...byKey.values()];
  }
  return {networkSwitcher,isSandboxHost,isPiNetHost,detectPiBrowserContext,authUiState,MAINNET_PINET_HOST,TESTNET_PINET_HOST,CATEGORIES,BANNED,FEE_RATE,filterMissions,safetyCheck,validateMission,fundingAmount,reputation,canTransition,canDeleteLocalMission,refundOnDelete,mergeMissions,mergeRefunds,validatePublicPiAddress,maskPayoutAddress};
});
