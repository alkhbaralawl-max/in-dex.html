#!/usr/bin/env node
"use strict";

// Offline Monte Carlo audit for the six agreed games.
// This exercises the same probability tables and payout calibration used by api/app.js.
// It does not touch the database, player balances, or production services.
const crypto = require("node:crypto");

const RTP = Number(process.env.TARGET_RTP || 95);
const BET = Number(process.env.TEST_BET || 1000);
const COUNTS = (process.env.ROUNDS || "10000,100000").split(",").map(Number).filter(n => Number.isInteger(n) && n > 0);
const SLOT_WEIGHTS = [44,26,16,9,4,1];
const SLOT_TRIPLES = [0,2,4,8,16,20];
const SLOT_PAIR = 2;
const WHEEL = [0,0,.3,0,1,0,.5,0,2,0,0,.3,1,0,.5,8,0,0,1,.3];
const PLINKO = [6.21,.45,3.5,.35,2.5,.2,1.5,.1,.05];
const PLINKO_WEIGHTS = [1,8,28,56,70,56,28,8,1];
const PLINKO_PATHS = 8;
const round2 = n => Math.round((n + Number.EPSILON) * 100) / 100;
const randInt = n => crypto.randomInt(n);
const choose = weights => {
  const total = weights.reduce((a,b)=>a+b,0);
  let x = randInt(total);
  for (let i=0;i<weights.length;i++) { x -= weights[i]; if (x < 0) return i; }
  return weights.length-1;
};
function calibrate(raw,weights,target,cap) {
  const total=weights.reduce((a,b)=>a+b,0);
  const expected=f=>raw.reduce((s,v,i)=>s+(weights[i]/total)*round2(Math.min(v*f,cap)),0);
  let lo=0,hi=1000;
  for(let i=0;i<64;i++){const mid=(lo+hi)/2;if(expected(mid)<target)lo=mid;else hi=mid;}
  const factor=(lo+hi)/2;
  return raw.map(v=>round2(Math.min(v*factor,cap)));
}
function slotRaw(a,b,c) {
  if(a===b&&b===c)return SLOT_TRIPLES[a];
  if(a===b||b===c||a===c)return SLOT_PAIR;
  return 0;
}
function slotScale() {
  const total=SLOT_WEIGHTS.reduce((a,b)=>a+b,0),p=SLOT_WEIGHTS.map(w=>w/total);
  const expected=f=>{let e=0;for(let a=0;a<6;a++)for(let b=0;b<6;b++)for(let c=0;c<6;c++)e+=p[a]*p[b]*p[c]*Math.min(slotRaw(a,b,c)*f,20);return e;};
  let lo=0,hi=100;for(let i=0;i<64;i++){const m=(lo+hi)/2;if(expected(m)<RTP/100)lo=m;else hi=m;}return (lo+hi)/2;
}
const slotPayoutScale=slotScale();
const wheelPayouts=calibrate(WHEEL,Array(WHEEL.length).fill(1),RTP/100,8);
const plinkoPayouts=calibrate(PLINKO,PLINKO_WEIGHTS,RTP/100,20);
const appleMultiplier=round2(Math.pow(1/.8,3)*(RTP/100));
const CRASH_TARGET=1.5;

function playSlot() {
  const a=choose(SLOT_WEIGHTS),b=choose(SLOT_WEIGHTS),c=choose(SLOT_WEIGHTS);
  return round2(BET*Math.min(slotRaw(a,b,c)*slotPayoutScale,20));
}
function playApple() {
  // Fixed-column strategy: select column 0 for three independent rows, then cash out.
  for(let row=0;row<3;row++) if(randInt(5)===0) return 0;
  return round2(BET*appleMultiplier);
}
function playCrash() {
  const r=(randInt(1000000)+.5)/1000000;
  const point=Math.max(1,Math.min(20,Math.floor((RTP/100/(1-r))*100)/100));
  return point>CRASH_TARGET?round2(BET*CRASH_TARGET):0;
}
function playWheel() { return round2(BET*wheelPayouts[randInt(WHEEL.length)]); }
function playPlinko() {
  let bucket=0;for(let i=0;i<PLINKO_PATHS;i++)bucket+=randInt(2);
  return round2(BET*plinkoPayouts[bucket]);
}
const games=[
  ["Wild West Gold",playSlot],
  ["Apple Of Fortune",playApple],
  ["Red Rocket Crash",playCrash],
  ["Crash",playCrash],
  ["Spin and Win",playWheel],
  ["Plinko",playPlinko]
];
function run(name,play,n) {
  let returned=0,squared=0,wins=0;
  for(let i=0;i<n;i++){const p=play();returned+=p;squared+=p*p;if(p>BET)wins++;}
  const mean=returned/(n*BET)*100;
  const variance=Math.max(0,squared/n-Math.pow(returned/n,2));
  const se=Math.sqrt(variance/n)/BET*100;
  return {game:name,rounds:n,expected_rtp:RTP,observed_rtp:Number(mean.toFixed(3)),
    standard_error_pct:Number(se.toFixed(3)),z_score:Number(((mean-RTP)/(se||1)).toFixed(2)),
    payout_over_stake:Number((returned/(n*BET)).toFixed(6)),profit_margin_pct:Number((100-mean).toFixed(3))};
}
function main(){
  if(!(RTP>=93&&RTP<=96))throw new Error("TARGET_RTP must be between 93 and 96");
  console.log(JSON.stringify({type:"offline-monte-carlo",target_rtp:RTP,bet:BET,random_source:"Node.js crypto.randomInt",slot_scale:slotPayoutScale,wheel_multipliers:wheelPayouts,plinko_multipliers:plinkoPayouts,apple_3_pick_multiplier:appleMultiplier,crash_cashout_multiplier:CRASH_TARGET}));
  for(const n of COUNTS)for(const [name,play] of games)console.log(JSON.stringify(run(name,play,n)));
}
main();
