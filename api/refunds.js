// GET own refund queue records (cross-device merge); POST = verified
// automatic refund request. See api/_missions.js + api/_refund.js.
const {makeRefundsHandler}=require('./_missions');
module.exports=makeRefundsHandler({app:'HumanMissions',fundingKind:'mission_funding',metadataField:'missionId',itemField:'missionId',payoutKind:'mission_reward',memoLabel:'HumanMissions refund'});
