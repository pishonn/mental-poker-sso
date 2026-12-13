// Browser clients for the optional sample, also used for a separate live-play check.
// They interact with the ordinary lobby, wallet, table and betting controls.
import { createRequire } from 'node:module';
import { writeFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
const {chromium,expect:base} = createRequire(new URL('../frontend-next/package.json',import.meta.url))('@playwright/test');
const expect=base.configure({timeout:90000});
const live=process.argv.includes('--play');
const url='http://localhost:5173/';
const out=live?'evidence/live':'.runtime';
const browser=await chromium.launch();
const button=(page,key)=>page.locator('[data-action="'+key+'"]');
const shot=async (page,name)=>{if(live)await page.screenshot({path:out+'/'+name+'.png',animations:'disabled',fullPage:true})};
const seats=[];
try {
  await mkdir(out,{recursive:true});
  for(let i=0;i<3;i++){
    const context=await browser.newContext({locale:'ko-KR',viewport:{width:1280,height:960}});
    const page=await context.newPage();
    page.setDefaultTimeout(60000);
    page.on('response',r=>{
      const path=new URL(r.url()).pathname;
      if(r.status()>=400 && path.startsWith('/v1/')) console.warn('Local HTTP',path,r.status());
    });
    await page.goto(url);
    const selector=page.getByLabel('테스트 계정',{exact:true});
    await expect(selector.locator('option')).toHaveCount(3);
    if(i===0)await shot(page,'01-lobby');
    await selector.selectOption({index:i});
    const wallet=await selector.inputValue();
    await button(page,'use-dev-account').click();
    await page.getByLabel('최대 베팅액',{exact:true}).fill(live?'0.009':'0.001');
    await button(page,'deposit-collateral').click();
    await expect(button(page,'join')).toBeEnabled();
    if(i===0)await shot(page,'02-fund');
    seats.push({page,wallet,retries:0,lastRetry:0});
  }
  assert.equal(new Set(seats.map(s=>s.wallet)).size,3);
  await Promise.all(seats.map(({page})=>button(page,'join').click()));
  await Promise.all(seats.map(({page})=>expect(page.getByRole('button',{name:'매칭 승인'})).toBeVisible()));
  await shot(seats[0].page,'03-offer');
  await Promise.all(seats.map(({page})=>page.getByRole('button',{name:'매칭 승인'}).click()));
  await Promise.all(seats.map(({page})=>expect(page).toHaveURL(/#\/match\/31337\/0x[a-f0-9]{64}$/i)));
  const match=seats[0].page.url().split('/').pop();
  assert(seats.every(s=>s.page.url().endsWith(match)));
  console.log('세 참가자의 매칭 승인 완료');
  const end=Date.now()+12*60_000;
  const choices=[];
  while(Date.now()<end){
    if(await seats[0].page.getByRole('link',{name:'내 경기 저장',exact:true}).isVisible())break;
    for(const seat of seats){
      const {page}=seat;
      if(Date.now()-seat.lastRetry>6000 && await button(page,'retry').isVisible() && await button(page,'retry').isEnabled()){
        assert(++seat.retries<=6,'Automatic step stalled');
        await button(page,'retry').click({timeout:2000});
        seat.lastRetry=Date.now();
        console.log('자동 진행 재시도',seat.retries);
      }
      const type=live && !choices.length?'bet':await button(page,'call').isVisible()?'call':'check';
      const chosen=button(page,type);
      if(!(await chosen.isVisible()) || !(await chosen.isEnabled()))continue;
      if(!choices.length){
        await shot(page,'04-preflop');
        if(live){
          const panel=page.locator('.raise-foldout');
          if(await panel.getAttribute('open')===null)await panel.locator('summary').click();
          await page.getByLabel('베팅 금액 (ETH)',{exact:true}).fill('0.001');
        }
      }
      if(choices.length===3)await shot(page,'05-flop');
      await chosen.click();
      choices.push(type);
      await chosen.waitFor({state:'hidden',timeout:45000});
      console.log('베팅 순서',choices.length,type);
      break;
    }
    await pause(400);
  }
  assert(choices.length===12 && (!live || choices.join(',').startsWith('bet,call,call,')),'Incomplete betting');
  const {page,wallet}=seats[0];
  const link=page.getByRole('link',{name:'내 경기 저장',exact:true});
  await expect(link).toBeVisible();
  const save=await link.getAttribute('href');
  const params=new URL(save).searchParams;
  assert.equal(params.get('match'),match);
  assert.equal(params.get('wallet').toLowerCase(),wallet.toLowerCase());
  const table=params.get('table');
  assert.match(table,/^0x[a-f0-9]{40}$/i);
  await shot(page,'06-result');
  await writeFile(out+'/game.json', JSON.stringify({match,table,wallet}));
  console.log('정산 완료',match);
} catch(err){
  for(const {page} of seats) console.error((await page.locator('.prep-panel,.dock-status,.msg,[role=alert]').allTextContents().catch(()=>[])).join(' ').slice(0,200));
  console.error(err.name,err.message.split('\n')[0].slice(0,220));
  process.exitCode=1;
} finally {await browser.close()}
