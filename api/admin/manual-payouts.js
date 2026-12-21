// Manual-pay queue + manual-paid marking (ADMIN_SECRET only): GET lists
// pending/blocked payouts/refunds with the recipient's voluntary public
// payout address; POST marks one manual_sent with txid + exact amount
// under the distributed payout lock. See api/_admin.js + api/_queue.js.
const {makeManualPayoutsHandler}=require('../_admin');
module.exports=makeManualPayoutsHandler({app:'HumanMissions'});
