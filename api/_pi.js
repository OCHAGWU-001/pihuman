const PI_API_BASE='https://api.minepi.com/v2';
function json(res,status,obj){
  res.status(status).setHeader('Content-Type','application/json');
  // API responses are never shared-cacheable unless a handler explicitly
  // preset a public Cache-Control (the missions board GET).
  const preset=typeof res.getHeader==='function'?res.getHeader('Cache-Control'):null;
  if(!preset)res.setHeader('Cache-Control','no-store');
  res.end(JSON.stringify(obj));
}
async function pi(path,{method='POST',body,key=true,token}={}){
  const headers={'Content-Type':'application/json'};
  if(token)headers.Authorization=`Bearer ${token}`;
  else if(key){ if(!process.env.PI_API_KEY) throw Object.assign(new Error('PI_API_KEY not configured'),{status:503,code:'pi_api_key_not_configured'}); headers.Authorization=`Key ${process.env.PI_API_KEY}`; }
  const ctrl=new AbortController(); const timer=setTimeout(()=>ctrl.abort(),10000);
  let r;
  try{ r=await fetch(`${PI_API_BASE}${path}`,{method,headers,body:body?JSON.stringify(body):undefined,signal:ctrl.signal}); }
  catch(e){
    if(e&&e.name==='AbortError') throw Object.assign(new Error('Pi Platform API timed out'),{status:504,code:'pi_api_timeout'});
    throw Object.assign(new Error('Pi Platform API unreachable'),{status:502,code:'pi_api_unreachable'});
  }
  finally{ clearTimeout(timer); }
  const data=await r.json().catch(()=>({}));
  if(!r.ok){
    // 4xx detail is useful UX (e.g. payment state); upstream 5xx bodies
    // and raw payloads never leak to clients.
    const msg=r.status<500&&data.error?String(data.error).slice(0,200):'Pi Platform API error';
    throw Object.assign(new Error(msg),{status:r.status,code:'pi_api_error'});
  }
  return data;
}
module.exports={pi,json};
