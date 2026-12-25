import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { MODEL, MODEL_SNAPSHOT, MAX_OUTPUT } from './budget.mjs';

const endpoint = 'https://api.deepseek.com';
function headers() {
  const key = process.env.DEEPSEEK_API_KEY?.trim();
  if (!key || /\s/.test(key)) throw Error('Set DEEPSEEK_API_KEY locally. Do not pass it on the command line.');
  return { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
}
export async function preflight() {
  const res = await fetch(endpoint + '/models', {
    redirect: 'error', signal: AbortSignal.timeout(15000), headers: headers() });
  if (!res.ok) throw Error('DeepSeek preflight HTTP ' + res.status + '. No inference sent.');
  if (!(await res.json()).data?.some(m => m.id === MODEL)) throw Error('Flash model unavailable. No inference sent.');
}
export function deepseekRequest(body, signal) {
  return fetch(endpoint + '/chat/completions', { method: 'POST', redirect: 'error', signal, body, headers: headers() });
}

// No user-supplied URL or credentials cross the worker boundary. The exact same
// gateway handles parent, child, SDK compaction and transport-level retries.
export async function openGateway(ledger, send, privatePaths = [], { observeRequest, requireUsage = false, verifyModel = false } = {}) {
  const token = randomUUID();
  const state = { stop: null, status: null, truncated: 0, usageBlocked: false };
  const active = new Set();
  const server = createServer(async (req, res) => {
    function reject(code, msg) {
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: msg } }));
    }
    if (req.headers.authorization !== 'Bearer ' + token || req.url !== '/v1/chat/completions' || req.method !== 'POST')
      return reject(403, 'Invalid request');
    if (state.stop) return reject(403, state.stop);
    const abort = new AbortController();
    let finished = false;
    let endRequest;
    active.add(abort);
    res.once('close', () => { if (!res.writableFinished) abort.abort(); });
    try {
      let raw = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 600000) throw Error('Oversized body');
      }
      // The SDK can append the absolute cwd to the system message. It includes
      // the trial name, so removing it also prevents disclosing the arm.
      const payload = JSON.parse(raw, (_, value) => {
        if (typeof value !== 'string') return value;
        for (const location of privatePaths) {
          value = value.replaceAll(location, '/workspace').replaceAll(location.replaceAll('\\','/'), '/workspace');
        }
        return value;
      });
      if (payload.model !== MODEL || !payload.stream || !Array.isArray(payload.messages) ||
          payload.tools?.some(t => t.type !== 'function') ||
          payload.messages.some(m => m.content != null && typeof m.content !== 'string' &&
            !(Array.isArray(m.content) && m.content.every(part => part.type === 'text')))) throw Error('Invalid request');
      const body = JSON.stringify({
        model: MODEL, messages: payload.messages, tools: payload.tools, stream: true,
        stream_options: { include_usage: true }, thinking: { type: 'disabled' },
        max_tokens: MAX_OUTPUT, temperature: 0.2, ...(verifyModel ? { parallel_tool_calls: false } : {})
      });
      // Text only. Bound token expansion by UTF-8 bytes, with template overhead
      // per message/tool and a fixed margin. Reject oversize requests locally.
      const bound = Buffer.byteLength(body) + 4096 + 128 * (payload.messages.length + (payload.tools?.length ?? 0));
      // A sibling may have stopped the run while this request body was arriving.
      if (state.stop) return reject(403, state.stop);
      const id = bound <= 600000 ? ledger.reserve(bound, MAX_OUTPUT) : null;
      if (!id) { state.stop = 'budget'; return reject(403, state.stop); }
      let snapshot;
      function settle(usage) {
        if (verifyModel && !snapshot) state.stop ??= 'provider_unidentified';
        if (!ledger.settle(id, usage, verifyModel ? snapshot ?? 'unknown' : undefined) && requireUsage) {
          state.usageBlocked = true;
          state.stop ??= 'budget';
        }
      }
      endRequest = observeRequest?.();
      const upstream = await send(body, AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]));
      state.status = upstream.status;
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if (upstream.status !== 429 || requireUsage) state.stop ??= 'provider_' + upstream.status;
        if (upstream.status === 429 && requireUsage) res.setHeader('x-should-retry', 'false');
        return reject(upstream.status, 'Provider HTTP ' + upstream.status);
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      let pending = '', usage;
      const decoder = new TextDecoder();
      for await (const chunk of upstream.body) {
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const value = line.slice(5).trim();
          if (value === '[DONE]') {
            // The SDK may cancel as soon as it sees this chunk, before HTTP EOF.
            // Persist the receipt first. A missing usage frame still holds the reservation.
            settle(usage);
            res.end(chunk);
            finished = true;
            return;
          }
          if (!value) continue;
          const data = JSON.parse(value);
          if (data.error) throw Error('Stream error');
          if (verifyModel && data.model != null) {
            const name = [MODEL, MODEL_SNAPSHOT].find(v => v.toLowerCase() === String(data.model).toLowerCase());
            if (!name || (snapshot && snapshot !== name)) {
              state.stop ??= 'provider_changed';
              snapshot = 'unknown';
            } else snapshot = name;
          }
          if (data.usage?.prompt_tokens) usage = data.usage;
          if (data.choices?.some(c => c.finish_reason === 'length')) state.truncated++;
        }
        res.write(chunk);
      }
      if (pending.trim() !== 'data: [DONE]') throw Error('Incomplete stream');
      settle(usage);
      res.end();
    } catch {
      // Leaving for-await can reject during iterator cleanup after the SSE response ended.
      if (finished) return;
      state.stop ??= 'transport';
      if (res.headersSent) res.destroy();
      else reject(502, 'Evaluation transport stopped. Check endpoint and budget ledger.');
    } finally { active.delete(abort); endRequest?.(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { state, token, url: 'http://127.0.0.1:' + server.address().port + '/v1',
    close() { for (const ctrl of active) ctrl.abort(); server.close(); server.closeAllConnections(); } };
}
