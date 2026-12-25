import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import { InvestigationStatus } from '../src/renderer/InvestigationStatus';
import { RunTiming } from '../src/renderer/RunSummary';
import { advanceInvestigation as step, emptyInvestigations, readInvestigation } from '../src/shared/investigation-summary';
import { reduceAgentEvent } from '../src/shared/session-events';
import type { SessionView, RunSummary } from '../src/shared/contracts';

const run: RunSummary = {runId:'a', status:'running', startedAt:'', agentMode:'ultra',
  childToolCalls:0, changes:[],changeScope:'file_tools'};
const session: SessionView = {id:'s',title:'',projectId:'p',createdAt:'',updatedAt:'',providerId:'cloud',
  runId:'a',status:'running',runs:[run],messages:[],tools:[]};
const zero = emptyInvestigations(false);
const single = step(zero,{type:'delegation_start',source:'system'});
const mixed = step(single,{type:'delegation_start',source:'model'});
const timing = (r:RunSummary) => renderToStaticMarkup(<RunTiming run={r}/>);

describe('user-facing read-only investigations',()=>{
  it('distinguishes proposals, starts, actual requests including retries and independent outcomes',()=>{
    expect(step(zero,{type:'delegation_proposal',source:'system'})).toBe(zero);
    expect(step(zero,{type:'explore_request_start'})).toBe(zero);
    const requests = step(step(mixed,{type:'explore_request_start'}),{type:'explore_request_start'});
    const limited = step(requests,{type:'delegation_end',status:'fallback',reason:'tool_budget'});
    const done = step(limited,{type:'delegation_end',status:'completed',reason:'verified'});
    expect(done).toEqual({...zero,system:1,model:1,verified:1,limit:1,requests:2});
    const html = timing({...run,status:'completed',investigations:done});
    for(const text of ['只读调查 2 项','引用核验通过 1 项','交回主任务 1 项','子模型请求尝试 2 次','子 Agent 工具调用 0 次'])
      expect(html).toContain(text);
    expect(renderToStaticMarkup(<InvestigationStatus live run={{...run, investigations:limited}}/>)).toContain('正在进行 1 项');
    expect(renderToStaticMarkup(<InvestigationStatus live run={{...run, investigations:done}}/>)).toBe('');
  });

  it('never infers a launch from old tool counts or local request counts from cloud telemetry',()=>{
    expect(timing({...run,childToolCalls:0})).not.toContain('未启动');
    expect(timing({...run,investigations:zero})).toContain('本轮未启动子 Agent');
    const local = step(emptyInvestigations(true),{type:'delegation_start',source:'model'});
    expect(step(local,{type:'explore_request_start'})).toBe(local);
    const html = timing({...run,status:'interrupted',investigations:local});
    expect(html).toContain('结果未知 1 项');
    expect(html).not.toContain('请求尝试');
    expect(timing({...run,agentMode:'off',investigations:single})).not.toContain('只读调查');
  });

  it('projects counters only and never reopens a settled, stale or malformed snapshot',()=>{
    const event = {type:'investigations' as const, runId:'a',sessionId:'s',summary:{...mixed,question:'private'}};
    const next = reduceAgentEvent(session,event);
    expect(next.runs![0].investigations).toEqual(mixed);
    expect(run.investigations).toBeUndefined();
    expect(readInvestigation({...zero,verified:1})).toBeUndefined();
    expect(readInvestigation({...mixed,limit:NaN})).toBeUndefined();
    expect(readInvestigation({...mixed,requests:undefined},mixed)).toBeUndefined();
    expect(reduceAgentEvent(next,{...event,summary:single}).runs![0].investigations).toEqual(mixed);
    expect(reduceAgentEvent(next,{...event,runId:'b'})).toBe(next);
    const done=reduceAgentEvent(next,{type:'settled',sessionId:'s',runId:'a',status:'completed'});
    expect(reduceAgentEvent(done,event)).toBe(done);
  });
});
