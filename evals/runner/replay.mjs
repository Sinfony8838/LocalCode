// Scripted responses are a protocol test, never model performance data.
// Repeat the identical investigation to distinguish the native and gated paths.
import { controlPatch } from '../verifier/controls.mjs';
import { MODEL } from './budget.mjs';

export async function replay(taskId) {
  const patch = Object.entries(await controlPatch(taskId, taskId === 'cmd-01' ? 'partial' : 'reference'));
  return scriptedActions(patch.map(([path,content]) => ['write_file',{path,content}]), true);
}

export function scriptedActions(steps, explore = false) {
  let parentStep = 0;
  let calls = 0;
  return async raw => {
    const req = JSON.parse(raw);
    const names = req.tools?.map(t => t.function.name) ?? [];
    const child = !names.includes('edit_file');
    const query = ['explore_codebase', {question: '请确认 Option 定义的位置。'}];
    const actions = [
      ...(explore && names.includes('explore_codebase') ? [query, query] : []),
      ...steps,
    ];
    const next = child
      ? (req.messages.some(m => m.role === 'tool') ? null : ['read_file',{path:'lib/option.js',maxLines:20}])
      : actions[parentStep++];
    calls++;
    const delta = next ? { role:'assistant', tool_calls: [{ index:0, id:'offline-' + calls, type:'function',
      function: {name:next[0], arguments:JSON.stringify(next[1])} }] }
      : {role:'assistant',content: child ? 'lib/option.js:1' : '模拟写入完成，交由外部判分。'};
    const chunk = (value, finish_reason) => 'data: ' + JSON.stringify({
      id: 'offline', model: MODEL, object: 'chat.completion.chunk', created: 1,
      choices:[{index:0,delta:value,finish_reason}],
      ...(finish_reason && { usage: {prompt_tokens: 1000,completion_tokens: 100} })
    }) + '\n\n';
    return new Response(chunk(delta,null)+chunk({},next?'tool_calls':'stop')+'data: [DONE]\n\n',
      {headers:{'content-type':'text/event-stream'}});
  };
}
