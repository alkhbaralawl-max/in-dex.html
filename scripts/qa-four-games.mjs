#!/usr/bin/env node
// Deterministic synthetic QA for the four server-side game payout models.
// Mirrors the payout formulas and weights in supabase/functions/app-api/index.ts.
// This is NOT production telemetry and does not touch a database.
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";

const app = fs.readFileSync("app.js", "utf8");
const html = fs.readFileSync("index.html", "utf8");
const admin = fs.readFileSync("admin/index.html", "utf8");
const api = fs.readFileSync("supabase/functions/app-api/index.ts", "utf8");
const migration = fs.readFileSync("supabase/migrations/202611300001_manual_virtual_withdrawal_requests.sql", "utf8");

function checkInlineScripts(file, source) {
  const scripts = [...source.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi)]
    .filter((match) => !/\\bsrc\\s*=/.test(match[1]))
    .map((match) => match[2])
    .filter((code) => code.trim());
  assert.ok(scripts.length > 0, `No inline JavaScript found in ${file}`);
  scripts.forEach((code, index) => {
    const result = spawnSync(process.execPath, ["--check", "--input-type=commonjs"], { input: code, encoding: "utf8" });
    assert.equal(result.status, 0, `${file} inline script ${index + 1} syntax error:\\n${result.stderr || result.stdout}`);
  });
}

const publicGames = ["wwg", "apple", "wheel", "plinko"];
assert.match(app, /const allowed=new Set\\(\\["wwg","apple","wheel","plinko"\\]\\)/);
assert.match(api, /const allowed:Record<string,string>=\\{wwg:"slot",apple:"apple",wheel:"wheel",plinko:"plinko"\\}/);
assert.match(api, /const ENGINE_RTP:Record<string,number>=\\{slot:93,apple:94,wheel:94\\.5,plinko:93\\}/);
assert.match(api, /outcome=\\{bucket,multiplier,rows:8\\}/);
assert.ok(app.includes('apiCall("virtual_withdrawal_request"'));
assert.ok(!app.includes('apiCall("virtual_withdrawal",'));
assert.ok(api.includes('throw new HttpError(410,"legacy_immediate_withdrawal_disabled")'));
assert.ok(admin.includes('admin_withdrawal_requests'));
assert.ok(admin.includes('admin_withdrawal_review'));
assert.ok(admin.includes('password.length<10'));
assert.ok(!admin.includes("admin_set_scale"));
assert.ok(!admin.includes("qoeefydvmkdigixsbpuy"));
assert.ok(html.includes("Wild West Gold") && html.includes("Apple Of Fortune") && html.includes("Spin and Win") && html.includes("Plinko"));
assert.ok(html.includes("--b:#1677D2"));
assert.ok(!html.includes("rukn-royal-theme-overrides"));

for (const file of ["app.js"]) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  assert.equal(result.status, 0, `${file} syntax error:\\n${result.stderr || result.stdout}`);
}
checkInlineScripts("index.html", html);
checkInlineScripts("admin/index.html", admin);

assert.ok(migration.includes("create table if not exists public.virtual_withdrawal_requests"));
assert.ok(migration.includes("create_virtual_withdrawal_request"));
assert.ok(migration.includes("admin_review_virtual_withdrawal_request"));
assert.ok(migration.includes("virtual_withdrawal_refund"));
assert.ok(migration.includes("for update"));
assert.ok(migration.includes("revoke all on table public.virtual_withdrawal_requests from public, anon, authenticated"));

const bet = 100;
const roundMoney = (x) => Math.round(x * 100) / 100;
function mulberry32(seed) {
  return function random() {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function slotRaw(a, b, c) {
  const pay = [0, 2, 4, 8, 16, 20];
  if (a === b && b === c) return pay[a];
  if (a === b || b === c || a === c) return 2;
  return 0;
}
const slotWeights = [.44, .26, .16, .09, .04, .01];
function slotScale(rtp, cap = 20) {
  let lo = 0, hi = 100;
  for (let i = 0; i < 52; i++) {
    const scale = (lo + hi) / 2;
    let expected = 0;
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) for (let c = 0; c < 6; c++)
      expected += slotWeights[a] * slotWeights[b] * slotWeights[c] * Math.min(slotRaw(a, b, c) * scale, cap);
    if (expected < rtp / 100) lo = scale; else hi = scale;
  }
  return (lo + hi) / 2;
}
function pickWeighted(weights, random) {
  let value = random();
  for (let i = 0; i < weights.length; i++) {
    value -= weights[i];
    if (value < 0) return i;
  }
  return weights.length - 1;
}
function wheelValues(rtp, cap) {
  const sectors = [0, 0, .3, 0, 1, 0, .5, 0, 2, 0, 0, .3, 1, 0, .5, 8, 0, 0, 1, .3];
  let lo = 0, hi = 100;
  for (let n = 0; n < 60; n++) {
    const mid = (lo + hi) / 2;
    const expected = sectors.reduce((sum, x) => sum + Math.min(x * mid, cap), 0) / sectors.length;
    if (expected < rtp / 100) lo = mid; else hi = mid;
  }
  return sectors.map((x) => Math.min(x * hi, cap));
}
const plinkoWeights = [1, 8, 28, 56, 70, 56, 28, 8, 1];
const plinkoRaw = [0, .1, .2, .5, 1, 2, 5, 12, 30];
function plinkoScale(rtp, cap) {
  const expected = (scale) => plinkoWeights.reduce((sum, weight, i) =>
    sum + (weight / 256) * Math.min(plinkoRaw[i] * scale, cap), 0);
  let lo = 0, hi = 1;
  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2;
    if (expected(mid) < rtp / 100) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}
function appleMultiplier(rtp, k, cap = 8) {
  return Math.round(Math.min(Math.pow(1 / .8, k) * (rtp / 100), cap) * 10000) / 10000;
}
const scaleSlot = slotScale(93, 20);
const wheel = wheelValues(94.5, 8);
const scalePlinko = plinkoScale(93, 20);
const applePay = appleMultiplier(94, 5, 8);
const theoretical = {
  "Wild West Gold": slotWeights.reduce((sumA, wa, a) =>
    sumA + slotWeights.reduce((sumB, wb, b) =>
      sumB + slotWeights.reduce((sumC, wc, c) =>
        sumC + wa * wb * wc * Math.min(slotRaw(a, b, c) * scaleSlot, 20), 0), 0), 0) * 100,
  "Apple Of Fortune": Math.pow(.8, 5) * applePay * 100,
  "Spin and Win": wheel.reduce((sum, x) => sum + x, 0) / wheel.length * 100,
  "Plinko": plinkoWeights.reduce((sum, weight, i) =>
    sum + (weight / 256) * Math.min(plinkoRaw[i] * scalePlinko, 20), 0) * 100,
};
for (const [name, value] of Object.entries(theoretical)) {
  assert.ok(Math.abs(value - ({ "Wild West Gold":93, "Apple Of Fortune":94, "Spin and Win":94.5, "Plinko":93 })[name]) < .0002,
    `${name} theoretical RTP mismatch: ${value}`);
}

function runGame(name, count, random) {
  let totalPayout = 0;
  for (let i = 0; i < count; i++) {
    let multiplier = 0;
    if (name === "Wild West Gold") {
      const a = pickWeighted(slotWeights, random), b = pickWeighted(slotWeights, random), c = pickWeighted(slotWeights, random);
      multiplier = Math.min(slotRaw(a, b, c) * scaleSlot, 20);
    } else if (name === "Apple Of Fortune") {
      let survived = true;
      for (let row = 0; row < 5; row++) if (random() < .2) { survived = false; break; }
      if (survived) multiplier = applePay;
    } else if (name === "Spin and Win") {
      multiplier = wheel[Math.floor(random() * wheel.length)];
    } else if (name === "Plinko") {
      const ticket = Math.floor(random() * 256);
      let cursor = 0, bucket = plinkoWeights.length - 1;
      for (let j = 0; j < plinkoWeights.length; j++) {
        cursor += plinkoWeights[j];
        if (ticket < cursor) { bucket = j; break; }
      }
      multiplier = Math.min(plinkoRaw[bucket] * scalePlinko, 20);
    }
    totalPayout += roundMoney(bet * multiplier);
  }
  return { payout: totalPayout, wager: bet * count, rtp: totalPayout / (bet * count) * 100 };
}

const sizes = [10_000, 100_000, 1_000_000];
const output = { kind:"synthetic_server_model_simulation", stake:bet, theoreticalRtp:theoretical, batches:[] };
for (const size of sizes) {
  const random = mulberry32(0x52554B4E ^ size);
  const byGame = {};
  let payout = 0, wager = 0;
  for (const name of Object.keys(theoretical)) {
    const r = runGame(name, size, random);
    byGame[name] = { rtp: Number(r.rtp.toFixed(4)), payout: Number(r.payout.toFixed(2)), wager: Number(r.wager.toFixed(2)) };
    payout += r.payout;
    wager += r.wager;
  }
  output.batches.push({
    roundsPerGame:size,
    games:byGame,
    combinedRtp:Number((payout / wager * 100).toFixed(4)),
    theoreticalMargin:Number((100 - Object.values(theoretical).reduce((a,b)=>a+b,0)/4).toFixed(4)),
    simulatedMargin:Number((100 - payout / wager * 100).toFixed(4))
  });
}
const largest = output.batches.at(-1);
for (const [name, row] of Object.entries(largest.games))
  assert.ok(Math.abs(row.rtp - theoretical[name]) < 2.0, `${name} 1m simulation outside tolerance: ${row.rtp}`);
console.log(JSON.stringify(output, null, 2));
