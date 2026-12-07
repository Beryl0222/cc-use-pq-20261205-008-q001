import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// pq-20261205-008-001 端到端验收：
// 1) passage/extract 识别本条通告内共有的路段与有效时段，并列车道各自落范围；
// 2) rewrite 对照“完整写出每个条件”的文案与省略版、换标点版；
// 3) 一处时间后移后，共同范围不变，只有后半句车道2的条件保持；
// 4) verify 对把遗漏方向/车型写成已确认的草稿，给出无法支持它的原话片段；
// 5) 方向交替、后置条件归属不清时保留可核解释与歧义记录。

const node=fileURLToPath(new URL('../src/cli.js',import.meta.url));
const work=mkdtempSync(join(tmpdir(),'road-notice-008-'));
function invoke(name:string,...args:string[]) {
  const result=spawnSync(process.execPath,[node,name,...args],{encoding:'utf8',timeout:18000,maxBuffer:4_000_000});
  assert.equal(result.status,0,result.stderr);
  return JSON.parse(result.stdout);
}
function write(name:string,value:unknown) {
  const path=join(work,name+'.json');
  writeFileSync(path,JSON.stringify(value));
  return path;
}

const lexicon={
  roads:[
    {id:'fir',name:'冷杉隧道',aliases:['冷杉隧道','冷杉口','北岭','NL1'],area:'west',
     directions:[{id:'north',aliases:['北行','往北方向'],lanes:[1,2]},
      {id:'south',aliases:['南行','往南方向'],lanes:[1,2]}]},
  ],
  vehicles:[{id:'car',aliases:['小客车','客车']},{id:'truck',aliases:['货车','重型车']}],
  maxDefaultHours:12,
};
const published='2026-12-05T08:00:00.000Z';
const known='2026-12-05T11:00:00.000Z';
const ELLIPSIS='冷杉隧道北行20:00至22:00，第1车道小客车20:30恢复通行，第2车道仍关闭。';
const FULL='冷杉隧道北行第1车道小客车20:30至22:00恢复通行，冷杉隧道北行第2车道20:00至22:00仍关闭。';
const PUNCT='冷杉隧道北行20:00至22:00：第1车道小客车20:30恢复通行、第2车道仍关闭。';
const SHIFTED='冷杉隧道北行20:00至22:00，第1车道小客车21:00恢复通行，第2车道仍关闭。';
const AMBIG='冷杉隧道北行、南行第1车道恢复小客车通行，20:00至22:00有效。';

try {
  const input=write('input',{lexicon,documents:[
    {id:'notice',channel:'dispatch',kind:'authority',published,offset:480,text:ELLIPSIS},
  ]});
  const ambigInput=write('ambig-input',{lexicon,documents:[
    {id:'ambig',channel:'dispatch',kind:'authority',published,offset:480,text:AMBIG},
  ]});
  const draft=(id:string,text:string)=>({id,channel:'editor',kind:'draft',published:'2026-12-05T12:00:00.000Z',offset:480,text});
  const full=write('full',draft('full',FULL));
  const ellipsis=write('ellipsis',draft('ellipsis',ELLIPSIS));
  const punct=write('punct',draft('punct',PUNCT));
  const shifted=write('shifted',draft('shifted',SHIFTED));
  const badDir=write('bad-dir',draft('bad-dir','冷杉隧道双向第1车道小客车20:30至22:00恢复通行。'));
  const badVeh=write('bad-veh',draft('bad-veh','冷杉隧道北行第1车道所有车型20:30至22:00恢复通行。'));
  const knownFlag=['--known',known];

  // 1. 框架与片段视图
  const passage=invoke('passage','--data',input,'--doc','notice');
  assert.equal(passage.frames.length,1);
  assert.equal(passage.frames[0].road,'fir');
  assert.equal(passage.frames[0].direction,'north');
  assert.equal(passage.frames[0].period.from,'2026-12-05T12:00:00.000Z');
  assert.equal(passage.frames[0].period.to,'2026-12-05T14:00:00.000Z');
  const scopeOf=(unit:any)=>unit.claims.map((c:any)=>c.scope).sort();
  const scopes=passage.units.flatMap(scopeOf).sort();
  assert.deepEqual(scopes,['fir/north/1/car','fir/north/2/*']);
  const lane1Unit=passage.units.find((u:any)=>u.claims.some((c:any)=>c.scope==='fir/north/1/car'))!;
  const lane1Claim=lane1Unit.claims.find((c:any)=>c.scope==='fir/north/1/car')!;
  assert.equal(lane1Claim.state,'open');
  assert.equal(lane1Claim.period.from,'2026-12-05T12:30:00.000Z');
  assert.equal(lane1Claim.period.to,'2026-12-05T14:00:00.000Z');
  const lane2Claim=passage.units.flatMap((u:any)=>u.claims).find((c:any)=>c.scope==='fir/north/2/*')!;
  assert.equal(lane2Claim.state,'closed');
  assert.equal(lane2Claim.period.from,'2026-12-05T12:00:00.000Z');
  assert.equal(lane2Claim.period.to,'2026-12-05T14:00:00.000Z');

  const extracted=invoke('extract','--data',input,'--doc','notice');
  assert.equal(extracted.claims.length,2);
  assert.equal(extracted.issues.length,0);

  // 2. 完整文案 vs 省略版：含义完全相同
  const samePair=invoke('rewrite','--data',input,'--draft',full,'--other',ellipsis);
  assert.equal(samePair.same.length,2);
  assert.equal(samePair.removed.length,0);
  assert.equal(samePair.added.length,0);

  // 3. 换标点（逗号→冒号+顿号）仍等价
  const punctPair=invoke('rewrite','--data',input,'--draft',ellipsis,'--other',punct);
  assert.equal(punctPair.same.length,2);
  assert.equal(punctPair.removed.length,0);
  assert.equal(punctPair.added.length,0);

  // 4. 一处时间后移：只有车道1的时间变化，后半句车道2条件原样保留
  const shiftPair=invoke('rewrite','--data',input,'--draft',ellipsis,'--other',shifted);
  assert.equal(shiftPair.same.length,1);
  assert.equal(shiftPair.same[0].meaning.scope,'fir/north/2/*');
  assert.equal(shiftPair.removed[0].meaning.scope,'fir/north/1/car');
  assert.equal(shiftPair.removed[0].meaning.from,'2026-12-05T12:30:00.000Z');
  assert.equal(shiftPair.added[0].meaning.scope,'fir/north/1/car');
  assert.equal(shiftPair.added[0].meaning.from,'2026-12-05T13:00:00.000Z');
  assert.equal(shiftPair.added[0].meaning.to,'2026-12-05T14:00:00.000Z');

  // 5. 完整写出的待发稿可发布
  const good=invoke('verify','--data',input,'--draft',full,...knownFlag);
  assert.equal(good.release,'allowed');
  assert.equal(good.findings.length,0);

  // 6. 草稿补写遗漏方向（双向）：南行单元被拦下，并指回“北行”原话
  const dirReport=invoke('verify','--data',input,'--draft',badDir,...knownFlag,'--full');
  assert.equal(dirReport.release,'needs-review');
  const south=dirReport.findings.find((f:any)=>f.scope?.direction==='south');
  assert.ok(south,'应有南行疑点');
  const dirLimit=south.limits?.find((l:any)=>l.slot==='direction');
  assert.ok(dirLimit,'应有方向归因');
  assert.equal(dirLimit.wording.text,'北行');
  assert.match(dirLimit.claim,/^notice:/);
  assert.ok(south.evidence.includes(dirLimit.claim));
  const trace=invoke('explain','--data',input,'--claim',dirLimit.claim);
  assert.equal(trace.claim.scope.direction,'north');

  // 7. 草稿把车道1写成所有车型：货车单元被拦下，并指回“小客车”原话
  const vehReport=invoke('verify','--data',input,'--draft',badVeh,...knownFlag,'--full');
  assert.equal(vehReport.release,'needs-review');
  const truck=vehReport.findings.find((f:any)=>f.scope?.lane===1&&f.scope?.vehicle==='truck');
  assert.ok(truck,'应有车道1货车疑点');
  const vehLimit=truck.limits?.find((l:any)=>l.slot==='vehicle');
  assert.ok(vehLimit,'应有车型归因');
  assert.equal(vehLimit.wording.text,'小客车');
  assert.equal(vehLimit.claim,'notice:1:fir/north/1/car');
  assert.match(truck.reason,/小客车/);

  // 8. 方向交替 + 后置条件归属不清：保留两个方向的可核声明与歧义记录
  const ambig=invoke('extract','--data',ambigInput,'--doc','ambig');
  assert.ok(ambig.issues.some((i:any)=>i.reason==='direction-ambiguous'
    && (i.spans??[]).some((s:any)=>s.text.includes('20:00至22:00'))));
  assert.deepEqual(ambig.claims.map((c:any)=>c.scope.direction).sort(),['north','south']);

  console.log(JSON.stringify({
    省略版声明:passage.units.flatMap((u:any)=>u.claims).length,
    完整版对照:'same=2,delta=0',
    换标点:'等价',
    时间后移:{变化:'fir/north/1/car 12:30->13:00Z', 保留:'fir/north/2/* 12:00-14:00Z closed'},
    完整稿发布:good.release,
    扩方向归因:dirLimit.wording.text,
    扩车型归因:vehLimit.wording.text,
    方向歧义保留:ambig.claims.length+' claims + direction-ambiguous(含后置条件原句)',
  },null,2));
} finally {
  rmSync(work,{recursive:true,force:true});
}
