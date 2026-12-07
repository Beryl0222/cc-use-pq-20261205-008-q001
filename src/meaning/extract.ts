import type { Document, Lexicon } from '../contract/corpus.js';
import { quoteRanges,span,type Normalized,type Span,type Clause } from '../text/spans.js';
import { resolveScope,scopeKey,type Place,type Scope } from './scope.js';
import { periodForUnit,type Period } from './time.js';
import { competingPredicates,type Motion,type TriggerMark } from './triggers.js';
import { planPassage,type PlannedUnit } from './passage.js';

export type { Motion } from './triggers.js';
export type Modality='asserted'|'planned'|'quoted'|'uncertain';

export interface Claim {
  id:string;
  source:string;
  scope:Scope;
  state:Motion;
  modality:Modality;
  period:Period;
  clause:number;
  /** 通告内并列片段序号（同一标点短句被顿号切开时区分） */
  unit:number;
  statement:Span;
  trigger:Span;
  scopeEvidence:Span[];
}

export interface ExtractionIssue {
  source:string;
  clause:number;
  reason:string;
  text:Span;
  alternatives:string[];
  /** 与问题相关的额外原文片段（如归属不清的后置条件） */
  spans?:Span[];
}

export interface Extraction {
  source:string;
  clauses:number;
  claims:Claim[];
  issues:ExtractionIssue[];
}

function mode(doc:Normalized,part:Clause,target:TriggerMark,source:Document):Modality {
  const absolute=part.from+target.from;
  if(quoteRanges(doc).some(q=>q.from<=absolute&&absolute<q.to)) return 'quoted';
  if(source.kind==='relay' && !source.refersTo.length) return 'quoted';
  const near=part.text.slice(Math.max(0,target.from-20),target.to+5);
  if(/传闻|未确认|不确定|无法证实|尚待确认|疑似|可能|或将|不能确认|如能|若可以|拟议/u.test(near)) return 'uncertain';
  if(/计划|将于|拟于|预计|预定|打算|拟在|暂定/u.test(near)) return 'planned';
  return 'asserted';
}

function negated(part:Clause,target:TriggerMark):boolean {
  const before=part.text.slice(Math.max(0,target.from-28),target.from);
  if(/(?:并非|不是|误传|否认)(?:\s|已|经|即将|全面|已经)*$/u.test(before)) return true;
  if(/(?:不得以|不能认为|不能确认|未经证实)[^;]{0,20}$/u.test(before)) return true;
  return false;
}

function issue(source:Document,part:Clause, reason:string,alternatives:string[]=[],extra?:Span[]):ExtractionIssue {
  return {source:source.id,clause:part.index,reason,text:part.span,alternatives,...(extra?.length?{spans:extra}:{})};
}

export interface PassageRead {
  extraction:Extraction;
  plan:ReturnType<typeof planPassage>;
}

/** 结构规划 + 逐片段语义解析；CLI 的 passage 入口可同时取用 plan。 */
export function readPassage(document:Document,lexicon:Lexicon):PassageRead {
  const plan=planPassage(document,lexicon);
  const normal=plan.normal;
  const claims:Claim[]=[];
  const issues:ExtractionIssue[]=[];
  const usedIds=new Set<string>();
  let prior:Place|null=null;

  for(const unit of plan.units as PlannedUnit[]) {
    const part=unit.part;
    const marks=unit.marks;
    if(!marks.length) continue;
    if(competingPredicates(marks,part.text)) {
      issues.push(issue(document,part,'competing-predicates'));
      prior=null;
      continue;
    }
    const target=marks.at(-1)!;
    if(negated(part,target)) {
      issues.push(issue(document,part,'negated-assertion'));
      prior=null;
      continue;
    }
    // 有后置条件待归属时，多方向共用语句仍保留每个方向的可核解释。
    const selected=resolveScope(normal,part,lexicon,document,prior,unit.frame,
      {partialSharedDirections:Boolean(unit.post)});
    if(selected.issue && !selected.options.length) {
      issues.push(issue(document,part,selected.issue.kind,selected.issue.alternatives));
      prior=null;
      continue;
    }
    if(selected.issue) {
      // 多方向共用且存在归属不清的后置条件：沿用 direction-ambiguous 原因码，
      // 但同时保留每个方向的可核声明；spans 带回无法判定修饰哪一边的条件原句。
      const extra=unit.post?[unit.post.span]:undefined;
      issues.push(issue(document,part,selected.issue.kind,selected.issue.alternatives,extra));
    }
    prior=selected.context;
    const timing=periodForUnit(normal,part,document,lexicon.maxDefaultHours,unit.frameTime);
    if(timing.issue) {
      issues.push(issue(document,part,timing.issue.reason));
      prior=null;
      continue;
    }
    const trigger=span(normal,part.from+target.from,part.from+target.to);
    const modality=mode(normal,part,target,document);
    for(const option of selected.options) {
      let id=document.id+':'+unit.clauseIndex+':'+scopeKey(option.scope);
      if(usedIds.has(id)) id=id+'#u'+unit.seq;
      usedIds.add(id);
      claims.push({id,source:document.id,clause:unit.clauseIndex,unit:unit.seq,state:target.state,
        modality,period:timing.period,scope:option.scope,trigger,statement:part.span,
        scopeEvidence:option.evidence});
    }
    if(modality!=='asserted') prior=null;
  }
  const extraction:Extraction={source:document.id,clauses:plan.clauses.length,claims,issues};
  return {extraction,plan};
}

export function extract(document:Document,lexicon:Lexicon):Extraction {
  return readPassage(document,lexicon).extraction;
}
