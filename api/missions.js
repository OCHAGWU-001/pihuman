// Cross-device missions: GET board / POST create|claim|proof|approve|delete.
// Authenticated writes, claimant uid captured from Pi /me. See api/_missions.js.
const {makeMissionsHandler}=require('./_missions');
module.exports=makeMissionsHandler({app:'HumanMissions'});
