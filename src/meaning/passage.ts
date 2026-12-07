import type { Document,Lexicon } from '../contract/corpus.js';
import { clauses,normalize,span,type Clause,type Normalized,type Span } from '../text/spans.js';
import { findTriggers,type TriggerMark } from './triggers.js';
import { chooseRoad,hits,type FrameSlot } from './scope.js';
import { parseClocks,readTimeFrame,type TimeFrame } from './time.js';

/**
 * 一条通告的结构规划：
 * - 开头的 setting 短句（“冷杉隧道北行20:00至22:00”）或首个并列片段前的冒号前缀
 *   构成共有框架 FrameSlot（路段/方向/共享时段，以及框架明说的车型/车道）；
 * - 顿号“、”并列的多个状态项被切成独立 PlannedUnit，各自保留车道、车型、本地时间；
 * - 触发器之后或紧邻的无触发词条件句记为 PostCondition，用于方向交替歧义的保守处理。
 * 规划只做结构切分，范围/时间的最终解析仍由 scope/time 层完成。
 */

export interface PostCondition {
  clauseIndex:number;
  from:number;
  to:number;
  span:Span;
  text:string;
  clocks:number;
  kind:'time'|'condition';
}

export interface PlannedUnit {
  seq:number;
  clauseIndex:number;
  paragraph:number;
  part:Clause;
  marks:TriggerMark[];
  frame:FrameSlot|null;
  frameTime:TimeFrame|null;
  carved:boolean;
  post:PostCondition|null;
}

export interface PlannedFrame {
  clauseIndex:number;
  paragraph:number;
  kind:'clause'|'prefix';
  source:Span;
  slot:FrameSlot;
  time:TimeFrame|null;
}

export interface PassagePlan {
  normal:Normalized;
  clauses:Clause[];
  frames:PlannedFrame[];
  units:PlannedUnit[];
  orphanClauses:Clause[];
}

const conditionWords=/时间|时段|有效期?|有效|起算|起止|截至|直到|为准|另行|通知|待定|待确认|待核|不确定|调整|改晚|延后|推迟|顺延|具体|现场/u;

/** 用归一化文档的绝对区间构造裁剪后的子句，偏移始终与 doc.text 对齐。 */
function subClause(normal:Normalized,origin:Clause,start:number,end:number):Clause {
  let a=Math.max(origin.from,start),b=Math.min(normal.text.length,end);
  while(a<b && /\s/u.test(normal.text[a]??'')) a++;
  while(b>a && /\s/u.test(normal.text[b-1]??'')) b--;
  return {index:origin.index,from:a,to:b,paragraph:origin.paragraph,span:span(normal,a,b),text:normal.text.slice(a,b)};
}

function laneMatchSpans(text:string,base:number,doc:Normalized):Span[] {
  const pattern=/(?:第\s*)?([0-9]{1,2}|[一二三四五六七八九十])(?:\s*(?:号|条))?\s*车道/gu;
  return [...text.matchAll(pattern)].map(m=>span(doc,base+m.index!,base+m.index!+m[0].length));
}

function buildFrame(normal:Normalized,source:Clause,doc:Document,lexicon:Lexicon,
  kind:PlannedFrame['kind']):PlannedFrame|null {
  const context={area:doc.area,roadHint:doc.roadHint};
  const roadHits=hits(source.text,lexicon.roads.map(value=>({value,aliases:value.aliases})));
  const roadChoices=chooseRoad(roadHits,context);
  // 地名歧义无法收敛时不伪造框架；该片段自身的范围解析会产出歧义问题。
  const road=roadChoices.length===1?roadChoices[0]:null;
  const directionHits=road
    ? hits(source.text,road.directions.map(value=>({value,aliases:value.aliases})))
    : [];
  const directions=[...new Map(directionHits.map(hit=>[hit.value.id,hit.value])).values()]
    .sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const vehicleHits=hits(source.text,lexicon.vehicles.map(value=>({value,aliases:value.aliases})));
  const vehicles=vehicleHits.length?[...new Set(vehicleHits.map(row=>row.value.id))].sort((a,b)=>a<b?-1:a>b?1:0):null;
  const laneNumbers=(text:string)=>{
    const digits:Record<string,number>={一:1,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
    return [...text.matchAll(/(?:第\s*)?([0-9]{1,2}|[一二三四五六七八九十])(?:\s*(?:号|条))?\s*车道/gu)]
      .map(m=>digits[m[1]!]??Number(m[1]));
  };
  const lanesFound=laneNumbers(source.text);
  const laneList=lanesFound.length?[...new Set(lanesFound)].sort((a,b)=>a-b):null;
  const evidence:Span[]=[
    ...roadHits.map(hit=>span(normal,source.from+hit.from,source.from+hit.to)),
    ...directionHits.map(hit=>span(normal,source.from+hit.from,source.from+hit.to)),
    ...vehicleHits.map(hit=>span(normal,source.from+hit.from,source.from+hit.to)),
    ...laneMatchSpans(source.text,source.from,normal),
  ];
  if(!road && directions.length===0) return null;
  const slot:FrameSlot={
    road,
    direction:directions.length===1?directions[0]:null,
    directions,
    lanes:laneList,
    vehicles,
    evidence:[...new Map(evidence.map(item=>[item.start+':'+item.end,item])).values()].sort((a,b)=>a.start-b.start),
  };
  const time=readTimeFrame(normal,source,doc,lexicon.maxDefaultHours);
  return {clauseIndex:source.index,paragraph:source.paragraph,kind,source:source.span,slot,time};
}

/** 找首个触发词之前、不属于时钟内部的冒号（“框架：正文”的分界）。 */
function frameColon(text:string,firstMarkFrom:number):number {
  const clockRanges=parseClocks(text).map(clock=>[clock.from,clock.to] as const);
  const candidates:number[]=[];
  for(let i=0;i<Math.min(firstMarkFrom,text.length);i++) {
    if(text[i]!==':') continue;
    if(clockRanges.some(([from,to])=>i>=from&&i<to)) continue;
    candidates.push(i);
  }
  return candidates.length?candidates.at(-1)!:-1;
}

interface DunhaoItem { start:number; end:number }

function splitDunhao(text:string):DunhaoItem[] {
  const cuts:number[]=[-1];
  for(const match of text.matchAll(/、/gu)) cuts.push(match.index!);
  cuts.push(text.length);
  const items:DunhaoItem[]=[];
  for(let i=0;i<cuts.length-1;i++) {
    const start=cuts[i]!+1,end=cuts[i+1]!;
    let a=start,b=end;
    while(a<b&&/\s/u.test(text[a]??'')) a++;
    while(b>a&&/\s/u.test(text[b-1]??'')) b--;
    if(b>a) items.push({start:a,end:b});
  }
  return items;
}

function modifierLike(text:string):boolean {
  return parseClocks(text).length>0 || conditionWords.test(text);
}

function tailPost(normal:Normalized,part:Clause):PostCondition|null {
  const marks=findTriggers(part.text);
  if(!marks.length) return null;
  const last=marks.at(-1)!;
  const tail=part.text.slice(last.to);
  if(!tail.trim() || !modifierLike(tail)) return null;
  let a=part.from+last.to,b=part.to;
  while(a<b&&/\s/u.test(normal.text[a]??'')) a++;
  while(b>a&&/\s/u.test(normal.text[b-1]??'')) b--;
  if(b<=a) return null;
  return {clauseIndex:part.index,from:a,to:b,span:span(normal,a,b),text:normal.text.slice(a,b),
    clocks:parseClocks(tail).length,kind:parseClocks(tail).length?'time':'condition'};
}

export function planPassage(doc:Document,lexicon:Lexicon):PassagePlan {
  const normal=normalize(doc.text);
  const parts=clauses(normal);
  const frames:PlannedFrame[]=[];
  const units:PlannedUnit[]=[];
  const orphanClauses:Clause[]=[];
  const frameByParagraph=new Map<number,PlannedFrame>();
  let seq=0;

  const registerFrame=(frame:PlannedFrame|null)=>{
    if(!frame) return;
    frames.push(frame);
    frameByParagraph.set(frame.paragraph,frame);
  };

  const makeUnit=(origin:Clause,unitPart:Clause,frame:PlannedFrame|null,carved:boolean):PlannedUnit=>{
    const marks=findTriggers(unitPart.text);
    const post=tailPost(normal,unitPart);
    return {seq:seq++,clauseIndex:origin.index,paragraph:origin.paragraph,part:unitPart,
      marks,frame:frame?.slot??null,frameTime:frame?.time??null,carved,post};
  };

  for(const part of parts) {
    const marks=findTriggers(part.text);
    if(marks.length===0) {
      const frame=buildFrame(normal,part,doc,lexicon,'clause');
      if(frame) registerFrame(frame);
      else orphanClauses.push(part);
      continue;
    }
    const paragraphFrame=frameByParagraph.get(part.paragraph)??null;

    // 冒号前缀框架：冷杉隧道北行20:00至22:00：一号车道……
    let bodyStart=part.from;
    let inlineFrame:PlannedFrame|null=null;
    const colon=frameColon(part.text,marks[0]!.from);
    if(colon>=0) {
      const prefix=subClause(normal,part,part.from,part.from+colon);
      const candidate=buildFrame(normal,prefix,doc,lexicon,'prefix');
      if(candidate && (candidate.slot.road || candidate.slot.directions.length)) {
        inlineFrame=candidate;
        registerFrame(candidate);
        bodyStart=part.from+colon+1;
      }
    }
    const activeFrame=inlineFrame??paragraphFrame;

    // 用顿号项判断是否真的是“多个状态各带范围”的并列；方向枚举里的顿号
    // （北行、南行第1车道……）触发词只落在最后一项，不拆，仍走方向歧义。
    const bodyText=normal.text.slice(bodyStart,part.to);
    const bodyMarks=marks.map(mark=>({...mark,from:mark.from-(bodyStart-part.from),to:mark.to-(bodyStart-part.from)}));
    const items=splitDunhao(bodyText);
    const itemOf=(mark:TriggerMark)=>items.findIndex(item=>mark.from>=item.start&&mark.to<=item.end);
    const distinctItems=new Set(bodyMarks.map(itemOf).filter(i=>i>=0));

    if(distinctItems.size>1) {
      for(const item of items) {
        const itemMarks=bodyMarks.filter(mark=>mark.from>=item.start&&mark.to<=item.end);
        if(!itemMarks.length) continue;
        const unitPart=subClause(normal,part,bodyStart+item.start,bodyStart+item.end);
        units.push(makeUnit(part,unitPart,activeFrame,true));
      }
    } else if(bodyStart>part.from) {
      const unitPart=subClause(normal,part,bodyStart,part.to);
      units.push(makeUnit(part,unitPart,activeFrame,false));
    } else {
      units.push(makeUnit(part,part,activeFrame,false));
    }
  }

  // 紧邻的无触发词条件句（如“20:00至22:00有效”）作为前一单元的后置条件，
  // 只在它确实像时间/条件说明时挂载，供方向歧义的保守解释使用。
  const consumedOrphans=new Set<number>();
  for(const orphan of orphanClauses) {
    if(!modifierLike(orphan.text)) continue;
    const preceding=units.filter(unit=>unit.paragraph===orphan.paragraph
      && unit.clauseIndex===orphan.index-1 && !unit.post);
    const target=preceding.at(-1);
    if(!target) continue;
    const clocks=parseClocks(orphan.text).length;
    target.post={clauseIndex:orphan.index,from:orphan.from,to:orphan.to,span:orphan.span,
      text:orphan.text,clocks,kind:clocks?'time':'condition'};
    consumedOrphans.add(orphan.index);
  }

  return {normal,clauses:parts,frames,units,
    orphanClauses:orphanClauses.filter(clause=>!consumedOrphans.has(clause.index))};
}
