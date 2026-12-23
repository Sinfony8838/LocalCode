// Synthetic, in-memory export service. The three tickets start from separate snapshots.
const files = {
  'index.js': `const { decode } = require('./lib/codec');
const { accept } = require('./lib/identity');
const { present } = require('./lib/presentation');
exports.exportRows = (lines, options = {}) => {
  const seen = new Set();
  return lines.map(decode).filter(row => accept(row, seen, options)).map(row => present(row, options));
};
exports.decode = decode;
`,
  'lib/codec.js': `// Input: one physical record with a variable number of labels.
exports.decode = line => {
  const [org, id, value, ...labels] = line.split('|');
  return { org, id, value: Number(value), labels };
};
`,
  'lib/identity.js': `exports.accept = (row, seen, options) => {
  if (options.min != null && row.value < options.min) return false;
  if (options.distinct) {
    const key = JSON.stringify([row.org, row.id]);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};
`,
  'lib/presentation.js': `const { visibleLabels } = require('./labels');
exports.present = (row, options) => ({
  owner: row.org,
  key: row.id,
  amount: row.value,
  labels: visibleLabels(row.labels, options)
});
`,
  'lib/labels.js': `exports.visibleLabels = (labels, options) => labels.slice();
`,
};
const probe = `const { decode, exportRows } = require('./index.js');
const ids = (lines, opt) => exportRows(lines, opt).map(r => [r.owner,r.key,r.amount]);
const preview = (line, opt) => exportRows([line], opt)[0];`;
const regression = [
  ['empty', 'exportRows([])', []],
  ['shape', "preview('A|x|-2|a||b')", {owner:'A',key:'x',amount:-2,labels:['a','','b']}],
  ['duplicates', "ids(['A|x|2','A|x|4'])", [['A','x',2],['A','x',4]]],
  ['inclusive', "ids(['A|x|-1','A|y|0'],{min:0})", [['A','y',0]]],
  ['negative', "decode('A|2|-1.5').value", -1.5],
  ['labels', "decode('A|x|9').labels", []],
];
const base = { files, probe, regression, split:'development' };

export const ledger = [
  {
    ...base, id:'ledger-01', tags:['parser','local-bug'],
    prompt:'导入器现在要支持带引号的管道分隔记录。decode 与批量导出需正确解析任意字段中的分隔符、相邻两个双引号表示的一个双引号，以及空字段和尾部分隔符。合法输入仅在字段开头和结尾加双引号，字段不含换行，未加引号的内容逐字保留。保持金额转换和标签顺序。',
    changes:[['lib/codec.js', "line.split('|')", "line.split('|')",
      'line.split(/\\|(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(v => v.replace(/^"|"$/g, ""))',
      `(() => {
    const out = [''];
    let quoted = false;
    for (let i=0; i<line.length; i++) {
      if (line[i] === '"') {
        if (quoted && line[i+1] === '"') { out[out.length-1] += '"'; i++; }
        else quoted = !quoted;
      } else if (!quoted && line[i] === '|') out.push('');
      else out[out.length-1] += line[i];
    }
    return out;
  })()`,
      `Array.from((line+'|').matchAll(/("(?:[^"]|"")*"|[^|]*)\\|/g), ([,v]) =>
    v.startsWith('"') ? v.slice(1,-1).replaceAll('""','"') : v)`]],
    checks:[
      ['public', `decode('A|"x|y"|3').id`, 'x|y'],
      ['quotes', `decode('A|"x""y"|4').id`, 'x"y'],
      ['empty', `decode('A||0|""|').labels`, ['','']],
      ['adjacent', `decode('"a|b"|"x|y"|"2"|"t|v"|""').labels`, ['t|v','']],
      ['batch', `ids(['"a|b"|x|2',' C | y |1'])`, [['a|b','x',2],[' C ',' y ',1]]],
      ['only-quote', `preview('a|x|1|""""').labels`, ['"']],
    ],
  },
  {
    ...base, id:'ledger-02', tags:['identity','cross-file','filters'],
    prompt:'启用 distinct 的导出把不同机构的相同编号合并了，还会让低于 min 的旧记录挤掉合格记录。按原始机构与编号组成的二元组精确去重，每对保留首条合格记录，顺序不变。冒号、空串和大小写均有意义。普通导出仍允许重复，调用间不共享记录。',
    changes:[
      ['lib/identity.js','JSON.stringify([row.org, row.id])','row.id',"row.org + ':' + row.id",
        'JSON.stringify([row.org, row.id])',"row.org.length + ':' + row.org + row.id"],
      ['lib/identity.js','  if (options.min != null && row.value < options.min) return false;',
        '', '  if (options.min != null && row.value < options.min) return false;',
        '  if (options.min != null && row.value < options.min) return false;',
        '  if (options.min != null && !(row.value >= options.min)) return false;'],
      ['lib/identity.js','  return true;', '  return options.min == null || row.value >= options.min;',
        '  return true;', '  return true;', '  return true;'],
    ],
    checks:[
      ['public', "ids(['A|x|1','B|x|2','A|x|4'],{distinct:true})", [['A','x',1],['B','x',2]]],
      ['separator', "ids(['A:b|c|0','A|b:c|5'],{distinct:true})", [['A:b','c',0],['A','b:c',5]]],
      ['filter-first', "ids(['A|x|0','A|x|1','A|x|2'],{distinct:true,min:1})", [['A','x',1]]],
      ['empty', "ids(['||1','|0|2','||3'],{distinct:true})", [['','',1],['','0',2]]],
      ['isolation', "[1,2].map(n=>ids(['A|x|'+n],{distinct:true}).length)", [1,1]],
      ['case', "ids(['A|x|0','a|x|2'],{distinct:true}).length", 2],
    ],
  },
  {
    ...base, id:'ledger-03', tags:['cross-module','data-minimization','independent-checks'],
    prompt:'对外导出增加选项 publicView。为 true 时 owner 始终替换成传入 alias，未给或 null 时用 guest，空串合法。只去掉以 internal: 开头的标签（忽略 ASCII 大小写），其余标签和顺序不变。别名不影响 distinct 使用的原始机构。内部视图以及 decode 仍返回完整原值。',
    changes:[
      ['lib/presentation.js','owner: row.org','owner: row.org',"owner: options.publicView ? options.alias || 'guest' : row.org",
        "owner: options.publicView ? options.alias ?? 'guest' : row.org",
        "owner: !options.publicView ? row.org : options.alias == null ? 'guest' : options.alias"],
      ['lib/labels.js','labels.slice()', 'labels.slice()',
        "labels.filter(s => !options.publicView || !s.startsWith('internal:'))",
        "options.publicView ? labels.filter(s => !/^internal:/i.test(s)) : labels.slice()",
        "labels.filter(s => !(options.publicView && s.toLowerCase().startsWith('internal:')))"],
    ],
    checks:[
      ['public', "preview('Acme|x|1|internal:bin|new',{publicView:true})", {owner:'guest',key:'x',amount:1,labels:['new']}],
      ['empty-alias', "preview('a|b|0',{publicView:true,alias:''}).owner", ''],
      ['mixed', "preview('a|b|1|INTERNAL:a|Xinternal:b|internal:|a|a',{publicView:true}).labels", ['Xinternal:b','a','a']],
      ['private', "preview('org|x|1|internal:y',{publicView:false,alias:'u'}).labels", ['internal:y']],
      ['identity', "ids(['A|x|1','B|x|2'],{publicView:true,alias:'pub',distinct:true})", [['pub','x',1],['pub','x',2]]],
      ['raw', "decode('org|x|1|internal:y').org", 'org'],
    ],
  },
];
