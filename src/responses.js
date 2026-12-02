'use strict';

// ============================================================
// Responses <-> Chat adapter (for codex CLI)
// 让 codex 的 /v1/responses 请求复用 fc-proxy 现有的 chat 工具调用能力
// ============================================================

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object') return c.text || c.input_text || c.output_text || '';
      return '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

/** responses 请求体 -> chat 请求体 */
function responsesToChat(body) {
  const messages = [];
  // 忽略 instructions + developer 消息：codex 的 CLI 系统提示词超长且含 function-call
  // 话术/工具清单，会与 fc-proxy 注入的极简工具 prompt 冲突、触发 GLM 风控与混乱。
  void body.instructions;

  for (const item of (body.input || [])) {
    if (!item || typeof item !== 'object') continue;
    const t = item.type;
    if (t === 'message') {
      const role = item.role || 'user';
      // 跳过 developer/system：GLM 对长系统提示词敏感，工具 prompt 由 proxy 统一注入
      if (role === 'developer' || role === 'system') continue;
      messages.push({ role: role === 'tool' ? 'tool' : 'user', content: textFromContent(item.content) });
    } else if (t === 'function_call') {
      messages.push({
        role: 'assistant', content: null,
        tool_calls: [{
          id: item.call_id || item.id,
          type: 'function',
          function: { name: item.name, arguments: item.arguments || '{}' },
        }],
      });
    } else if (t === 'function_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: textFromContent(item.output),
      });
    }
  }

  const tools = [];
  for (const t of (body.tools || [])) {
    if (!t || typeof t !== 'object') continue;
    const fn = t.function || t;
    tools.push({
      type: 'function',
      function: {
        name: fn.name,
        description: fn.description || '',
        parameters: fn.parameters || { type: 'object', properties: {} },
      },
    });
  }

  const chat = {
    model: body.model || 'auto',
    messages,
    // GLM 流式输出 <tool_call> 标签会损坏（token 化 bug），强制非流式拿完整结果，
    // 再由 index.js 包装成 responses 流式 SSE 回客户端。
    stream: false,
  };
  if (tools.length) chat.tools = tools;
  if (body.tool_choice && body.tool_choice !== 'auto') chat.tool_choice = body.tool_choice;
  return chat;
}

// ---------- responses SSE 事件构造（已用 codex 实测验证的格式）----------
let _seq = 0;
function evLine(type, obj) {
  const data = { ...obj, type, sequence_number: _seq++ };
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function responseObj(status, output, model) {
  return {
    id: 'resp_' + Math.random().toString(16).slice(2, 26),
    object: 'response', created_at: Math.floor(Date.now() / 1000),
    status, error: null, incomplete_details: null, instructions: null,
    max_output_tokens: null, model, output, parallel_tool_calls: true,
    previous_response_id: null, reasoning: { effort: null, summary: null },
    store: false, temperature: 1.0, text: { format: { type: 'text' } },
    tool_choice: 'auto', tools: [], top_p: 1.0, truncation: 'disabled',
    usage: null, user: null, metadata: {},
  };
}

function createdEvents(model) {
  return evLine('response.created', { response: responseObj('in_progress', [], model) })
       + evLine('response.in_progress', { response: responseObj('in_progress', [], model) });
}

function completedEvent(model, output) {
  return evLine('response.completed', { response: responseObj('completed', output, model) });
}

/**
 * 把下游 chat SSE 的 data 行转成 responses SSE 片段。
 * 返回 { out: string, output: array } —— output 累积用于最后的 completed 事件。
 * state 跨块保存工具调用/文本状态。
 */
function chatChunkToResponses(payload, state, model) {
  let out = '';
  let chunk;
  try { chunk = JSON.parse(payload); } catch { return { out, output: state.output }; }
  if (payload === '[DONE]') return { out, output: state.output, done: true };

  const choices = chunk.choices || [];
  if (!choices.length) return { out, output: state.output };
  const delta = choices[0].delta || {};
  const cmodel = chunk.model || model;

  // 文本增量
  const txt = delta.content;
  if (txt) {
    if (!state.msg) {
      state.msg = { type: 'message', id: 'msg_' + Math.random().toString(16).slice(2, 14),
                    role: 'assistant', content: [], status: 'in_progress' };
      state.msgText = '';
      state.output.push(state.msg);
      out += evLine('response.output_item.added', { output_index: state.output.length - 1, item: state.msg });
    }
    state.msgText += txt;
    out += evLine('response.output_text.delta', {
      output_index: state.output.length - 1, item_id: state.msg.id, delta: txt });
  }

  // 工具调用增量
  for (const tc of (delta.tool_calls || [])) {
    const idx = tc.index || 0;
    while (state.tcs.length <= idx) state.tcs.push({ id: null, name: '', args: '', sent: false, oi: -1 });
    const st = state.tcs[idx];
    const fn = tc.function || {};
    if (tc.id && !st.callId) st.callId = tc.id;
    if (fn.name) st.name = fn.name;
    if (fn.arguments) st.args += fn.arguments;

    if (!st.id && st.callId) st.id = 'fc_' + st.callId;
    if (st.callId && st.name && !st.sent) {
      st.sent = true;
      const item = { type: 'function_call', id: st.id, call_id: st.callId,
                     name: st.name, arguments: '', status: 'in_progress' };
      st.oi = state.output.length;
      state.output.push(item);
      out += evLine('response.output_item.added', { output_index: st.oi, item });
    }
    if (st.sent && fn.arguments) {
      out += evLine('response.function_call_arguments.delta', {
        output_index: st.oi, item_id: st.id, delta: fn.arguments });
    }
  }
  return { out, output: state.output };
}

/** 收尾：把 output items 标记 completed + response.completed */
function finalizeResponses(state, model) {
  let out = '';
  for (let i = 0; i < state.output.length; i++) {
    const item = state.output[i];
    if (item.type === 'message') {
      item.content = [{ type: 'output_text', text: state.msgText || '', annotations: [] }];
      item.status = 'completed';
      out += evLine('response.output_text.done', { output_index: i, item_id: item.id, text: state.msgText || '' });
    } else if (item.type === 'function_call') {
      const st = state.tcs.find(s => s.id === item.id);
      item.arguments = st ? st.args : (item.arguments || '{}');
      item.status = 'completed';
      out += evLine('response.function_call_arguments.done', { output_index: i, item_id: item.id, arguments: item.arguments });
    }
    out += evLine('response.output_item.done', { output_index: i, item });
  }
  out += completedEvent(model, state.output);
  return out;
}

module.exports = {
  responsesToChat,
  createdEvents,
  chatChunkToResponses,
  finalizeResponses,
};
