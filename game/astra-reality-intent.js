// Detect the invocation, not punctuation inside the requested result. Quoted
// names and negative outcomes are valid operands of an explicit command.
export function explicitRealityStatement(value) {
  const text = String(value || '').trim();
  const match = text.match(/^(?:(?:我|本人)?\s*(?:(?:现在|此刻|立刻)\s*)?(?:(?:要|将|决定)\s*)?(?:用|使用|发动|施展|施放|启用|动用|以)\s*)?言出法随\s*(?:[:：，,]\s*|(?=让|使|将|把|令|创造|变出|制造|改写|重写|改变|复活|杀死|抹杀|毁灭|治愈|恢复|传送|瞬移))([\s\S]+)$/u);
  if (!match) return null;
  const result = match[1].trim();
  // A question ABOUT invoking the ability is not an invocation. A conditional
  // rule ("如果…就…") or "不要让…" describes the desired world instead.
  const unquoted = result.replace(/“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gu, '');
  if (/^(?:我|本人)\s*(?:不想|不打算|不准备|不会|不能|没有)|^(?:是什么|怎么用|如何使用|能否|是否|会不会|假设|假如|要是)|(?:会怎样|怎么办|可以吗)[？?]?$/u.test(unquoted)
    || /(?:[？?]|(?:吗|么)[。！!]?)$/u.test(unquoted)) return null;
  return result ? '言出法随：' + result : null;
}

const closingMarks = new Map(Object.entries({
  '“': '”', '「': '」', '『': '』', '‘': '’', '"': '"',
  '（': '）', '(': ')', '【': '】', '[': ']', '《': '》'
}));
const quoteEndings = new Set(['”', '」', '』', '’', '"']);
const effectStart = '让|使|令|把|将|给|创造|变出|恢复|复活|治愈|传送|瞬移';
const continuation = new RegExp(`(?:然后|之后|随后|接着|并且|同时|另外|此外|再|并)(?=\\s*(?:${effectStart}))`, 'uy');
const distinctEffect = new RegExp(`^\\s*(?:${effectStart})`, 'u');
const conditionalStart = /^\s*(?:如果|假如|除非|只要|只有|只在|每当|一旦|当.+(?:时|才))/u;
const formattingOnly = /^(?:(?:请)?(?:按|依照)(?:以下|下列)(?:要求|顺序|条款)(?:执行|结算|实现)?[：:]?|(?:其他|其余)(?:一切|所有(?:内容|状态|事项))?(?:保持不变|照旧|不变))$/u;
const itemDefinition = /^(?:创造|变出|制造|炼成).*?(?:物品|法器|丹药|玉佩|符箓|兵器|装备)/su;
const itemEffect = /^\s*(?:使用|服用|服下|佩戴|装备)(?:一次|后|时|即可)/u;

export function realityClauseEffectText(text) {
  return text.replace(/^(?:[(（]?\d+[)）、]\s*|\d+\.\s+)/u, '')
    .replace(/^(?:然后|之后|随后|接着|并且|同时|另外|此外|再|并)\s*/u, '');
}

export function realityPlanClauses(statement) {
  const request = statement.replace(/^言出法随：/u, '');
  const clauses = [];
  const closing = [];
  let start = 0;
  let explicitList = false;
  const add = end => {
    const text = request.slice(start, end).trim().replace(/^[，,；;。！!]+|[，,；;。！!]+$/gu, '').trim();
    if (text && !formattingOnly.test(realityClauseEffectText(text))) clauses.push({ id: clauses.length + 1, text });
  };
  for (let index = 0; index < request.length; index++) {
    const character = request[index];
    if (closing.at(-1) === '"' && character === '\\') { index++; continue; }
    if (character === closing.at(-1)) closing.pop();
    else if (quoteEndings.has(closing.at(-1))) continue;
    else if (closingMarks.has(character)) closing.push(closingMarks.get(character));
    else if (!closing.length) {
      if (/[；;。！!\n]/u.test(character)) {
        if (itemDefinition.test(realityClauseEffectText(request.slice(start,index).trim())) && itemEffect.test(request.slice(index+1))) continue;
        add(index);
        explicitList ||= /[；;\n]/u.test(character);
        start = index + 1;
      } else {
        const prefix = request.slice(start,index);
        if (/[，,]/u.test(character) && distinctEffect.test(prefix) && !conditionalStart.test(prefix)
          && distinctEffect.test(request.slice(index+1))) {
          add(index);
          start = index + 1;
          continue;
        }
        continuation.lastIndex = index;
        const match = continuation.exec(request);
        if (match) {
          if (prefix.replace(/^[\s，,]+|[\s，,]+$/gu, '') && !conditionalStart.test(prefix)) {
            add(index);
            start = index;
          }
          index += match[0].length - 1;
        }
      }
    }
  }
  add(request.length);
  // Compact wishes can encode a linked result in one existing operation.
  // Explicit lists and long prose opt into the segmented plan response.
  return (clauses.length > 1 && explicitList) || [...request].length >= 240 ? clauses : [];
}

export function assertRealityPlanCoverage(plan, clauses) {
  if (!clauses.length) return;
  if (!Array.isArray(plan.coverage)) throw new Error('敕令没有逐段对应的操作清单，请为每段补齐。');
  let nextOperation = 0;
  for (const clause of clauses) {
    const index = clause.id - 1;
    const entry = plan.coverage[index];
    if (entry?.clauseId !== clause.id || !Array.isArray(entry.operationIndexes) || !entry.operationIndexes.length)
      throw new Error(`第 ${clause.id} 段缺少可执行操作，请补齐并保留其余段落。`);
    for (const operationIndex of entry.operationIndexes) {
      if (operationIndex !== nextOperation || !plan.operations[operationIndex])
        throw new Error(`第 ${clause.id} 段引用了重复、缺失或顺序错误的操作，请按原文顺序重列编号。`);
      nextOperation++;
    }
  }
  if (plan.coverage.length !== clauses.length || nextOperation !== plan.operations.length)
    throw new Error('每项敕令操作都需要对应一段原文，去掉未获授权的额外操作。');
}
