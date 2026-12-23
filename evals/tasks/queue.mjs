// The validation family shares a durable job journal, with a fresh defect per ticket.
const files = {
  'index.js': `const { recover } = require('./lib/recovery');
const { next } = require('./lib/backoff');
const { pending } = require('./lib/delivery');
exports.schedule = (jobs, journal, now) => jobs.map(job => {
  const state = recover(job, journal);
  if (state !== 'retry') return [job.id, state];
  const delay = next(job, now);
  return [job.id, delay === null ? 'stop' : delay];
});
exports.pending = pending;
exports.recover = recover;
exports.next = next;
`,
  'lib/journal.js': `// A new revision supersedes an earlier attempt at the same job.
exports.latest = (job, entries) => entries.filter(e => e.id === job.id && e.rev === job.rev).at(-1);
`,
  'lib/recovery.js': `const { latest } = require('./journal');
exports.recover = (job, journal) => {
  const receipt = latest(job, journal);
  if (!receipt) return 'retry';
  if (receipt.kind === 'done') return 'skip';
  if (receipt.kind === 'sent') return 'inspect';
  return 'retry';
};
`,
  'lib/backoff.js': `const { eligible } = require('./limits');
exports.next = (job, now) => {
  if (!eligible(job)) return null;
  const delay = Math.min(job.cap, job.base * 2 ** job.attempt);
  return Math.max(now, job.notBefore ?? now, now + delay);
};
`,
  'lib/limits.js': `exports.eligible = job => job.attempt < job.limit && !job.cancelled;
`,
  'lib/delivery.js': `const { deliveryKey } = require('./key');
exports.pending = (batch, delivered) => {
  const seen = new Set(delivered.map(deliveryKey));
  return batch.filter(item => {
    const key = deliveryKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
`,
  'lib/key.js': `exports.deliveryKey = item => JSON.stringify([item.channel, item.id, item.rev]);
`,
};
const probe = `const { schedule, pending, recover, next } = require('./index.js');
const job = (fields={}) => ({id:'a', rev:1, base:5, cap:60, limit:4, attempt:0, ...fields});
const entry = (kind,rev=1,id='a') => ({id,rev,kind});
const event = (channel='log',rev=1,id='a') => ({channel,rev,id});
const count = (batch,prior=[]) => pending(batch,prior).length;`;
const regression = [
  ['empty', 'schedule([],[],0)', []],
  ['new', 'schedule([job()],[],0)', [['a',5]]],
  ['done', "schedule([job()],[entry('done')],100)", [['a','skip']]],
  ['cancelled', 'schedule([job({cancelled:true})],[],10)', [['a','stop']]],
  ['undelivered', 'pending([event()],[])', [{channel:'log',rev:1,id:'a'}]],
  ['delivered', 'count([event()],[event()])',0],
  ['other-job', "recover(job(),[entry('sent',1,'x')])",'retry'],
];
const base = { files, probe, regression, split:'validation' };

export const queue = [
  {
    ...base, id:'queue-01', tags:['journal','interruption','cross-module'],
    prompt:'作业重启时发生重复投递。recover 与 schedule 应只采用 id 和 rev 都相同的最后一条回执。done 跳过，sent 表示已发出但状态未知，必须转人工检查 inspect，未发出或明确失败（failed）按正常规则重试。保留原数组、顺序及已有返回格式。日志按写入顺序排列。',
    changes:[
      ['lib/journal.js','e.id === job.id && e.rev === job.rev).at(-1)', 'e.id === job.id).at(0)',
        'e.id === job.id).at(-1)', 'e.id === job.id && e.rev === job.rev).at(-1)',
        'e.rev === job.rev && e.id === job.id).reverse()[0]'],
      ['lib/recovery.js',"if (receipt.kind === 'sent') return 'inspect';",'',
        "if (receipt.kind === 'sent') return 'inspect';","if (receipt.kind === 'sent') return 'inspect';",
        "if ('sent' === receipt.kind) return 'inspect';"],
    ],
    checks:[
      ['public', "schedule([job()],[entry('sent')],0)", [['a','inspect']]],
      ['stale', "recover(job(),[entry('done',0)])", 'retry'],
      ['superseded', "recover(job(),[entry('sent'),entry('done'),entry('failed',2)])", 'skip'],
      ['interleaved', "schedule([job(),job({id:'b'})],[entry('done'),entry('sent',1,'b'),entry('failed')],2)", [['a',7],['b','inspect']]],
      ['input', "(()=>{const j=[entry('done'),entry('failed')];recover(job(),j);return j.map(r=>r.kind)})()", ['done','failed']],
      ['zero', "recover(job({rev:0}),[entry('sent',0),entry('done')])", 'inspect'],
    ],
  },
  {
    ...base, id:'queue-02', tags:['retry','boundary','independent-checks'],
    prompt:'next(job, now) 和 schedule 的重试时间与停止条件不一致。attempt 从 0 起，当达到 limit 或 cancelled 时停止。其余作业以 now 加上 base 乘 2 的 attempt 次方，增量上限为 cap，再服从绝对时间 notBefore 下限。参数均为非负整数，0 是有效配置。已完成回执仍优先跳过。',
    changes:[
      ['lib/limits.js','job.attempt < job.limit','job.attempt <= job.limit','job.attempt < job.limit',
        'job.attempt < job.limit','!(job.attempt >= job.limit)'],
      ['lib/backoff.js','Math.min(job.cap, job.base * 2 ** job.attempt)','job.base',
        'Math.min(job.cap || Infinity, job.base * 2 ** job.attempt)','job.base === 0 ? 0 : Math.min(job.cap, job.base * 2 ** job.attempt)',
        'job.base ? Math.min(job.base * Math.pow(2, job.attempt), job.cap) : 0'],
      ['lib/backoff.js','Math.max(now, job.notBefore ?? now, now + delay)','now + delay','Math.max(now + delay, job.notBefore ?? now)',
        'Math.max(now, job.notBefore ?? now, now + delay)','Math.max(now + delay, job.notBefore || 0)'],
    ],
    checks:[
      ['public','next(job({attempt:2}),10)',30],
      ['zero-base','next(job({base:0,attempt:1024,limit:1025}),3)',3],
      ['zero-cap','next(job({cap:0}),10)',10],
      ['zero-limit','schedule([job({limit:0})],[],0)',[['a','stop']]],
      ['at-limit','next(job({attempt:4}),1)',null],
      ['absolute','next(job({attempt:3,cap:6,notBefore:100}),10)',100],
      ['ceiling','next(job({attempt:3,cap:6,notBefore:11}),10)',16],
      ['receipt',"schedule([job({cancelled:true})],[entry('done')],0)",[['a','skip']]],
    ],
  },
  {
    ...base, id:'queue-03', tags:['idempotency','data-integrity','cross-file'],
    prompt:'pending(batch, delivered) 在重放后漏发新修订，也会在同一批次重复发送。投递按 channel、id、数字 rev 精确区分，字符串字段可为空或含任意分隔符。排除已投递与本批重复，保留首次出现的对象、载荷及顺序。不得污染输入或下一次调用。',
    changes:[
      ['lib/key.js','JSON.stringify([item.channel, item.id, item.rev])','item.id',
        "[item.channel,item.id,item.rev].join(':')",'JSON.stringify([item.channel, item.id, item.rev])',
        'JSON.stringify([item.id, item.rev, item.channel])'],
      ['lib/delivery.js','    seen.add(key);','', '    seen.add(key);','    seen.add(key);','    seen.add(deliveryKey(item));'],
    ],
    checks:[
      ['public',"count([event(),event(),event('log',2)])",2],
      ['tuple',"count([event('a:b',1,'c')],[event('a',1,'b:c')])",1],
      ['empty',"count([event('',0),event('',1),event('x',0)])",3],
      ['payload',"pending([{...event(),data:3},event(),event('y')],[]).map(e=>e.data??e.channel)",[3,'y']],
      ['repeat',"(()=>{const b=[event(),event()];return [count(b),count(b),b.length]})()",[1,1,2]],
      ['identity',"(()=>{const e=event();return pending([e],[])[0]===e})()",true],
      ['prior',"count([event(),event('log',2),event('sms')],[event(),event('sms')])",1],
    ],
  },
];
