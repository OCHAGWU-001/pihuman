const {pi,json}=require('../_pi');
const {rateLimit,bodyTooLarge,isPlainBody,safeError}=require('../_ratelimit');
// Server-side completion (Phase III). Idempotent for SDK retries; the txid
// must match the payment's own blockchain transaction when Pi has one.
module.exports=async(req,res)=>{
  if(req.method!=='POST')return json(res,405,{error:'POST only'});
  if(!rateLimit(req,res,json,'payments-complete',120))return;
  if(bodyTooLarge(req))return json(res,413,{error:'Request body too large'});
  if(!isPlainBody(req.body||{}))return json(res,400,{error:'JSON object body required'});
  const paymentId=String((req.body||{}).paymentId||'').trim();
  const txid=String((req.body||{}).txid||'').trim();
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(paymentId)||!/^[A-Za-z0-9_-]{1,128}$/.test(txid))
    return json(res,400,{error:'valid paymentId and txid required'});
  try{
    const payment=await pi(`/payments/${encodeURIComponent(paymentId)}`,{method:'GET'});
    if(payment.direction!=='user_to_app')return json(res,400,{error:'Not a user-to-app payment'});
    if(payment.status&&payment.status.developer_completed)
      return json(res,200,{ok:true,alreadyCompleted:true,paymentId});
    if(payment.status&&(payment.status.cancelled||payment.status.user_cancelled))
      return json(res,409,{error:'Payment was cancelled'});
    if(payment.transaction&&payment.transaction.txid&&payment.transaction.txid!==txid)
      return json(res,400,{error:'txid does not match this payment'});
    await pi(`/payments/${encodeURIComponent(paymentId)}/complete`,{body:{txid}});
    return json(res,200,{ok:true,paymentId,txid});
  }catch(e){const se=safeError(e);return json(res,se.status,{error:se.error});}
};
