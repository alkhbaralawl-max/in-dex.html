const { db, securityHeaders, send } = require("../lib/server");

module.exports = async function health(req,res) {
  securityHeaders(res);
  if (req.method !== "GET") return send(res,405,{ok:false,error:"method_not_allowed"});
  try {
    const rows = await db()`SELECT 1 AS ok`;
    return send(res,200,{ok:true,service:"rukn-algharb",database:rows[0]?.ok===1});
  } catch {
    return send(res,503,{ok:false,service:"rukn-algharb",database:false});
  }
};
