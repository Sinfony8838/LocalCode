// Generated provider registry. Every provider is executable and reachable.
// The oracle below uses fixed business examples, never reads candidate rules.
const files = {
  'index.js': `const { provider } = require('./lib/registry');
const { windowFor } = require('./lib/calendar');
const { quote } = require('./lib/billing');
const { pick } = require('./lib/planner');
exports.days = (code, day) => windowFor(provider(code), day);
exports.cost = (code, grams) => quote(provider(code), grams);
exports.best = (codes, grams, day) => pick(codes.map(provider), grams, day);
`,
  'lib/registry.js': `// Codes are case sensitive. All keys have three digits.
exports.provider = code => require('./carrier-' + code);
`,
  'lib/calendar.js': `// day starts at 0 (Monday). Return the wait until the next service day.
exports.windowFor = (rule, day) => {
  for (let n = 0; n < 7; n++) {
    if (rule.days.includes((day+n)%7)) return n;
  }
  return null;
};
`,
  'lib/billing.js': `exports.quote = (rule, grams) => {
  if (grams > rule.max) return null;
  const extra = Math.ceil(Math.max(0, grams-rule.included) / rule.step);
  return rule.base + rule.rate * extra;
};
`,
  'lib/planner.js': `const { quote } = require('./billing');
const { windowFor } = require('./calendar');
exports.pick = (rules, grams, day) => {
  const offers = rules.map(r => ({code:r.code, cost:quote(r,grams), wait:windowFor(r,day)}));
  const valid = offers.filter(o => o.cost !== null && o.wait !== null);
  return valid.sort((a,b) => a.wait - b.wait || a.cost - b.cost)[0]?.code ?? null;
};
`,
};
for (let i=0; i<512; i++) {
  const code = String(i).padStart(3,'0');
  const days = Array.from({length:7},(_,d)=>d).filter(d => (i+d)%4 !== 0);
  files['lib/carrier-'+code+'.js'] = [
    '// Shipping contract ' + code,
    'module.exports = {',
    "  code: '" + code + "',",
    '  days: ' + JSON.stringify(days) + ',',
    '  max: ' + (1000 + i%5 * 1000) + ',',
    '  included: ' + (100 + i%3 * 100) + ',',
    '  step: ' + (50 + i%2 * 50) + ',',
    '  base: ' + (i%13) + ',',
    '  rate: ' + (1+i%5),
    '};','',
  ].join('\n');
}
const probe = "const { days, cost, best } = require('./index.js');";
const regression = [
  ['empty', 'best([],0,0)',null],
  ['open', "days('001',1)",0],
  ['base', "cost('002',100)",2],
  ['single', "best(['002'],100,0)",'002'],
  ['other-zone', "cost('511',0)",4],
  ['over', "cost('001',6000)",null],
];
const base = { files, probe, regression, split:'holdout' };
const contract = (code, name, value, defect, partial=value) =>
  ['lib/carrier-'+code+'.js',name+': '+value,name+': '+defect,name+': '+partial,name+': '+value,name+': '+value];
export const dispatch = [
  {
    ...base, id:'route-01',tags:['wide-retrieval','calendar','independent-checks'],
    prompt:'修复派送日历与三份变更后出错的合同。按周一为 0 到周日为 6，017 周四停运，其余天均发车；240 周一、周五停运；499 周二、周六停运。days 从指定日含当天起向后找，跨周循环，返回等待天数。best 也应看到正确日历，其他供应商规则保持原样。',
    changes:[
      contract('017','days','[0,1,2,4,5,6]','[0,1,2,3,4,5,6]'),
      contract('240','days','[1,2,3,5,6]','[0,1,2,3,5,6]'),
      contract('499','days','[0,2,3,4,6]','[0,1,2,3,4,6]','[0,1,2,3,4,6]'),
      ['lib/calendar.js','(day+n)%7','day+n','(day+n)%7','(day+n)%7','(n+day) % 7'],
    ],
    checks:[
      ['public',"days('017',3)",1],
      ['rollover',"days('002',6)",1],
      ['regulated',"days('240',0)",1],
      ['late',"days('499',1)",1],
      ['service-017',"[0,1,2,3,4,5,6].map(d=>days('017',d))",[0,0,0,1,0,0,0]],
      ['service-240',"[0,1,2,3,4,5,6].map(d=>days('240',d))",[1,0,0,0,1,0,0]],
      ['full-week',"[0,1,2,3,4,5,6].map(d=>days('499',d))",[0,1,0,0,0,1,0]],
      ['plan',"best(['499','017'],100,1)",'017'],
      ['unchanged',"days('000',4)",1],
    ],
  },
  {
    ...base, id:'route-02',tags:['wide-retrieval','pricing','independent-checks'],
    prompt:'结算核对发现三条费率和统一计费逻辑有误。纠正合同 097 的续重每档 3 元、306 的起重 100 克、478 的最大重量 4000 克。非负整数重量不超过起重只收基础价，超出后每个不足一档也按一档收费。刚好等于最大重量可运，超过时返回 null。其他合同和日历不变。',
    changes:[
      contract('097','rate',3,7),contract('306','included',100,200),contract('478','max',4000,3000,3000),
      ['lib/billing.js','Math.ceil(Math.max(0, grams-rule.included) / rule.step)',
        'Math.floor(Math.max(0, grams-rule.included) / rule.step)',
        'Math.ceil(Math.max(0, grams-rule.included) / rule.step)',
        'Math.ceil(Math.max(0, grams-rule.included) / rule.step)',
        'Math.max(0, Math.ceil((grams-rule.included)/rule.step))'],
    ],
    checks:[
      ['public',"cost('097',201)",9],
      ['included',"cost('306',101)",9],
      ['exact-max',"cost('478',4000)",314],
      ['over-max',"cost('478',4001)",null],
      ['exact-step',"cost('097',300)",9],
      ['unrelated',"cost('002',301)",5],
      ['zero',"cost('000',0)",0],
    ],
  },
  {
    ...base, id:'route-03',tags:['wide-retrieval','multi-evidence','ordering'],
    prompt:'best 的排序与过滤不符合承诺。先排除不可运项，0 元和无需等待都有效。能早发车者优先，其次选更低总价，两项相同保留输入顺序。空列表或全不可运返回 null。不得修改输入或更改单独查询价格和日历的行为。',
    changes:[
      ['lib/planner.js','o.cost !== null && o.wait !== null','o.cost > 0 && o.wait != null','o.cost && o.wait !== null',
        'o.cost !== null && o.wait !== null','o.cost != null && o.wait != null'],
      ['lib/planner.js','a.wait - b.wait || a.cost - b.cost','a.cost - b.cost || a.wait - b.wait',
        'a.wait - b.wait || a.cost - b.cost','a.wait - b.wait || a.cost - b.cost','a.wait === b.wait ? a.cost-b.cost : a.wait-b.wait'],
    ],
    checks:[
      ['public',"best(['001','002'],10,3)",'002'],
      ['free',"best(['001','000'],10,1)",'000'],
      ['tie',"best(['014','001'],10,0)",'014'],
      ['tie-reverse',"best(['001','014'],10,0)",'001'],
      ['weight',"best(['001','002'],2500,1)",'002'],
      ['none',"best(['000','001'],6000,0)",null],
      ['cost',"best(['004','002'],10,1)",'002'],
      ['immutable',"(()=>{const c=['004','002'];best(c,10,1);return c})()",['004','002']],
    ],
  },
];
