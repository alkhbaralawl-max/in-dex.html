"use strict";
const fs=require("node:fs");
const vm=require("node:vm");
for(const file of ["public/index.html","public/admin.html"]){
  const html=fs.readFileSync(file,"utf8");
  const blocks=[...html.matchAll(/<script\\b([^>]*)>([\\s\\S]*?)<\\/script>/gi)];
  let checked=0;
  for(let i=0;i<blocks.length;i++){
    if(/\\bsrc\\s*=/.test(blocks[i][1]))continue;
    new vm.Script(blocks[i][2],{filename:file+"#inline-script-"+(i+1)});
    checked++;
  }
  if(!checked)throw new Error("No inline scripts found in "+file);
  process.stdout.write(file+": "+checked+" inline script(s) syntax OK\\n");
}
