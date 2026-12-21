// Automatic refund-on-delete: verify + pay back immediately (see api/_refund.js).
const {makeRefundHandler}=require('../_refund');
module.exports=makeRefundHandler({app:'HumanMissions',fundingKind:'mission_funding',metadataField:'missionId',itemField:'missionId',payoutKind:'mission_reward',memoLabel:'HumanMissions refund'});
