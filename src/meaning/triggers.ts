export type Motion = 'open' | 'closed';

export interface TriggerMark {
  from: number;
  to: number;
  state: Motion;
  length: number;
  word: string;
}

const literalPatterns: { state: Motion; keys: string[] }[] = [
  {
    state: 'closed',
    keys: ['尚未恢复通行', '尚未恢复', '暂不开放', '不得驶入', '不予放行', '不再放行', '没有开放',
      '仍未开放', '不开放', '未开放', '禁止通行', '禁止驶入', '未恢复通行', '未恢复', '不通行',
      '暂停通行', '仍然封闭', '保持封闭', '仍封闭', '维持封闭', '实施封闭', '临时封闭', '封闭',
      // 008：车道状态常用“关闭”而不是“封闭”，并保留“仍/保持/继续”等承接词
      '仍关闭', '仍然关闭', '依旧关闭', '依然关闭', '保持关闭', '维持关闭', '继续关闭',
      '暂不关闭', '暂时关闭', '尚未关闭', '没有关闭', '未关闭', '处于关闭', '临时关闭', '关闭'],
  },
  {
    state: 'open',
    keys: ['解除交通管制', '恢复单道通行', '已恢复通行', '已恢复开放', '恢复通行', '恢复开放',
      '已放行', '允许通行', '允许驶入', '继续开放', '正常通行', '恢复单道', '单道通行',
      '保持开放', '仍开放', '放行', '开放',
      // “恢复小客车通行”这类在“恢复”和“通行”之间插入车型/车道等限定语的写法
      '恢复小客车通行', '恢复客车通行', '恢复小车通行'],
  },
];

/**
 * “恢复……通行”中间允许出现很短的限定语（车型、车道等），但不能跨过标点或并列项，
 * 否则会把两个分句错误粘成一个触发。
 */
const insertedResume = /恢复[^，,。；;、！？：:“”‘’「」『』"''\s]{0,12}?通行/gu;

function literalMatches(value: string): TriggerMark[] {
  const all: TriggerMark[] = [];
  for (const group of literalPatterns) {
    for (const word of group.keys) {
      for (let i = value.indexOf(word); i >= 0; i = value.indexOf(word, i + word.length)) {
        if (word === '封闭' && /(?:解除|并非|取消)$/u.test(value.slice(0, i))) continue;
        if (word === '关闭' && /(?:解除|并非|取消|不是)$/u.test(value.slice(0, i))) continue;
        all.push({ from: i, to: i + word.length, state: group.state, length: word.length, word });
      }
    }
  }
  return all;
}

function regexMatches(value: string): TriggerMark[] {
  const out: TriggerMark[] = [];
  for (const match of value.matchAll(insertedResume)) {
    const from = match.index ?? 0;
    const word = match[0];
    // 与字面“恢复通行”等完全重合时交给最长匹配去重
    out.push({ from, to: from + word.length, state: 'open', length: word.length, word });
  }
  return out;
}

/**
 * 找出短句内全部触发词，按位置返回；重叠命中只保留最长（同长取靠前）的一个。
 * 偏移量相对于传入文本。
 */
export function findTriggers(value: string): TriggerMark[] {
  const all = [...literalMatches(value), ...regexMatches(value)];
  all.sort((a, b) => b.length - a.length || a.from - b.from || (a.state < b.state ? -1 : a.state > b.state ? 1 : 0));
  const kept: TriggerMark[] = [];
  for (const item of all) {
    if (!kept.some(row => row.from < item.to && row.to > item.from)) kept.push(item);
  }
  return kept.sort((a, b) => a.from - b.from || a.to - b.to);
}

/**
 * 同一句内出现两个以上状态触发时，判断它们是“同一范围的相反说法”还是
 * “并列的两个各有范围的状态”。并列项由顿号切开、且各带车道等范围词时，
 * 交给 passage 规划器拆成多个片段；这里只识别真正的同范围冲突。
 */
export function competingPredicates(marks: TriggerMark[], partText: string): boolean {
  if (marks.length < 2) return false;
  if (new Set(marks.map(row => row.state)).size > 1) return true;
  const last = marks.at(-1)!;
  const first = marks[0];
  if (first.to >= last.from) return false;
  const conjunction = partText.slice(first.to, last.from);
  return /而|但是|不过|或者|改为|随后又/u.test(conjunction);
}
