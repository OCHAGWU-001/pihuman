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
  // Pi Testnet sandbox detection: staging/sandbox hostnames, localhost, or ?sandbox.
  // Production hostnames contain none of these markers and stay sandbox:false.
  function isSandboxHost(hostname, search){
    const h=String(hostname||'').toLowerCase();
    return h==='localhost'||h==='127.0.0.1'||h.includes('sandbox')||h.includes('staging')||new URLSearchParams(search||'').has('sandbox');
  }
  return {isSandboxHost,CATEGORIES,BANNED,FEE_RATE,filterMissions,safetyCheck,validateMission,fundingAmount,reputation,canTransition,canDeleteLocalMission};
});
