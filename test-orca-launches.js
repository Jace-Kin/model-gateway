'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {createLaunchFeed,FEEDS}=require('./lib/model-launches');
const T=Date.parse('2026-09-17T12:00:00Z');
const html=date=>`<article class="blog-article">Union Alpha is no longer something you have to go and find. As of ${date} the model is <a href="https://www.orcarouter.ai/models/stealth/union-alpha-free">served on OrcaRouter&#x27;s free tier</a></article>`;
test('Orca extracts availability date from body, not publication metadata',async()=>{
 const feed=createLaunchFeed({now:()=>T,fetchJSON:async()=>'<script type="application/ld+json">{"datePublished":"2026-09-16"}</script>'+html('17 September 2026')});
 const r=await feed.get([{name:'orcarouter'}]);
 assert.equal(r.newModels[0].model,'stealth/union-alpha-free');
 assert.equal(r.newModels[0].launchedAt,'2026-09-17T00:00:00.000Z');
 assert.equal(r.newModels[0].dateBasis,'availability_announcement_date');
 assert.equal(r.directoryModels.length,0);
 assert.match(r.launchProviders[0].coverageNote,/不是全站/);
});
test('Orca filters old and future dates and fails closed on changed content',async()=>{
 for(const date of ['1 September 2026','18 September 2026']){
 const r=await createLaunchFeed({now:()=>T,fetchJSON:async()=>html(date)}).get([{name:'orcarouter'}]);assert.deepEqual(r.newModels,[]);
 }
 assert.throws(()=>FEEDS.orcarouter.parseText('<html>unrelated</html>',T),/公告结构/);
 assert.throws(()=>FEEDS.orcarouter.parseText(html('31 February 2026'),T),/公告结构/);
});
test('Orca captured official page produces the confirmed model and date',()=>{
 const page=fs.readFileSync(require('node:path').join(__dirname,'tests','fixtures','official-pages','.tmp-orca-union-alpha-leak.html'),'utf8');
 assert.deepEqual(FEEDS.orcarouter.parseText(page,T),[{model:'stealth/union-alpha-free',ts:Date.parse('2026-09-17T00:00:00Z'),datePrecision:'day'}]);
});
