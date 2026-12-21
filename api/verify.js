const {pi,json}=require('./_pi');
const {rateLimit,bodyTooLarge,isPlainBody,safeError}=require('./_ratelimit');
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!rateLimit(req,res,json,'verify',120))return;
  if(bodyTooLarge(req))return json(res,413,{error:'Request body too large'});
  const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  if(!token||token.length>4096)return json(res,401,{error:'Missing Pi access token'});
  try{ const me=await pi('/me',{method:'GET',token}); return json(res,200,{uid:me.uid,username:me.username||null}); }
  catch(e){ const se=safeError(e); return json(res,se.status,{error:se.error}); }
};
