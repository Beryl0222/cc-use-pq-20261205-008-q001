import assert from 'node:assert/strict';
import { test } from 'node:test';
import { corpus } from '../src/contract/corpus.js';
import { extract } from '../src/meaning/extract.js';
import { scopeKey } from '../src/meaning/scope.js';
import { compareWording,validReferences } from '../src/analysis/wording.js';
import { index,review,distinctFindingSummary } from '../src/decision/editorial.js';
import { dictionary,doc,draft,later,noon,start,end } from './sample.js';

// pq-20261205-008-001：通告头共有路段/时段、并列车道各自例外、省略版与完整版对照、
// 标点互换与单处时间后移、方向交替的后置条件歧义、草稿扩范围时的原话归因。

const SHIFT_START='2026-12-05T13:00:00.000Z';

const ELLIPSIS='冷杉隧道北行20:00至22:00，第1车道小客车20:30恢复通行，第2车道仍关闭。';
const FULL='冷杉隧道北行第1车道小客车20:30至22:00恢复通行，冷杉隧道北行第2车道20:00至22:00仍关闭。';
const PUNCT_COLON_DUNHAO='冷杉隧道北行20:00至22:00：第1车道小客车20:30恢复通行、第2车道仍关闭。';
const PROMPT_WORD_ORDER='冷杉隧道北行：一号车道恢复小客车通行、二号车道仍关闭。';
const COMMA_VARIANT='冷杉隧道北行，一号车道恢复小客车通行，二号车道仍关闭。';
const SHIFTED=ELLIPSIS.replace('20:30','21:00');

function keyed(text:string,id='case') {
  const read=extract(doc(id,text),dictionary);
  const map=new Map(read.claims.map(claim=>[scopeKey(claim.scope),claim]));
  return {read,map};
}

test('008 省略版：头部分享路段与时段，两个车道状态各自落范围且车型不跨句泄漏',()=>{
  const {read,map}=keyed(ELLIPSIS,'ellipsis');
  assert.equal(read.issues.length,0);
  assert.equal(read.claims.length,2);
  const lane1=map.get('fir/north/1/car')!;
  const lane2=map.get('fir/north/2/*')!;
  assert.ok(lane1,'一号车道小客车开放声明应存在');
  assert.ok(lane2,'二号车道关闭声明应存在');
  assert.equal(lane1.state,'open');
  assert.equal(lane2.state,'closed');
  assert.deepEqual(lane1.scope.lanes,[1]);
  assert.deepEqual(lane1.scope.vehicles,['car']);
  // 关键规则：前一分句的“小客车”不得收窄后一句“二号车道仍关闭”
  assert.deepEqual(lane2.scope.lanes,[2]);
  assert.equal(lane2.scope.vehicles,null);
  // 共同时间：车道1 用自己的 20:30 覆盖共享区间起点，右端仍取框架 22:00；
  // 车道2 没有本地时间，完整继承框架 20:00–22:00。
  assert.equal(lane1.period.from,start);
  assert.equal(lane1.period.to,end);
  assert.equal(lane2.period.from,noon);
  assert.equal(lane2.period.to,end);
  assert.ok(lane2.scopeEvidence.some(item=>item.text==='北行'),'框架方向词应作为车道2证据');
  assert.ok(lane1.period.evidence.some(item=>item.text==='20:00')&&lane1.period.evidence.some(item=>item.text==='22:00'));
  assert.ok(read.claims.every(claim=>validReferences(doc('ellipsis',ELLIPSIS),claim)));
});

test('008 完整写出每个条件的文案与省略版提取出相同含义',()=>{
  const full=draft(FULL,'full-008');
  const ellipsis=draft(ELLIPSIS,'ellipsis-008');
  const delta=compareWording(full,ellipsis,dictionary);
  assert.equal(delta.same.length,2);
  assert.deepEqual(delta.removed,[]);
  assert.deepEqual(delta.added,[]);
  const keys=delta.same.map(row=>row.meaning.scope).sort();
  assert.deepEqual(keys,['fir/north/1/car','fir/north/2/*']);
  const byScope=new Map(delta.same.map(row=>[row.meaning.scope,row.meaning]));
  assert.equal(byScope.get('fir/north/1/car')!.from,start);
  assert.equal(byScope.get('fir/north/1/car')!.to,end);
  assert.equal(byScope.get('fir/north/2/*')!.from,noon);
  assert.equal(byScope.get('fir/north/2/*')!.to,end);
});

test('008 换成冒号加顿号标点后共同范围不变',()=>{
  const a=compareWording(draft(ELLIPSIS,'comma'),draft(PUNCT_COLON_DUNHAO,'colon-dun'),dictionary);
  assert.equal(a.same.length,2);
  assert.deepEqual(a.removed,[]);
  assert.deepEqual(a.added,[]);
  const {read}=keyed(PUNCT_COLON_DUNHAO,'punct');
  assert.equal(read.claims.length,2);
  assert.deepEqual(read.claims.map(c=>[scopeKey(c.scope),c.state]).sort(),
    [['fir/north/1/car','open'],['fir/north/2/*','closed']]);
  assert.ok(read.claims.every(claim=>validReferences(doc('punct',PUNCT_COLON_DUNHAO),claim)));
});

test('008 把一处恢复时间后移只改对应分句，后半句车道2条件保持',()=>{
  const delta=compareWording(draft(ELLIPSIS,'base'),draft(SHIFTED,'shifted'),dictionary);
  assert.equal(delta.same.length,1);
  assert.equal(delta.same[0]!.meaning.scope,'fir/north/2/*');
  assert.equal(delta.same[0]!.meaning.from,noon);
  assert.equal(delta.same[0]!.meaning.to,end);
  assert.equal(delta.removed.length,1);
  assert.equal(delta.removed[0]!.meaning.scope,'fir/north/1/car');
  assert.equal(delta.removed[0]!.meaning.from,start);
  assert.equal(delta.added.length,1);
  assert.equal(delta.added[0]!.meaning.scope,'fir/north/1/car');
  assert.equal(delta.added[0]!.meaning.from,SHIFT_START);
  assert.equal(delta.added[0]!.meaning.to,end);
});

test('008 题目原词序“恢复小客车通行/仍关闭”与不同标点都能识别并保留原位置',()=>{
  const {read,map}=keyed(PROMPT_WORD_ORDER,'prompt');
  assert.equal(read.issues.length,0);
  assert.equal(read.claims.length,2);
  const open=map.get('fir/north/1/car')!;
  const closed=map.get('fir/north/2/*')!;
  assert.equal(open.trigger.text,'恢复小客车通行');
  assert.equal(closed.trigger.text,'仍关闭');
  assert.equal(open.statement.text,'一号车道恢复小客车通行');
  assert.equal(closed.statement.text,'二号车道仍关闭');
  assert.deepEqual(open.scope.vehicles,['car']);
  assert.equal(closed.scope.vehicles,null);
  assert.ok(validReferences(doc('prompt',PROMPT_WORD_ORDER),open));
  assert.ok(validReferences(doc('prompt',PROMPT_WORD_ORDER),closed));
  const alt=keyed(COMMA_VARIANT,'comma-variant');
  assert.equal(alt.read.claims.length,2);
  assert.deepEqual(alt.read.claims.map(c=>[scopeKey(c.scope),c.state]).sort(),
    [['fir/north/1/car','open'],['fir/north/2/*','closed']]);
});

test('008 两方向共用语句且后置条件归属不清时保留每方向可核解释并登记歧义',()=>{
  const ambiguous='冷杉隧道北行、南行第1车道恢复小客车通行，20:00至22:00有效。';
  const {read}=keyed(ambiguous,'ambig');
  const issue=read.issues.find(row=>row.reason==='direction-ambiguous')!;
  assert.ok(issue,'应登记方向归属歧义');
  assert.deepEqual(issue.alternatives,['north','south']);
  assert.ok(issue.spans?.some(span=>span.text.includes('20:00至22:00')),'应附带回后置条件原句');
  assert.deepEqual(read.claims.map(c=>[c.scope.direction,c.scope.lanes,c.scope.vehicles,c.state]).sort(),
    [['north',[1],['car'],'open'],['south',[1],['car'],'open']]);

  // 没有后置条件的纯多方向句仍按原语义交人工，不凭空生成声明（回归既有约定）。
  const plain=keyed('冷杉隧道北行南行第1车道允许通行。','plain-dir');
  assert.equal(plain.read.issues[0]!.reason,'direction-ambiguous');
  assert.equal(plain.read.claims.length,0);

  // 歧义句与不依赖歧义的车道2关闭句同文时，车道2部分仍可独立确认。
  const combined=ambiguous+'冷杉隧道北行第2车道20:00至22:00仍关闭。';
  const combinedRead=extract(doc('combined',combined),dictionary);
  const lane2=combinedRead.claims.find(c=>scopeKey(c.scope)==='fir/north/2/*')!;
  assert.ok(lane2,'不依赖方向歧义的后半句应保留为可核声明');
  const combinedCorpus=corpus({lexicon:dictionary,documents:[doc('combined',combined)]});
  const {ledger}=index(combinedCorpus);
  const confirming=draft('冷杉隧道北行第2车道20:00至22:00仍关闭。','confirm-lane2');
  const report=review(ledger,confirming,later);
  assert.equal(report.release,'allowed');
});

test('008 草稿把省略的方向/车型写成已确认时，verify 指出无法支持它的原话部分',()=>{
  const noticeCorpus=corpus({lexicon:dictionary,documents:[doc('notice008',ELLIPSIS)]});
  const {ledger}=index(noticeCorpus);

  const good=review(ledger,draft(FULL,'good008'),later);
  assert.equal(good.release,'allowed');
  assert.equal(good.findings.length,0);

  const badDirection=draft('冷杉隧道双向第1车道小客车20:30至22:00恢复通行。','bad-dir008');
  const dirReport=review(ledger,badDirection,later);
  assert.equal(dirReport.release,'needs-review');
  const southFinding=dirReport.findings.find(f=>f.scope?.direction==='south')!;
  assert.ok(southFinding,'南行原子单元应有疑点');
  const dirLimit=southFinding.limits?.find(l=>l.slot==='direction')!;
  assert.ok(dirLimit,'应带方向归因');
  assert.equal(dirLimit.requested,'south');
  assert.equal(dirLimit.wording?.text,'北行');
  assert.ok(dirLimit.claim.startsWith('notice008:'));
  assert.equal(ledger.evidence(dirLimit.claim).claim.scope.direction,'north');
  assert.ok(southFinding.evidence.includes(dirLimit.claim));

  const badVehicle=draft('冷杉隧道北行第1车道所有车型20:30至22:00恢复通行。','bad-veh008');
  const vehReport=review(ledger,badVehicle,later);
  assert.equal(vehReport.release,'needs-review');
  const truckFinding=vehReport.findings.find(f=>f.scope?.lane===1&&f.scope.vehicle==='truck')!;
  const vehLimit=truckFinding.limits?.find(l=>l.slot==='vehicle')!;
  assert.equal(vehLimit.requested,'truck');
  assert.equal(vehLimit.wording?.text,'小客车');
  assert.equal(vehLimit.claim,'notice008:1:fir/north/1/car');
  assert.ok(truckFinding.reason.includes('小客车'));
  // 聚合视图同样保留归因
  const summary=distinctFindingSummary(vehReport);
  const grouped=summary.findings.find(f=>f.cells.includes('fir/north/1/truck'))??summary.findings[0]!;
  assert.ok(grouped.limits?.some(l=>l.slot==='vehicle'&&l.wording?.text==='小客车'));
});
