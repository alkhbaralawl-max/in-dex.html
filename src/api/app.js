const crypto = require("node:crypto");
const {
  db, securityHeaders, send, bodyOf, getSession, checkCsrf, destroySession,
  uuid, money, errorCode, newPasswordRecord, sameOrigin
} = require("../lib/server");

const READ_ONLY = new Set([
  "me","public_config","chat_list","my_credit_requests",
  "admin_accounts","admin_config_get","admin_ledger",
  "admin_credit_requests","admin_chat_rooms"
]);
const GAME_KEYS = new Set(["slot","apple","rocket","crash","wheel","plinko"]);
const WHEEL_VALUES = [0,0,.3,0,1,0,.5,0,2,0,0,.3,1,0,.5,8,0,0,1,.3];
const PLINKO_VALUES = [6.21,.45,3.5,.35,2.5,.2,1.5,.1,.05];
const PLINKO_WEIGHTS = [1,8,28,56,70,56,28,8,1];

function round2(n) { return Math.round((Number(n) + Number.EPSILON) * 100) / 100; }
function calibratedMultipliers(raw, weights, target, cap) {
  const total=weights.reduce((a,b)=>a+b,0);
  const expected=factor=>raw.reduce((sum,value,i)=>sum+(weights[i]/total)*round2(Math.min(value*factor,cap)),0);
  let lo=0,hi=1000;
  for(let i=0;i<64;i++){const mid=(lo+hi)/2;if(expected(mid)<target)lo=mid;else hi=mid;}
  const factor=(lo+hi)/2;
  return raw.map(value=>round2(Math.min(value*factor,cap)));
}
function clamp(n, min, max) { return Math.max(min, Math.min(max, Number(n))); }
function randomChoice(weights) {
  const total = weights.reduce((a,b)=>a+Math.max(0,Number(b)||0),0);
  if (!total) return 0;
  let x = crypto.randomInt(total);
  for (let i=0;i<weights.length;i++) { x -= Math.max(0,Number(weights[i])||0); if (x < 0) return i; }
  return weights.length-1;
}
function shuffleHazards(safeN) {
  const traps = Math.max(0,5-safeN);
  return Array.from({length:5},()=> {
    const a=[0,1,2,3,4];
    for(let i=a.length-1;i>0;i--){const j=crypto.randomInt(i+1);[a[i],a[j]]=[a[j],a[i]];}
    return a.slice(0,traps).sort((x,y)=>x-y);
  });
}
function fallbackLegacyId(id, used) {
  const hex=crypto.createHash("sha256").update(String(id)).digest("hex").slice(0,12);
  let n=100000000+(parseInt(hex,16)%900000000);
  while(used.has(String(n))){n=n>=999999999?100000000:n+1;}
  used.add(String(n));
  return String(n);
}
function gameIdFromKey(key) {
  return key==="wild-west-gold"||key==="slot"?"wwg":key;
}
async function getUser(sql, session) {
  const rows=await sql`SELECT id,username,display_name,legacy_user_id,balance,
    rounds,wins,losses,wagered,returned,registration_bonus,status
    FROM public.rg_users WHERE id=${session.subject_id} LIMIT 1`;
  if(!rows.length||rows[0].status!=="active") return null;
  return rows[0];
}
async function loadConfig(sql) {
  const rows=await sql`SELECT config_key,config_value FROM public.rg_app_config`;
  const config={};
  for(const row of rows) config[row.config_key]=row.config_value||{};
  if(!config.texts)config.texts={};
  if(!config.colors)config.colors={};
  if(!config.settings)config.settings={};
  if(!config.games)config.games={};
  if(!config.pages)config.pages={};
  if(!Number.isFinite(Number(config.settings.initial)))config.settings.initial=100000;
  if(typeof config.settings.newZero!=="boolean")config.settings.newZero=false;
  if(!Number.isFinite(Number(config.settings.minBet)))config.settings.minBet=1;
  if(!Number.isFinite(Number(config.settings.maxBet)))config.settings.maxBet=0;
  if(!Number.isFinite(Number(config.settings.defBet)))config.settings.defBet=1000;
  if(typeof config.settings.registration!=="boolean")config.settings.registration=true;
  config.settings.sportsEnabled=false;
  return config;
}
async function gameRtp(sql, gameId) {
  const config=await loadConfig(sql);
  const game=config.games?.[gameId]||{};
  return clamp(Number(game.rtp||config.settings.rtp||95),93,96);
}
async function validateBet(sql,stake) {
  const config=await loadConfig(sql);
  const min=Number(config.settings.minBet??1),max=Number(config.settings.maxBet??0);
  if(!Number.isFinite(min)||min<=0||!Number.isFinite(max)||max<0)throw new Error("invalid_bet_settings");
  if(stake<min||(max>0&&stake>max))throw new Error("bet_out_of_range");
  return config;
}
async function activeRow(sql,userId,roundId) {
  const rows=await sql`SELECT * FROM public.rg_active_games
    WHERE id=${roundId} AND user_id=${userId} LIMIT 1`;
  return rows[0]||null;
}
function publicActive(row) {
  if(!row)return null;
  const s=row.state||{};
  return {
    id:row.id,gameId:row.game_key,stake:Number(row.bet),
    level:Number(s.level)||0,picks:Array.isArray(s.picks)?s.picks:[],
    safeN:Number(s.safeN)||4,
    revealedHazards:Array.isArray(s.revealedHazards)?s.revealedHazards:[],
    startedAt:Number(s.startedAt)||new Date(row.started_at).getTime(),
    auto:Number(s.auto)||0,version:Number(row.version)||1
  };
}
async function mePayload(sql, session) {
  if(session.kind!=="user") return null;
  const user=await getUser(sql,session);
  if(!user)return null;
  const used=new Set();
  const legacy=user.legacy_user_id||fallbackLegacyId(user.id,used);
  const [activeRows,historyRows,slotRows]=await Promise.all([
    sql`SELECT * FROM public.rg_active_games WHERE user_id=${user.id} AND status='active' ORDER BY started_at DESC LIMIT 1`,
    sql`SELECT game_key AS g,bet,payout AS win,created_at,id
      FROM public.rg_game_rounds WHERE user_id=${user.id} ORDER BY created_at DESC LIMIT 80`,
    sql`SELECT bet,payout,created_at,id FROM public.rg_rounds
      WHERE user_id=${user.id} ORDER BY created_at DESC LIMIT 80`
  ]);
  const history=[
    ...historyRows.map(x=>({g:gameIdFromKey(x.g),bet:Number(x.bet),win:Number(x.win),t:new Date(x.created_at).getTime(),i:x.id})),
    ...slotRows.map(x=>({g:"wwg",bet:Number(x.bet),win:Number(x.payout),t:new Date(x.created_at).getTime(),i:x.id}))
  ].sort((a,b)=>b.t-a.t).slice(0,100);
  return {
    user:{id:user.id,username:user.username,displayName:user.display_name||user.username,
      legacyUserId:legacy,role:"player"},
    wallet:{balance:Number(user.balance),rounds:Number(user.rounds),wins:Number(user.wins),
      losses:Number(user.losses),wagered:Number(user.wagered),returned:Number(user.returned),
      registration_bonus:Number(user.registration_bonus)||0},
    history,active:publicActive(activeRows[0]),sportsBets:[],csrfToken:session.csrfToken
  };
}
async function requireUser(sql,session,res) {
  if(!session||session.kind!=="user"){send(res,401,{error:"unauthorized"});return null;}
  const user=await getUser(sql,session);
  if(!user){send(res,401,{error:"unauthorized"});return null;}
  return user;
}
async function requireAdmin(sql,session,res) {
  if(!session||session.kind!=="admin"){send(res,403,{error:"admin_required"});return null;}
  const rows=await sql`SELECT id,username FROM public.rg_admins WHERE id=${session.subject_id} LIMIT 1`;
  if(!rows.length){send(res,403,{error:"admin_required"});return null;}
  return rows[0];
}
async function settleActive(sql,user,row,status,payout,outcome,state) {
  const rows=await sql`SELECT public.rg_update_active_game(
    ${user.id}::uuid,${row.id}::uuid,${Number(row.version)},
    ${JSON.stringify(state||row.state||{})}::jsonb,${status},
    ${round2(payout)},${JSON.stringify(outcome||{})}::jsonb
  ) AS result`;
  return rows[0].result;
}
async function getHistory(sql,userId) {
  const [a,b]=await Promise.all([
    sql`SELECT id,game_key,bet,payout,created_at FROM public.rg_game_rounds
      WHERE user_id=${userId} ORDER BY created_at DESC LIMIT 100`,
    sql`SELECT id,bet,payout,created_at FROM public.rg_rounds
      WHERE user_id=${userId} ORDER BY created_at DESC LIMIT 100`
  ]);
  return [
    ...a.map(x=>({g:gameIdFromKey(x.game_key),bet:Number(x.bet),win:Number(x.payout),t:new Date(x.created_at).getTime(),i:x.id})),
    ...b.map(x=>({g:"wwg",bet:Number(x.bet),win:Number(x.payout),t:new Date(x.created_at).getTime(),i:x.id}))
  ].sort((x,y)=>y.t-x.t).slice(0,100);
}
async function publicConfig(sql,res) {
  const config=await loadConfig(sql);
  return send(res,200,config);
}
async function handlePlay(sql,user,body,res) {
  const gameId=String(body.gameId||"");
  const stake=money(body.stake);
  const key=uuid(body.idempotencyKey);
  if(!key||!Number.isFinite(stake)||stake<=0||stake>1000000000) return send(res,400,{error:"invalid_amount"});
  await validateBet(sql,stake);
  if(gameId==="wwg"||gameId==="slot"||gameId==="wild-west-gold"){
    const rows=await sql`SELECT config FROM public.rg_game_settings WHERE game_key='wild-west-gold' LIMIT 1`;
    const cfg=rows[0]?.config||{};
    const symbols=Array.isArray(cfg.symbols)?cfg.symbols:[];
    const baseWeights=symbols.length===6?symbols.map(x=>Math.max(1,Math.round(Number(x.weight)||1))):[44,26,16,9,4,1];
    const weights=baseWeights;
    const totalWeight=weights.reduce((sum,w)=>sum+w,0);
    const probabilities=weights.map(w=>w/totalWeight);
    const rawTriples=symbols.length===6?symbols.map(x=>Number(x.tripleMultiplier)||0):[0,2,4,8,16,20];
    const pairMultiplier=Number(symbols[0]?.pairMultiplier)||2;
    const expected=factor=>{
      let total=0;
      for(let x=0;x<6;x++)for(let y=0;y<6;y++)for(let z=0;z<6;z++){
        const raw=x===y&&y===z?rawTriples[x]:(x===y||y===z||x===z?pairMultiplier:0);
        total+=probabilities[x]*probabilities[y]*probabilities[z]*Math.min(raw*factor,20);
      }
      return total;
    };
    const target=(await gameRtp(sql,"wwg"))/100;
    let lo=0,hi=100;
    for(let i=0;i<52;i++){const mid=(lo+hi)/2;if(expected(mid)<target)lo=mid;else hi=mid;}
    const multiplierScale=(lo+hi)/2;
    const result=[0,1,2].map(()=>randomChoice(weights));
    const played=await sql`SELECT public.rg_play_slot_3_scaled(
      ${user.id}::uuid,${key}::uuid,${stake},
      ARRAY[${result[0]},${result[1]},${result[2]}]::int[],${multiplierScale}
    ) AS result`;
    const data=played[0].result;
    const indices=await sql`SELECT result_indices FROM public.rg_rounds
      WHERE user_id=${user.id} AND idempotency_key=${key}::uuid LIMIT 1`;
    return send(res,200,{balance:Number(data.balance),payout:Number(data.payout),
      outcome:{symbols:(indices[0]?.result_indices||result).slice(0,3),pattern:data.pattern,multiplier:Number(data.multiplier)}});
  }
  const rtp=await gameRtp(sql,gameId);
  let outcome={},payout=0,gameKey=gameId;
  if(gameId==="wheel"){
    const payouts=calibratedMultipliers(WHEEL_VALUES,Array(WHEEL_VALUES.length).fill(1),rtp/100,8);
    const index=crypto.randomInt(WHEEL_VALUES.length);
    const multiplier=payouts[index];
    payout=round2(stake*multiplier);
    outcome={index,multiplier};
  } else if(gameId==="plinko"){
    const path=Array.from({length:8},()=>crypto.randomInt(2));
    const bucket=path.reduce((a,b)=>a+b,0);
    const payouts=calibratedMultipliers(PLINKO_VALUES,PLINKO_WEIGHTS,rtp/100,20);
    const multiplier=payouts[bucket];
    payout=round2(stake*multiplier);
    outcome={path,bucket,multiplier};
  } else {
    return send(res,400,{error:"invalid_game"});
  }
  const settled=await sql`SELECT public.rg_settle_game_round(
    ${user.id}::uuid,${gameKey},${key}::uuid,${stake},
    ${JSON.stringify(outcome)}::jsonb,${payout}
  ) AS result`;
  const data=settled[0].result;
  return send(res,200,{balance:Number(data.balance),payout:Number(data.payout),outcome:data.outcome||outcome});
}
async function handleActiveStart(sql,user,body,res) {
  const gameId=String(body.gameId||"");
  const stake=money(body.stake);
  const key=uuid(body.idempotencyKey)||crypto.randomUUID();
  if(!["apple","rocket","crash"].includes(gameId)||!Number.isFinite(stake)||stake<=0||stake>1000000000)
    return send(res,400,{error:"invalid_amount"});
  await validateBet(sql,stake);
  let state={gameId,startedAt:Date.now()};
  if(gameId==="apple"){
    const safeN=4;
    state={...state,level:0,picks:[],safeN,hazards:shuffleHazards(safeN),revealedHazards:[]};
  } else {
    const auto=Number(body.auto)>=1.01?clamp(Number(body.auto),1.01,20):0;
    const r=(crypto.randomInt(1,1000000)+.5)/1000000;
    const effective=(await gameRtp(sql,gameId))/100;
    const crashPoint=clamp(Math.floor((effective/(1-r))*100)/100,1,20);
    state={...state,auto,crashPoint};
  }
  const started=await sql`SELECT public.rg_start_active_game(
    ${user.id}::uuid,${gameId},${key}::uuid,${stake},${JSON.stringify(state)}::jsonb
  ) AS result`;
  const data=started[0].result;
  const safeState=data.active||state;
  return send(res,200,{balance:Number(data.balance),active:{
    id:data.roundId,gameId,stake,level:Number(safeState.level)||0,
    picks:safeState.picks||[],safeN:Number(safeState.safeN)||4,
    revealedHazards:safeState.revealedHazards||[],
    startedAt:Number(safeState.startedAt)||Date.now(),
    auto:Number(safeState.auto)||0,version:Number(data.version)||1
  }});
}
async function handleApplePick(sql,user,body,res) {
  const roundId=uuid(body.roundId),cell=Number(body.cell);
  if(!roundId||!Number.isInteger(cell)||cell<0||cell>4)return send(res,400,{error:"invalid_move"});
  const row=await activeRow(sql,user.id,roundId);
  if(!row||row.status!=="active"||row.game_key!=="apple")return send(res,404,{error:"active_game_not_found"});
  const state=row.state||{},level=Number(state.level)||0;
  if(level>=5||!Array.isArray(state.hazards)||!Array.isArray(state.hazards[level]))return send(res,409,{error:"round_version_conflict"});
  const picks=Array.isArray(state.picks)?state.picks.slice():[];
  if(picks.length!==level)return send(res,409,{error:"round_version_conflict"});
  const hazards=state.hazards;
  if(hazards[level].includes(cell)){
    const outcome={row:level,cell,picks:[...picks,cell],hazards};
    const done=await settleActive(sql,user,row,"lost",0,outcome,{...state,picks:[...picks,cell],revealedHazards:hazards});
    return send(res,200,{balance:Number(done.balance),lost:true,row:level,cell,picks:outcome.picks,hazards});
  }
  const nextLevel=level+1,nextPicks=[...picks,cell],revealed=hazards.slice(0,nextLevel);
  const nextState={...state,level:nextLevel,picks:nextPicks,revealedHazards:revealed};
  if(nextLevel>=5){
    const rtp=await gameRtp(sql,"apple"),chance=(Number(state.safeN)||4)/5;
    const multiplier=Math.min(Math.pow(1/chance,nextLevel)*(rtp/100),8);
    const payout=round2(Number(row.bet)*multiplier);
    const done=await settleActive(sql,user,row,"settled",payout,{picks:nextPicks,hazards},nextState);
    return send(res,200,{balance:Number(done.balance),won:true,payout,row:level,cell,picks:nextPicks,hazards});
  }
  const updated=await settleActive(sql,user,row,"active",0,null,nextState);
  return send(res,200,{balance:Number(updated.balance),active:{
    id:row.id,gameId:"apple",stake:Number(row.bet),level:nextLevel,picks:nextPicks,
    safeN:Number(state.safeN)||4,revealedHazards:revealed,version:Number(updated.version)
  }});
}
async function handleAppleCash(sql,user,body,res) {
  const roundId=uuid(body.roundId),row=roundId?await activeRow(sql,user.id,roundId):null;
  if(!row||row.status!=="active"||row.game_key!=="apple")return send(res,404,{error:"active_game_not_found"});
  const state=row.state||{},level=Number(state.level)||0;
  if(level<1)return send(res,400,{error:"invalid_cashout"});
  const rtp=await gameRtp(sql,"apple"),chance=(Number(state.safeN)||4)/5;
  const multiplier=Math.min(Math.pow(1/chance,level)*(rtp/100),8);
  const payout=round2(Number(row.bet)*multiplier);
  const done=await settleActive(sql,user,row,"cashed_out",payout,{picks:state.picks||[],multiplier},{...state});
  return send(res,200,{balance:Number(done.balance),payout,cashedOut:true});
}
function crashMultiplier(state) {
  const elapsed=Math.max(0,(Date.now()-Number(state.startedAt||Date.now()))/1000);
  return Math.min(Math.exp(.35*elapsed),20);
}
async function crashAction(sql,user,body,res,mode) {
  const roundId=uuid(body.roundId),row=roundId?await activeRow(sql,user.id,roundId):null;
  if(!row||row.status!=="active"||!["rocket","crash"].includes(row.game_key))
    return send(res,404,{error:"active_game_not_found"});
  const state=row.state||{},multiplier=crashMultiplier(state),crashPoint=Number(state.crashPoint)||1;
  const auto=Number(state.auto)||0;
  const autoDue=auto>=1.01&&multiplier>=auto&&auto<crashPoint;
  const crashed=multiplier>=crashPoint;
  if(mode==="cash"&&!crashed&&!autoDue){
    const payout=round2(Number(row.bet)*multiplier);
    const done=await settleActive(sql,user,row,"cashed_out",payout,{multiplier,crashPoint},{...state});
    return send(res,200,{active:null,cashedOut:true,multiplier,crashPoint,stake:Number(row.bet),payout:Number(done.payout),balance:Number(done.balance)});
  }
  if(autoDue){
    const payout=round2(Number(row.bet)*auto);
    const done=await settleActive(sql,user,row,"cashed_out",payout,{multiplier:auto,crashPoint,autoSettled:true},{...state});
    return send(res,200,{active:null,cashedOut:true,autoSettled:true,multiplier:auto,crashPoint,stake:Number(row.bet),payout:Number(done.payout),balance:Number(done.balance)});
  }
  if(crashed){
    const done=await settleActive(sql,user,row,"lost",0,{crashPoint,multiplier:crashPoint},{...state});
    return send(res,200,{active:null,settled:true,crashPoint,multiplier:crashPoint,stake:Number(row.bet),payout:0,balance:Number(done.balance)});
  }
  return send(res,200,{active:{id:row.id,gameId:row.game_key,stake:Number(row.bet),startedAt:Number(state.startedAt),auto,version:Number(row.version)},multiplier,serverNow:Date.now()});
}
async function handleChatList(sql,user,res) {
  const rows=await sql`SELECT sender_role,message,created_at FROM public.rg_chat_messages
    WHERE user_id=${user.id} ORDER BY created_at DESC LIMIT 100`;
  return send(res,200,{messages:rows.reverse()});
}
async function handleChatSend(sql,user,body,res) {
  const message=String(body.message||"").trim().slice(0,2000);
  if(!message)return send(res,400,{error:"empty_message"});
  const count=await sql`SELECT count(*)::int AS n FROM public.rg_chat_messages
    WHERE user_id=${user.id} AND sender_role='player' AND created_at>now()-interval '10 minutes'`;
  if(Number(count[0]?.n||0)>=30)return send(res,429,{error:"too_many_messages"});
  const rows=await sql`INSERT INTO public.rg_chat_messages(user_id,sender_role,message)
    VALUES(${user.id},'player',${message}) RETURNING id,sender_role,message,created_at`;
  return send(res,200,{message:rows[0]});
}
async function handleCreditRequest(sql,user,body,res) {
  const amount=money(body.amount),method=String(body.method||"").trim().slice(0,80);
  const phone=String(body.phone||"").trim().slice(0,24),receipt=String(body.receiptData||"");
  if(!Number.isFinite(amount)||amount<=0||amount>50000)return send(res,400,{error:"invalid_amount"});
  if(!method||!phone||!/^[0-9+\\s-]{5,24}$/.test(phone))return send(res,400,{error:"invalid_topup_details"});
  if(receipt&&(!/^data:image\\/(jpeg|png|webp);base64,/.test(receipt)||receipt.length>2200000))
    return send(res,400,{error:"invalid_receipt"});
  const pending=await sql`SELECT id,status,requested_amount,created_at FROM public.rg_virtual_credit_requests
    WHERE user_id=${user.id} AND status='pending' ORDER BY created_at DESC LIMIT 1`;
  if(pending.length)return send(res,200,{request:pending[0],alreadyPending:true});
  const rows=await sql`INSERT INTO public.rg_virtual_credit_requests
    (user_id,idempotency_key,requested_amount,note,payment_method,sender_phone,receipt_data)
    VALUES(${user.id},${crypto.randomUUID()}::uuid,${amount},'Virtual demo credit request only',${method},${phone},${receipt||null})
    RETURNING id,status,requested_amount,created_at`;
  return send(res,200,{request:rows[0]});
}
async function handleAdminAccounts(sql,res) {
  const rows=await sql`SELECT id,username,display_name,legacy_user_id,balance,
    rounds,wins,losses,wagered,returned,registration_bonus,status,created_at,last_play_at
    FROM public.rg_users ORDER BY created_at DESC LIMIT 1000`;
  const used=new Set(rows.filter(x=>x.legacy_user_id).map(x=>String(x.legacy_user_id)));
  const accounts=rows.map(x=>{
    const legacy=x.legacy_user_id||fallbackLegacyId(x.id,used);
    const closed=x.status!=="active";
    const customer={id:legacy,balance:Number(x.balance),rounds:Number(x.rounds),wins:Number(x.wins),
      losses:Number(x.losses),wagered:Number(x.wagered),returned:Number(x.returned),
      regBonus:Number(x.registration_bonus)||0,
      created:new Date(x.created_at).getTime(),last:x.last_play_at?new Date(x.last_play_at).getTime():0,
      closed};
    return {id:x.id,userId:x.id,legacyUserId:legacy,username:x.username,
      displayName:x.display_name||x.username,role:"player",status:closed?"closed":"active",
      createdAt:x.created_at,customer,wallet:{balance:Number(x.balance),registration_bonus:Number(x.registration_bonus)||0,
        rounds:Number(x.rounds),wins:Number(x.wins),losses:Number(x.losses),wagered:Number(x.wagered),returned:Number(x.returned)}};
  });
  return send(res,200,{accounts});
}
async function handleAdminLedger(sql,res) {
  const rows=await sql`SELECT l.id,l.event_type,l.delta AS amount_delta,l.balance_after,l.note,l.created_at,
    u.username,u.legacy_user_id,u.id AS user_id
    FROM public.rg_wallet_ledger l JOIN public.rg_users u ON u.id=l.user_id
    ORDER BY l.created_at DESC LIMIT 300`;
  return send(res,200,{ledger:rows,transactions:rows});
}
async function handleAdminCreditRequests(sql,res) {
  const rows=await sql`SELECT r.id,r.requested_amount,r.status,r.note,r.created_at,
    r.payment_method,r.sender_phone,r.receipt_data,
    u.id AS user_id,u.username,u.legacy_user_id
    FROM public.rg_virtual_credit_requests r JOIN public.rg_users u ON u.id=r.user_id
    ORDER BY r.created_at DESC LIMIT 200`;
  return send(res,200,{requests:rows.map(x=>({
    id:x.id,user_id:x.user_id,legacyUserId:x.legacy_user_id||"",
    username:x.username,requested_amount:Number(x.requested_amount),status:x.status,
    created_at:x.created_at,note:"طلب رصيد افتراضي للتجربة فقط",
    method:x.payment_method||"",userNumber:x.sender_phone||"",destinationNumber:"",proofUrl:x.receipt_data||""
  }))});
}
async function handleAdminChatRooms(sql,res) {
  const rows=await sql`SELECT m.user_id,m.sender_role,m.message,m.created_at
    FROM public.rg_chat_messages m ORDER BY m.created_at DESC LIMIT 1500`;
  const users=await sql`SELECT id,username,legacy_user_id FROM public.rg_users ORDER BY created_at DESC LIMIT 1000`;
  const map=new Map();
  for(const u of users)map.set(String(u.id),{userId:u.id,legacyUserId:u.legacy_user_id||"",username:u.username,messages:[]});
  for(const m of rows.reverse()){const room=map.get(String(m.user_id));if(room)room.messages.push({sender_role:m.sender_role,message:m.message,created_at:m.created_at});}
  return send(res,200,{rooms:[...map.values()].filter(r=>r.messages.length).map(r=>({...r,messages:r.messages.slice(-50)}))});
}
async function handleAdminConfigSave(sql,admin,body,res) {
  const section=String(body.section||"");
  const allowed=new Set(["games","texts","colors","settings","pages"]);
  if(!allowed.has(section))return send(res,400,{error:"invalid_config_section"});
  let value=body.value;
  if(!value||typeof value!=="object"||Array.isArray(value))return send(res,400,{error:"invalid_config"});
  if(section==="settings"){
    const initial=money(value.initial??100000),minBet=money(value.minBet??1),
      maxBet=money(value.maxBet??0),defBet=money(value.defBet??1000);
    if(!Number.isFinite(initial)||initial<0||initial>1000000000000||
       !Number.isFinite(minBet)||minBet<=0||!Number.isFinite(maxBet)||maxBet<0||
       !Number.isFinite(defBet)||defBet<minBet||(maxBet>0&&defBet>maxBet))
      return send(res,400,{error:"invalid_settings"});
    value={...value,initial,newZero:!!value.newZero,minBet,maxBet,defBet,
      registration:value.registration!==false,sportsEnabled:false};
    const dbMax=maxBet>0?maxBet:1000000000;
    await sql`UPDATE public.rg_game_settings
      SET config=jsonb_set(jsonb_set(config,'{minBet}',to_jsonb(${minBet}::numeric)),'{maxBet}',to_jsonb(${dbMax}::numeric))
      WHERE game_key='wild-west-gold'`;
  }
  if(section==="games"){
    const allowed=new Set(["wwg","apple","rocket","wheel","crash","plinko"]);
    value=Object.fromEntries(Object.entries(value).filter(([id])=>allowed.has(id)));
    for(const [id,game] of Object.entries(value)){
      if(game&&game.rtp!=null&&game.rtp!==""&&(!Number.isFinite(Number(game.rtp))||Number(game.rtp)<93||Number(game.rtp)>96))
        return send(res,400,{error:"rtp_must_be_93_to_96"});
    }
  }
  if(section==="colors"){
    for(const color of Object.values(value))
      if(typeof color!=="string"||!/^#[0-9a-f]{6}$/i.test(color))
        return send(res,400,{error:"invalid_color"});
  }
  if(section==="texts"){
    for(const [key,textValue] of Object.entries(value))
      if(typeof textValue!=="string"||textValue.length>4000)
        return send(res,400,{error:"invalid_text"});
  }
  const serialized=JSON.stringify(value);
  if(serialized.length>100000)return send(res,413,{error:"config_too_large"});
  await sql`INSERT INTO public.rg_app_config(config_key,config_value,updated_by,updated_at)
    VALUES(${section},${serialized}::jsonb,${admin.id},now())
    ON CONFLICT(config_key) DO UPDATE SET config_value=EXCLUDED.config_value,
      updated_by=EXCLUDED.updated_by,updated_at=now()`;
  await sql`INSERT INTO public.rg_admin_audit(admin_id,action,details)
    VALUES(${admin.id},'config-updated',jsonb_build_object('section',${section}))`;
  return send(res,200,{ok:true});
}
async function handleAdminCreateAccount(sql,admin,body,res) {
  const username=String(body.username||"").trim().toLowerCase();
  const password=String(body.password||"");
  const config=await loadConfig(sql);
  const defaultInitial=config.settings.newZero===true?0:Math.max(0,Number(config.settings.initial??100000)||0);
  const initial=money(body.initialBalance===""||body.initialBalance==null?defaultInitial:body.initialBalance);
  if(!/^[a-z0-9_]{3,20}$/.test(username))return send(res,400,{error:"invalid_username"});
  if(password.length<10||password.length>256||password===username)return send(res,400,{error:"password_policy"});
  if(!Number.isFinite(initial)||initial<0||initial>1000000000)return send(res,400,{error:"invalid_amount"});
  const record=newPasswordRecord(password);
  let created=null;
  for(let attempt=0;attempt<6&&!created;attempt++){
    const legacy=String(100000000+crypto.randomInt(0,900000000));
    try{
      const rows=await sql`INSERT INTO public.rg_users
        (username,password_salt,password_hash,balance,display_name,legacy_user_id)
        VALUES(${username},${record.salt},${record.hash},${initial},${username},${legacy})
        RETURNING id,legacy_user_id`;
      created=rows[0]||null;
    }catch(e){if(e?.code==="23505"&&attempt<5)continue;throw e;}
  }
  if(!created)return send(res,503,{error:"account_creation_failed"});
  await sql`INSERT INTO public.rg_admin_audit(admin_id,action,target_user,details)
    VALUES(${admin.id},'account-created',${created.id},jsonb_build_object('legacy_user_id',${created.legacy_user_id}))`;
  return send(res,200,{userId:created.id,legacyUserId:created.legacy_user_id});
}
async function handleAdminUpdateAccount(sql,admin,body,res) {
  const userId=uuid(body.userId),legacy=String(body.legacyUserId||"");
  const wallet=body.wallet&&typeof body.wallet==="object"?body.wallet:{};
  if(!userId||!/^[0-9]{9}$/.test(legacy))return send(res,400,{error:"invalid_legacy_user_id"});
  const vals={
    balance:money(wallet.balance),registrationBonus:money(wallet.registration_bonus??wallet.regBonus??0),
    rounds:Math.floor(Number(wallet.rounds)),wins:Math.floor(Number(wallet.wins)),
    losses:Math.floor(Number(wallet.losses)),wagered:money(wallet.wagered),returned:money(wallet.returned)
  };
  if(Object.values(vals).some(x=>!Number.isFinite(x)||x<0))return send(res,400,{error:"invalid_wallet_values"});
  let record={salt:null,hash:null};
  const password=String(body.password||"");
  if(password){if(password.length<10||password.length>256)return send(res,400,{error:"password_policy"});record=newPasswordRecord(password);}
  const rows=await sql`SELECT public.rg_admin_update_account(
    ${admin.id}::uuid,${userId}::uuid,${legacy},${vals.balance},${vals.registrationBonus},
    ${vals.rounds},${vals.wins},${vals.losses},${vals.wagered},${vals.returned},
    ${record.salt},${record.hash}
  ) AS result`;
  return send(res,200,rows[0].result);
}
async function adminAction(sql,admin,action,body,res) {
  if(action==="admin_accounts")return handleAdminAccounts(sql,res);
  if(action==="admin_config_get")return publicConfig(sql,res);
  if(action==="admin_ledger")return handleAdminLedger(sql,res);
  if(action==="admin_credit_requests")return handleAdminCreditRequests(sql,res);
  if(action==="admin_chat_rooms")return handleAdminChatRooms(sql,res);
  if(action==="admin_config_save")return handleAdminConfigSave(sql,admin,body,res);
  if(action==="admin_create_account")return handleAdminCreateAccount(sql,admin,body,res);
  if(action==="admin_update_account")return handleAdminUpdateAccount(sql,admin,body,res);
  if(action==="admin_adjust"){
    const userId=uuid(body.userId),delta=money(body.delta),key=uuid(body.idempotencyKey)||crypto.randomUUID();
    const reason=String(body.reason||"Admin virtual balance adjustment").slice(0,200);
    if(!userId||!Number.isFinite(delta)||delta===0||Math.abs(delta)>1000000000)return send(res,400,{error:"invalid_amount"});
    const rows=await sql`SELECT public.rg_admin_adjust_balance(
      ${userId}::uuid,${delta},${"admin:"+key},${reason}
    ) AS result`;
    return send(res,200,rows[0].result);
  }
  if(action==="admin_status"){
    const userId=uuid(body.userId),status=String(body.status||"");
    if(!userId||!["active","closed"].includes(status))return send(res,400,{error:"invalid_status"});
    const dbStatus=status==="active"?"active":"locked";
    await sql`UPDATE public.rg_users SET status=${dbStatus} WHERE id=${userId}`;
    await sql`INSERT INTO public.rg_admin_audit(admin_id,action,target_user,details)
      VALUES(${admin.id},'account-status-updated',${userId},jsonb_build_object('status',${status}))`;
    return send(res,200,{ok:true,status});
  }
  if(action==="admin_reset_stats"){
    const userId=uuid(body.userId);if(!userId)return send(res,400,{error:"invalid_user"});
    await sql`UPDATE public.rg_users SET rounds=0,wins=0,losses=0,wagered=0,returned=0 WHERE id=${userId}`;
    await sql`INSERT INTO public.rg_admin_audit(admin_id,action,target_user)
      VALUES(${admin.id},'account-stats-reset',${userId})`;
    return send(res,200,{ok:true});
  }
  if(action==="admin_delete_account"){
    const userId=uuid(body.userId);if(!userId)return send(res,400,{error:"invalid_user"});
    await sql`UPDATE public.rg_users SET status='locked' WHERE id=${userId}`;
    await sql`UPDATE public.rg_sessions SET expires_at=now() WHERE kind='user' AND subject_id=${userId}`;
    await sql`INSERT INTO public.rg_admin_audit(admin_id,action,target_user)
      VALUES(${admin.id},'account-archived',${userId})`;
    return send(res,200,{ok:true,archived:true});
  }
  if(action==="admin_credit_review"){
    const requestId=uuid(body.requestId),approve=!!body.approve;
    if(!requestId)return send(res,400,{error:"invalid_request"});
    const rows=await sql`SELECT public.rg_review_virtual_credit_request(
      ${requestId}::uuid,${admin.id}::uuid,${approve}
    ) AS result`;
    return send(res,200,rows[0].result);
  }
  if(action==="admin_chat_send"){
    const userId=uuid(body.userId),message=String(body.message||"").trim().slice(0,2000);
    if(!userId||!message)return send(res,400,{error:"invalid_message"});
    const rows=await sql`INSERT INTO public.rg_chat_messages(user_id,sender_role,message)
      VALUES(${userId},'admin',${message}) RETURNING id,sender_role,message,created_at`;
    return send(res,200,{message:rows[0]});
  }
  if(["admin_market_settle","admin_match_save","admin_match_delete"].includes(action))
    return send(res,403,{error:"feature_disabled"});
  return send(res,400,{error:"unsupported_action"});
}

module.exports = async function appApi(req,res) {
  securityHeaders(res);
  if(req.method==="OPTIONS"){res.statusCode=204;return res.end();}
  if(req.method!=="POST")return send(res,405,{error:"method_not_allowed"});
  const body=bodyOf(req),action=String(body.action||"");
  if(!sameOrigin(req))return send(res,403,{error:"origin_not_allowed"});
  const sql=db();
  try{
    if(action==="public_config")return publicConfig(sql,res);
    const session=await getSession(sql,req);
    if(!session)return send(res,401,{error:"unauthorized"});
    if(!READ_ONLY.has(action)&&!checkCsrf(req,session.token))
      return send(res,403,{error:"csrf_failed"});

    if(action==="logout"){
      await destroySession(sql,req,res);
      return send(res,200,{ok:true});
    }
    if(action.startsWith("admin_")){
      const admin=await requireAdmin(sql,session,res);
      if(!admin)return;
      return adminAction(sql,admin,action,body,res);
    }
    const user=await requireUser(sql,session,res);
    if(!user)return;

    if(action==="me"){
      const payload=await mePayload(sql,session);
      if(!payload)return send(res,401,{error:"unauthorized"});
      return send(res,200,payload);
    }
    if(action==="play")return handlePlay(sql,user,body,res);
    if(action==="active_start")return handleActiveStart(sql,user,body,res);
    if(action==="apple_pick")return handleApplePick(sql,user,body,res);
    if(action==="apple_cash")return handleAppleCash(sql,user,body,res);
    if(action==="crash_tick")return crashAction(sql,user,body,res,"tick");
    if(action==="crash_cash")return crashAction(sql,user,body,res,"cash");
    if(action==="crash_status")return crashAction(sql,user,body,res,"status");
    if(action==="chat_list")return handleChatList(sql,user,res);
    if(action==="chat_send")return handleChatSend(sql,user,body,res);
    if(action==="my_credit_requests"){
      const rows=await sql`SELECT id,status,requested_amount,created_at FROM public.rg_virtual_credit_requests
        WHERE user_id=${user.id} ORDER BY created_at DESC LIMIT 20`;
      return send(res,200,{requests:rows});
    }
    if(action==="credit_request")return handleCreditRequest(sql,user,body,res);
    if(action==="virtual_withdrawal"){
      const amount=money(body.amount),key=uuid(body.idempotencyKey)||crypto.randomUUID();
      if(!Number.isFinite(amount)||amount<=0)return send(res,400,{error:"invalid_amount"});
      const rows=await sql`SELECT public.rg_virtual_withdrawal(
        ${user.id}::uuid,${amount},${key}::uuid
      ) AS result`;
      return send(res,200,rows[0].result);
    }
    if(action==="sports_bet"||action==="sports_feed_sync"||action==="sports_chain")
      return send(res,403,{error:"feature_disabled"});
    return send(res,400,{error:"unsupported_action"});
  }catch(error){
    const code=errorCode(error);
    const status=code==="server_error"?500:code==="admin_required"?403:
      ["insufficient_virtual_balance","active_game_exists","account_locked","round_version_conflict"].includes(code)?409:
      ["user_not_found","active_game_not_found"].includes(code)?404:400;
    return send(res,status,{error:code});
  }
};
