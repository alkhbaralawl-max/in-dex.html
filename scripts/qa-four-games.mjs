#!/usr/bin/env node
// Synthetic and deterministic game-model QA. No DB or customer data is accessed.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const app=fs.readFileSync("app.js","utf8");
const html=fs.readFileSync("index.html","utf8");
const admin=fs.readFileSync("admin/index.html","utf8");
const adminJs=fs.readFileSync("admin.js","utf8");
const api=fs.readFileSync("supabase/functions/app-api/index.ts","utf8");
const migration=fs.readFileSync("supabase/migrations/202611300001_manual_virtual_withdrawal_requests.sql","utf8");

function check(source,label){
  const r=spawnSync(process.execPath,["--check","--input-type=commonjs"],{input:source,encoding:"utf8"});
  assert.equal(r.status,0,label+" syntax error:\n"+(r.stderr||r.stdout));
}
function checkInline(file,source){
  const scripts=[...source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)]
    .filter(m=>!/\bsrc\s*=/.test(m[1])).map(m=>m[2]).filter(x=>x.trim());
  scripts.forEach((code,i)=>check(code,file+" inline script "+(i+1)));
}
check(app,"app.js");
check(adminJs,"admin.js");
assert.ok(admin.includes('src="/admin.js"'));
checkInline("index.html",html);
checkInline("admin/index.html",admin);

assert.ok(app.includes('const allowed=new Set(["wwg","apple","wheel","plinko"])'));
assert.ok(app.includes("sportsEnabled:false"));
assert.ok(api.includes('const allowed:Record<string,string>={wwg:"slot",apple:"apple",wheel:"wheel",plinko:"plinko"}'));
assert.ok(api.includes('const ENGINE_RTP:Record<string,number>={slot:93,apple:94,wheel:94.5,plinko:93}'));
assert.ok(api.includes("outcome={bucket,multiplier,rows:8}"));
assert.ok(api.includes('action.startsWith("sports_")||action.startsWith("admin_match_")'));
assert.ok(api.includes('action==="admin_set_scale"||action==="admin_set_game_caps"'));
assert.ok(api.includes('game.engine==="plinko"'));
assert.ok(api.includes("const PLINKO_WEIGHTS=[1,8,28,56,70,56,28,8,1];"));
assert.ok(api.includes("const config=await appConfig(db),sportsEnabled=false;"));
assert.ok(app.includes('apiCall("virtual_withdrawal_request"'));
assert.ok(!app.includes('apiCall("virtual_withdrawal",'));
assert.ok(api.includes('throw new HttpError(410,"legacy_immediate_withdrawal_disabled")'));
assert.ok(adminJs.includes("admin_withdrawal_requests")&&adminJs.includes("admin_withdrawal_review"));
assert.ok(adminJs.includes("if(p.length<10)"));
assert.ok(api.includes("if(password.length<10||password.length>128"));
assert.ok(!admin.includes("admin_set_scale")&&!admin.includes("qoeefydvmkdigixsbpuy"));
assert.ok(html.includes("--b:#1677D2")&&!html.includes("rukn-royal-theme-overrides"));
assert.ok(migration.includes("create table if not exists public.virtual_withdrawal_requests"));
assert.ok(migration.includes("create_virtual_withdrawal_request"));
assert.ok(migration.includes("admin_review_virtual_withdrawal_request"));
assert.ok(migration.includes("virtual_withdrawal_refund"));
assert.ok(migration.toLowerCase().includes("for update"));
assert.ok(migration.includes("legacy_immediate_withdrawal_disabled"));
assert.ok(migration.includes("from public, anon, authenticated, service_role"));

const BET=100, round=x=>Math.round(x*100)/100;
function rng(seed){return()=>{let t=seed+=0x6D2B79F5;t=Math.imul(t^t>>>15,t|1);t^=t+Math.imul(t^t>>>7,t|61);return((t^t>>>14)>>>0)/4294967296;};}
const weights=[.44,.26,.16,.09,.04,.01],pay=[0,2,4,8,16,20];
const rawSlot=(a,b,c)=>a===b&&b===c?pay[a]:(a===b||b===c||a===c?2:0);
function slotScale(rtp,cap=20){
 let lo=0,hi=100;
 for(let j=0;j<52;j++){const s=(lo+hi)/2;let ex=0;
  for(let a=0;a<6;a++)for(let b=0;b<6;b++)for(let c=0;c<6;c++)ex+=weights[a]*weights[b]*weights[c]*Math.min(rawSlot(a,b,c)*s,cap);
  if(ex<rtp/100)lo=s;else hi=s;
 }return(lo+hi)/2;
}
function weighted(w,random){let v=random();for(let i=0;i<w.length;i++){v-=w[i];if(v<0)return i;}return w.length-1;}
function wheelValues(rtp,cap=8){
 const sectors=[0,0,.3,0,1,0,.5,0,2,0,0,.3,1,0,.5,8,0,0,1,.3];let lo=0,hi=100;
 for(let n=0;n<60;n++){const m=(lo+hi)/2,ex=sectors.reduce((s,x)=>s+Math.min(x*m,cap),0)/sectors.length;if(ex<rtp/100)lo=m;else hi=m;}
 return sectors.map(x=>Math.min(x*hi,cap));
}
const pWeights=[1,8,28,56,70,56,28,8,1],pRaw=[0,.1,.2,.5,1,2,5,12,30];
function plinkoScale(rtp,cap=20){
 const ev=s=>pWeights.reduce((a,w,i)=>a+w/256*Math.min(pRaw[i]*s,cap),0);let lo=0,hi=1;
 for(let n=0;n<64;n++){const m=(lo+hi)/2;if(ev(m)<rtp/100)lo=m;else hi=m;}return(lo+hi)/2;
}
const ss=slotScale(93),wheel=wheelValues(94.5),ps=plinkoScale(93);
const applePay=Math.round(Math.min(Math.pow(1/.8,5)*.94,8)*10000)/10000;
const theory={
 "Wild West Gold":weights.reduce((A,wa,a)=>A+weights.reduce((B,wb,b)=>B+weights.reduce((C,wc,c)=>C+wa*wb*wc*Math.min(rawSlot(a,b,c)*ss,20),0),0),0)*100,
 "Apple Of Fortune":Math.pow(.8,5)*applePay*100,
 "Spin and Win":wheel.reduce((a,b)=>a+b,0)/wheel.length*100,
 "Plinko":pWeights.reduce((a,w,i)=>a+w/256*Math.min(pRaw[i]*ps,20),0)*100
};
const targets={"Wild West Gold":93,"Apple Of Fortune":94,"Spin and Win":94.5,"Plinko":93};
for(const k of Object.keys(targets)){const tolerance=k==="Apple Of Fortune"?.005:.0002;assert.ok(Math.abs(theory[k]-targets[k])<tolerance,k+" theoretical RTP mismatch: "+theory[k]);}

function simulate(name,n,random){
 let paid=0;
 for(let i=0;i<n;i++){
  let mult=0;
  if(name==="Wild West Gold"){
   const a=weighted(weights,random),b=weighted(weights,random),c=weighted(weights,random);mult=Math.min(rawSlot(a,b,c)*ss,20);
  }else if(name==="Apple Of Fortune"){
   let survived=true;for(let row=0;row<5;row++)if(random()<.2){survived=false;break;}if(survived)mult=applePay;
  }else if(name==="Spin and Win")mult=wheel[Math.floor(random()*wheel.length)];
  else if(name==="Plinko"){
   const ticket=Math.floor(random()*256);let cur=0,bucket=8;
   for(let j=0;j<9;j++){cur+=pWeights[j];if(ticket<cur){bucket=j;break;}}
   mult=Math.min(pRaw[bucket]*ps,20);
  }
  paid+=round(BET*mult);
 }
 return {wager:BET*n,payout:paid,rtp:paid/(BET*n)*100};
}
const batches=[];
for(const n of [10000,100000,1000000]){
 const random=rng(0x52554B4E^n),games={};let paid=0,wager=0;
 for(const name of Object.keys(targets)){const r=simulate(name,n,random);games[name]={rtp:+r.rtp.toFixed(4),payout:+r.payout.toFixed(2),wager:r.wager};paid+=r.payout;wager+=r.wager;}
 batches.push({roundsPerGame:n,games,combinedRtp:+(paid/wager*100).toFixed(4),theoreticalMargin:+(100-Object.values(targets).reduce((a,b)=>a+b,0)/4).toFixed(4),simulatedMargin:+(100-paid/wager*100).toFixed(4)});
}
for(const [name,row] of Object.entries(batches.at(-1).games))assert.ok(Math.abs(row.rtp-targets[name])<2,name+" 1m simulation outside tolerance: "+row.rtp);
console.log(JSON.stringify({kind:"synthetic_server_model_simulation",stake:BET,theoreticalRtp:theory,batches},null,2));
