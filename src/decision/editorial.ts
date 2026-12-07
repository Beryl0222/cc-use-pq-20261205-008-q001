import type { Corpus,Document } from '../contract/corpus.js';
import { extract,type Claim,type ExtractionIssue } from '../meaning/extract.js';
import { expandScope,Ledger,type Cell,type Outcome,type Slice,cellId } from './timeline.js';
import { intersect } from '../meaning/time.js';
import { order,requireInput,type Span } from '../text/spans.js';

export type Finding='contradicted'|'ambiguous'|'unverified'|'planned'|'quoted'|'needs-scope';

export interface GapLimit {
  slot:'direction'|'vehicle'|'lane';
  requested:string;
  supported:string;
  claim:string;
  /** 无法支持草稿该槽位的那部分原话（整条声明原句） */
  source:Span;
  /** 原话中真正限定该槽位的词语片段，如“北行”“小客车” */
  wording:Span|null;
  message:string;
}

export interface FindingDetail {
  kind:Finding;
  claim:string|null;
  interval:{from:string;to:string}|null;
  scope:Cell|null;
  source:Span;
  evidence:string[];
  reason:string;
  /** 草稿补写了原话没有的方向/车型时，逐条列出可回查的原话依据 */
  limits?:GapLimit[];
}

export interface Publication {
  draft:string;
  knownAt:string;
  release:'allowed'|'needs-review';
  findings:FindingDetail[];
  checks:{claim:Claim;cells:number;confirmed:number;failed:number}[];
  extracted:number;
}

export function index(corpus:Corpus) {
  const extracted=corpus.documents.map(doc=>extract(doc,corpus.lexicon));
  const claims=extracted.flatMap(item=>item.claims);
  const issues=extracted.flatMap(item=>item.issues);
  return {extracted,claims,issues,ledger:new Ledger(corpus.lexicon,corpus.documents,claims)};
}

function kindFor(expected:Claim['state'],actual:Outcome):Finding|null {
  if(actual===expected) return null;
  return actual==='conflict'?'ambiguous':actual==='unknown'?'unverified':'contradicted';
}

function sourceIssue(item:ExtractionIssue):FindingDetail {
  return {kind:'needs-scope',claim:null,interval:null,scope:null,source:item.text,reason:item.reason,evidence:item.alternatives};
}

function note(claim:Claim):FindingDetail {
  return {kind:claim.modality==='planned'?'planned':claim.modality==='quoted'?'quoted':'unverified',claim:claim.id,
    interval:{from:claim.period.from,to:claim.period.to},scope:null,source:claim.statement,evidence:[],
    reason:'句子不是能立即发布的通行事实'};
}

function explain(finding:Finding,slice:Slice) {
  if(finding==='contradicted') return slice.status==='open'?'证据显示该范围开放，而稿件写成封闭':'证据显示该范围关闭，而稿件写成开放';
  if(finding==='ambiguous') return '同一范围和时段有相反说法，需要人工核对';
  if(slice.reason==='single-witness') return '只有一份独立现场观察';
  if(slice.provisional.length) return '该范围只有转述、计划或待证内容';
  return '该范围和时段缺少可确认的证据';
}

function aliasOf(dictionary:Ledger['dictionary'],kind:'road'|'direction'|'vehicle',roadId:string|undefined,id:string):string {
  if(kind==='vehicle') return dictionary.vehicles.find(v=>v.id===id)?.aliases[0]??id;
  const road=dictionary.roads.find(r=>r.id===roadId);
  if(kind==='road') return road?.name??id;
  return road?.directions.find(d=>d.id===id)?.aliases[0]??id;
}

/**
 * 草稿把原话省略掉的方向/车型写成已确认、而该原子单元没有任何证据时，
 * 在同道路（必要时同车道）的已见声明里寻找更窄的原话范围，
 * 把限制它的声明 id 与原句片段带回核对结果。
 */
function gapLimits(ledger:Ledger,cell:Cell,interval:{from:string;to:string},knownAt:string):GapLimit[] {
  const dictionary=ledger.dictionary;
  const visible=[...ledger.byClaim.values()].filter(claim=>{
    const published=ledger.evidence(claim.id).source.published;
    return published<=knownAt && claim.scope.road===cell.road && intersect(claim.period,interval);
  });
  const coversLane=(claim:Claim)=>claim.scope.lanes===null||claim.scope.lanes.includes(cell.lane);
  const limits:GapLimit[]=[];
  const directionCovered=visible.some(c=>c.scope.direction===cell.direction&&coversLane(c));
  if(!directionCovered) {
    const other=visible.filter(c=>c.scope.direction!==cell.direction).sort((a,b)=>order(a.id,b.id))[0];
    if(other) {
      const wording=other.scopeEvidence.find(s=>{
        const dir=dictionary.roads.find(r=>r.id===other.scope.road)?.directions.find(d=>d.id===other.scope.direction);
        return dir?.aliases.some(alias=>s.text.includes(alias))??false;
      })??null;
      const supported=aliasOf(dictionary,'direction',cell.road,other.scope.direction);
      const requested=aliasOf(dictionary,'direction',cell.road,cell.direction);
      const surface=wording?.text??supported;
      limits.push({slot:'direction',requested:cell.direction,supported:other.scope.direction,claim:other.id,
        source:other.statement,wording,message:`原话只写明${surface}方向，无法支持稿件的${requested}方向`});
    }
  }
  const vehicleCovered=visible.some(c=>c.scope.direction===cell.direction&&coversLane(c)
    && (c.scope.vehicles===null||c.scope.vehicles.includes(cell.vehicle)));
  if(!vehicleCovered) {
    const restricted=visible.filter(c=>c.scope.direction===cell.direction&&coversLane(c)
      && c.scope.vehicles!==null&&!c.scope.vehicles.includes(cell.vehicle))
      .sort((a,b)=>order(a.id,b.id))[0];
    if(restricted) {
      const supportedIds=restricted.scope.vehicles!;
      const wording=restricted.scopeEvidence.find(s=>supportedIds.some(id=>
        dictionary.vehicles.find(v=>v.id===id)?.aliases.some(alias=>s.text.includes(alias))))??null;
      const supported=supportedIds.map(id=>aliasOf(dictionary,'vehicle',undefined,id)).join('、');
      const requested=aliasOf(dictionary,'vehicle',undefined,cell.vehicle);
      const surface=wording?.text??supported;
      limits.push({slot:'vehicle',requested:cell.vehicle,supported:supportedIds.join('+'),claim:restricted.id,
        source:restricted.statement,wording,message:`同车道原话仅写明${surface}，无法支持稿件的${requested}`});
    }
  }
  return limits;
}

export function review(ledger:Ledger,draft:Document,knownAt:string):Publication {
  const reading=extract(draft,ledger.dictionary);
  const findings=reading.issues.map(sourceIssue);
  const checks:Publication['checks']=[];
  for(const claim of reading.claims) {
    const cells=expandScope(claim.scope,ledger.dictionary);
    if(claim.modality!=='asserted') {
      findings.push(note(claim));
      checks.push({claim,cells:cells.length,confirmed:0,failed:cells.length});
      continue;
    }
    let confirmed=0,failed=0;
    for(const cell of cells) {
      const timeline=ledger.slices(cell,claim.period,knownAt);
      let all=true;
      for(const slice of timeline) {
        const kind=kindFor(claim.state,slice.status);
        if(kind===null) continue;
        all=false;
        const evidence=[...new Set([...slice.supporting,...slice.opposing,...slice.provisional])].sort(order);
        let reason=explain(kind,slice);
        let limits:GapLimit[]|undefined;
        // 完全没有证据的原子单元：若原话在相邻槽位上给出了更窄范围，指出无法支持的原句。
        if(kind==='unverified' && evidence.length===0) {
          limits=gapLimits(ledger,cell,slice,knownAt);
          if(limits.length) {
            evidence.push(...limits.map(row=>row.claim));
            reason+='；'+limits.map(row=>row.message).join('；');
          }
        }
        findings.push({kind,claim:claim.id,interval:{from:slice.from,to:slice.to},scope:cell,
          source:claim.statement,evidence:[...new Set(evidence)].sort(order),reason,
          ...(limits?.length?{limits}:{})});
      }
      if(all) confirmed++;
      else failed++;
    }
    checks.push({claim,cells:cells.length,confirmed,failed});
    requireInput(findings.length<=16000,'review','疑点过多，请按道路或日期拆分文稿后核查');
  }
  if(!reading.claims.length && !reading.issues.length) {
    findings.push({kind:'unverified',claim:null,interval:null,scope:null,
      source:{start:0,end:draft.text.length,text:draft.text},evidence:[],reason:'未提取到可核对的道路通行断言'});
  }
  return {draft:draft.id,knownAt,release:findings.length?'needs-review':'allowed',
    findings,checks,extracted:reading.claims.length};
}

export function distinctFindingSummary(report:Publication) {
  const grouped=new Map<string,{kind:Finding;reason:string;claims:Set<string>;evidence:Set<string>;cells:Set<string>;source:Span;limits:GapLimit[]}>();
  for(const note of report.findings) {
    const key=[note.source.start,note.source.end,note.kind,note.reason].join('/');
    const group=grouped.get(key)??{kind:note.kind,reason:note.reason,claims:new Set(),evidence:new Set(),
      cells:new Set(),source:note.source,limits:[]};
    if(note.claim) group.claims.add(note.claim);
    if(note.scope) group.cells.add(cellId(note.scope));
    note.evidence.forEach(value=>group.evidence.add(value));
    for(const limit of note.limits??[]) {
      if(!group.limits.some(row=>row.slot===limit.slot&&row.requested===limit.requested&&row.claim===limit.claim)) {
        group.limits.push(limit);
      }
    }
    grouped.set(key,group);
  }
  return {draft:report.draft,release:report.release,findings:[...grouped.values()].map(note=>({
    ...note,claims:[...note.claims].sort(order),evidence:[...note.evidence].sort(order),cells:[...note.cells].sort(order),
    ...(note.limits.length?{limits:note.limits}:{}),
  })),confirmed:report.checks.reduce((acc,row)=>acc+row.confirmed,0)};
}

export function compareDrafts(ledger:Ledger,left:Document,right:Document,knownAt:string) {
  const before=review(ledger,left,knownAt);
  const after=review(ledger,right,knownAt);
  const byKind=(report:Publication)=>report.findings.reduce((acc,row)=>{
    acc[row.kind]=(acc[row.kind]??0)+1;
    return acc;
  },{} as Partial<Record<Finding,number>>);
  const rows=after.findings.map(note=>({kind:note.kind,source:note.source,
    persists:before.findings.some(old=>old.kind===note.kind && old.reason===note.reason
      && (old.scope&&note.scope?cellId(old.scope)===cellId(note.scope):old.scope===note.scope))}));
  return {knownAt,before:{draft:before.draft,release:before.release,findings:byKind(before)},
    after:{draft:after.draft,release:after.release,findings:byKind(after)},rows};
}
