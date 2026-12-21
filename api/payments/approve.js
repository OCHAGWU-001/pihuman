const {pi,json}=require('../_pi');
const {rateLimit,bodyTooLarge,isPlainBody,safeError}=require('../_ratelimit');
// Server-side approval (Phase I). Idempotent: the Pi SDK re-invokes the
// approval callback roughly every 10s on failure, so an already-approved
// payment returns ok instead of erroring and stalling the payment UI.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!rateLimit(req,res,json,'payments-approve',120))return;
  if(bodyTooLarge(req))return json(res,413,{error:'Request body too large'});
  if(!isPlainBody(req.body||{}))return json(res,400,{error:'JSON object body required'});
  const paymentId=String((req.body||{}).paymentId||'').trim();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId))return json(res,400,{error:'valid paymentId required'});
  try{
    const payment=await pi(`/payments/${encodeURIComponent(paymentId)}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(!payment.metadata||payment.metadata.kind!=='mission_funding')return json(res,400,{error:'Payment is not a mission_funding payment for this app'});
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    if(token&&token.length>4096)return json(res,401,{error:'Missing Pi access token'});
    if(token){
      const me=await pi('/me',{method:'GET',token});
      if(payment.user_uid!==me.uid)return json(res,403,{error:'Payment belongs to a different user'});
    }
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))return json(res,409,{error:'Payment was cancelled'});
    if(payment.status&&payment.status.developer_approved)
      return json(res,200,{ok:true,alreadyApproved:true,paymentId,amount:Number(payment.amount)});
    const approved=await pi(`/payments/${encodeURIComponent(paymentId)}/approve`,{});
    return json(res,200,{ok:true,paymentId,amount:Number(approved.amount??payment.amount)});
  }catch(e){const se=safeError(e);return json(res,se.status,{error:se.error});}
};
