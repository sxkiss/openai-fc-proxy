'use strict';

// ============================================================
// Protocol codecs: 三种协议 <-> canonical (OpenAI chat 原生格式)
// canonical request  = { model, messages:[chat格式], tools:[chat格式], stream, ... }
// canonical response = chat 格式 response { choices:[{message:{role,content,tool_calls}}], usage, ... }
//
// 用 chat 原生格式作 canonical，可直接复用 transformMessages / parseWithRetry /
// toolsToPrompt / hasToolHistory 等现有模块，零改动。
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

function tc(id, name, arguments_) {
  return { id, type: 'function', function: { name, arguments: arguments_ } };
}

// ============================================================
// OPENAI CHAT — canonical 本身就是 chat，decode 只做规范化
// ============================================================
function chatToCanonical(body) {
  const messages = (body.messages || []).map(m => {
    const out = { role: m.role, content: textFromContent(m.content) };
    if (Array.isArray(m.tool_calls)) {
      out.tool_calls = m.tool_calls.map(t => tc(
        t.id, t.function && t.function.name, t.function && t.function.arguments));
    }
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    return out;
  });
  const tools = (body.tools || []).map(t => {
    const fn = t.function || t;
    return { type: 'function', function: { name: fn.name, description: fn.description || '', parameters: fn.parameters || { type: 'object', properties: {} } } };
  });
  const req = { model: body.model || 'auto', messages, stream: !!body.stream };
  if (tools.length) req.tools = tools;
  if (body.tool_choice) req.tool_choice = body.tool_choice;
  if (body.max_tokens) req.max_tokens = body.max_tokens;
  return req;
}
// chat encode = identity (canonical 已是 chat)
const canonicalToChat = (can, model) => {
  const req = { model: model || can.model, messages: can.messages, stream: false };
  if (can.tools && can.tools.length) req.tools = can.tools;
  if (can.tool_choice && can.tool_choice !== 'auto') req.tool_choice = can.tool_choice;
  if (can.max_tokens) req.max_tokens = can.max_tokens;
  return req;
};

// ============================================================
// ANTHROPIC /v1/messages
// ============================================================
function anthropicToCanonical(body) {
  const messages = [];
  if (body.system) {
    const sys = typeof body.system === 'string' ? body.system : textFromContent(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }
  for (const msg of (body.messages || [])) {
    const blocks = Array.isArray(msg.content) ? msg.content : [];
    if (msg.role === 'assistant') {
      const toolUses = blocks.filter(b => b && b.type === 'tool_use');
      const text = textFromContent(msg.content);
      if (toolUses.length) {
        messages.push({
          role: 'assistant', content: text || '',
          tool_calls: toolUses.map(b => tc(b.id, b.name, JSON.stringify(b.input || {}))),
        });
      } else messages.push({ role: 'assistant', content: text });
    } else if (msg.role === 'user') {
      const toolResults = blocks.filter(b => b && b.type === 'tool_result');
      if (toolResults.length) {
        for (const tr of toolResults) {
          messages.push({ role: 'tool', content: textFromContent(tr.content), tool_call_id: tr.tool_use_id });
        }
        const other = blocks.filter(b => !(b && b.type === 'tool_result'))
          .map(b => b && b.type === 'text' ? b.text : (typeof b === 'string' ? b : '')).filter(Boolean).join('\n');
        if (other) messages.push({ role: 'user', content: other });
      } else messages.push({ role: 'user', content: textFromContent(msg.content) });
    }
  }
  const tools = (body.tools || []).map(t => ({
    type: 'function', function: {
      name: t.name, description: t.description || '',
      parameters: t.input_schema || { type: 'object', properties: {} },
    },
  }));
  const req = { model: body.model || 'auto', messages, stream: !!body.stream };
  if (tools.length) req.tools = tools;
  if (body.max_tokens) req.max_tokens = body.max_tokens;
  return req;
}

function canonicalToAnthropic(can, model) {
  const messages = can.messages.map(m => {
    if (m.role === 'tool') {
      return { role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }] };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const content = [];
      if (m.content) content.push({ type: 'text', text: m.content });
      for (const t of m.tool_calls) {
        let input = {};
        try { input = typeof t.function.arguments === 'string' ? JSON.parse(t.function.arguments) : (t.function.arguments || {}); } catch {}
        content.push({ type: 'tool_use', id: t.id, name: t.function.name, input });
      }
      return { role: 'assistant', content };
    }
    return { role: m.role, content: m.content };
  });
  const req = { model: model || can.model, messages, stream: false };
  if (can.max_tokens) req.max_tokens = can.max_tokens;
  if (can.tools && can.tools.length) {
    req.tools = can.tools.map(t => ({
      name: t.function.name, description: t.function.description || '',
      input_schema: t.function.parameters || { type: 'object', properties: {} },
    }));
  }
  const sysIdx = messages.findIndex(m => m.role === 'system');
  if (sysIdx >= 0) {
    req.system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
    req.messages = messages.filter(m => m.role !== 'system');
  }
  return req;
}

// ============================================================
// OPENAI RESPONSES /v1/responses
// ============================================================
function responsesToCanonical(body) {
  const messages = [];
  for (const item of (body.input || [])) {
    if (!item || typeof item !== 'object') continue;
    const t = item.type;
    if (t === 'message') {
      const role = item.role || 'user';
      if (role === 'developer' || role === 'system') continue; // codex CLI 长系统提示词干扰
      messages.push({ role: role === 'tool' ? 'tool' : 'user', content: textFromContent(item.content), ...(role === 'tool' && item.call_id ? { tool_call_id: item.call_id } : {}) });
    } else if (t === 'function_call') {
      messages.push({ role: 'assistant', content: '', tool_calls: [tc(item.call_id || item.id, item.name, item.arguments || '{}')] });
    } else if (t === 'function_call_output') {
      messages.push({ role: 'tool', content: textFromContent(item.output), tool_call_id: item.call_id });
    }
  }
  const tools = (body.tools || []).map(t => {
    const fn = t.function || t;
    return { type: 'function', function: { name: fn.name, description: fn.description || '', parameters: fn.parameters || { type: 'object', properties: {} } } };
  });
  const req = { model: body.model || 'auto', messages, stream: !!body.stream };
  if (tools.length) req.tools = tools;
  if (body.tool_choice) req.tool_choice = body.tool_choice;
  return req;
}

function canonicalToResponses(can, model) {
  const input = can.messages.map(m => {
    if (m.role === 'tool') {
      return { type: 'function_call_output', call_id: m.tool_call_id, output: m.content };
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const items = [];
      if (m.content) items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] });
      for (const t of m.tool_calls) {
        items.push({ type: 'function_call', call_id: t.id, name: t.function.name, arguments: t.function.arguments });
      }
      return items;
    }
    return { type: 'message', role: m.role, content: [{ type: 'input_text', text: m.content }] };
  }).flat();
  const req = { model: model || can.model, input, stream: false };
  if (can.tools && can.tools.length) {
    req.tools = can.tools.map(t => ({ type: 'function', name: t.function.name, description: t.function.description || '', parameters: t.function.parameters || { type: 'object', properties: {} } }));
  }
  return req;
}

// ============================================================
// 上游响应 -> canonical chat response
// ============================================================
function chatRespToCanonical(j) {
  return j; // 上游 chat 响应本身就是 canonical
}

function anthropicRespToCanonical(j) {
  const content = j.content || [];
  const text = content.filter(b => b.type === 'text').map(b => b.text || '').join('\n');
  const toolCalls = content.filter(b => b.type === 'tool_use')
    .map(b => tc(b.id, b.name, JSON.stringify(b.input || {})));
  return {
    id: j.id || 'chatcmpl-' + Math.random().toString(16).slice(2),
    object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: j.model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length ? 'tool_calls' : (j.stop_reason === 'max_tokens' ? 'length' : 'stop'),
    }],
    usage: { prompt_tokens: (j.usage && j.usage.input_tokens) || 0, completion_tokens: (j.usage && j.usage.output_tokens) || 0 },
    _upstream: 'anthropic',
  };
}

function responsesRespToCanonical(j) {
  let text = '';
  const toolCalls = [];
  for (const item of (j.output || [])) {
    if (item.type === 'message') text += (item.content || []).map(c => c.text || '').join('');
    else if (item.type === 'function_call') toolCalls.push(tc(item.call_id || item.id, item.name, item.arguments || '{}'));
  }
  return {
    id: j.id || 'chatcmpl-' + Math.random().toString(16).slice(2),
    object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: j.model,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: text || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls.length ? 'tool_calls' : 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0 },
    _upstream: 'responses',
  };
}

// ============================================================
// canonical chat response -> 出站协议格式
// ============================================================
function canonicalToAnthropicResp(can, model) {
  const choice = (can.choices && can.choices[0]) || {};
  const msg = choice.message || {};
  const content = [];
  if (msg.content) content.push({ type: 'text', text: msg.content });
  for (const t of (msg.tool_calls || [])) {
    let input = {};
    try { input = typeof t.function.arguments === 'string' ? JSON.parse(t.function.arguments) : (t.function.arguments || {}); } catch {}
    content.push({ type: 'tool_use', id: t.id, name: t.function.name, input });
  }
  const stop = (msg.tool_calls || []).length ? 'tool_use'
    : (choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn');
  return {
    id: 'msg_' + Math.random().toString(16).slice(2, 28),
    type: 'message', role: 'assistant', model: model || can.model,
    content, stop_reason: stop, stop_sequence: null,
    usage: {
      input_tokens: (can.usage && can.usage.prompt_tokens) || 0,
      output_tokens: (can.usage && can.usage.completion_tokens) || 0,
    },
  };
}

function canonicalToResponsesResp(can, model) {
  const choice = (can.choices && can.choices[0]) || {};
  const msg = choice.message || {};
  const resp = {
    id: 'resp_' + Math.random().toString(16).slice(2, 26),
    object: 'response', created_at: Math.floor(Date.now() / 1000),
    status: 'completed', model: model || can.model,
    output: [], parallel_tool_calls: true, tool_choice: 'auto',
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  };
  if (msg.content) {
    resp.output.push({
      type: 'message', id: 'msg_' + Math.random().toString(16).slice(2, 12),
      role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }
  for (const t of (msg.tool_calls || [])) {
    resp.output.push({
      type: 'function_call', id: 'fc_' + t.id, call_id: t.id,
      name: t.function.name, arguments: t.function.arguments, status: 'completed',
    });
  }
  return resp;
}

// ============================================================
// Registry
// ============================================================
const CODECS = {
  chat: {
    decodeReq: chatToCanonical, encodeReq: canonicalToChat,
    decodeResp: chatRespToCanonical, encodeResp: (can, m) => can, // chat 出站 = canonical
    path: '/v1/chat/completions',
  },
  anthropic: {
    decodeReq: anthropicToCanonical, encodeReq: canonicalToAnthropic,
    decodeResp: anthropicRespToCanonical, encodeResp: canonicalToAnthropicResp,
    path: '/v1/messages',
  },
  responses: {
    decodeReq: responsesToCanonical, encodeReq: canonicalToResponses,
    decodeResp: responsesRespToCanonical, encodeResp: canonicalToResponsesResp,
    path: '/v1/responses',
  },
};

function detectInbound(url) {
  if (url.includes('/v1/responses') || url === '/responses') return 'responses';
  if (url.includes('/v1/messages')) return 'anthropic';
  if (url.includes('/v1/chat/completions')) return 'chat';
  return null;
}

// ============================================================
// 出站流式 SSE 包装（canonical response -> 完整 SSE 字符串）
// 上游统一非流式，拿到完整结果后一次性包装成客户端要的流式格式
// ============================================================
let _sseSeq = 0;
function sseEvent(type, obj) {
  const data = { ...obj, type, sequence_number: _sseSeq++ };
  return `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
}

function chatStream(can, model) {
  const choice = (can.choices && can.choices[0]) || {};
  const msg = choice.message || {};
  const id = can.id || 'chatcmpl-' + Math.random().toString(16).slice(2);
  const m = model || can.model;
  let out = '';
  const chunk = (delta, finish) => JSON.stringify({
    id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: m,
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
  out += `data: ${chunk({ role: 'assistant', content: '' }, null)}\n\n`;
  if (msg.content) out += `data: ${chunk({ content: msg.content }, null)}\n\n`;
  for (const t of (msg.tool_calls || [])) {
    out += `data: ${chunk({ tool_calls: [{ index: 0, id: t.id, type: 'function', function: { name: t.function.name, arguments: t.function.arguments } }] }, null)}\n\n`;
  }
  out += `data: ${chunk({}, (msg.tool_calls || []).length ? 'tool_calls' : 'stop')}\n\n`;
  out += 'data: [DONE]\n\n';
  return out;
}

function anthropicStream(can, model) {
  const j = canonicalToAnthropicResp(can, model);
  let out = '';
  const ev = (type, obj) => `event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`;
  out += ev('message_start', {
    message: { id: j.id, type: 'message', role: 'assistant', content: [], model: j.model,
      stop_reason: null, stop_sequence: null, usage: { input_tokens: j.usage.input_tokens, output_tokens: 0 } },
  });
  let idx = 0;
  for (const b of j.content) {
    if (b.type === 'text') {
      out += ev('content_block_start', { index: idx, content_block: { type: 'text', text: '' } });
      out += ev('content_block_delta', { index: idx, delta: { type: 'text_delta', text: b.text } });
    } else {
      out += ev('content_block_start', { index: idx, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } });
      out += ev('content_block_delta', { index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    }
    out += ev('content_block_stop', { index: idx });
    idx++;
  }
  out += ev('message_delta', { delta: { stop_reason: j.stop_reason, stop_sequence: null }, usage: { output_tokens: j.usage.output_tokens } });
  out += ev('message_stop', {});
  return out;
}

function responsesStream(can, model) {
  const j = canonicalToResponsesResp(can, model);
  const m = j.model;
  let out = '';
  const ro = (status, output) => ({
    id: j.id, object: 'response', created_at: Math.floor(Date.now() / 1000), status,
    error: null, incomplete_details: null, instructions: null, max_output_tokens: null,
    model: m, output, parallel_tool_calls: true, previous_response_id: null,
    reasoning: { effort: null, summary: null }, store: false, temperature: 1.0,
    text: { format: { type: 'text' } }, tool_choice: 'auto', tools: [], top_p: 1.0,
    truncation: 'disabled', usage: null, user: null, metadata: {},
  });
  out += sseEvent('response.created', { response: ro('in_progress', []) });
  out += sseEvent('response.in_progress', { response: ro('in_progress', []) });
  let idx = 0;
  for (const item of j.output) {
    if (item.type === 'message') {
      const text = (item.content || []).map(c => c.text || '').join('');
      out += sseEvent('response.output_item.added', { output_index: idx, item: { type: 'message', id: item.id, role: 'assistant', content: [], status: 'in_progress' } });
      out += sseEvent('response.output_text.delta', { output_index: idx, item_id: item.id, delta: text });
      out += sseEvent('response.output_text.done', { output_index: idx, item_id: item.id, text });
      out += sseEvent('response.output_item.done', { output_index: idx, item });
    } else if (item.type === 'function_call') {
      out += sseEvent('response.output_item.added', { output_index: idx, item: { ...item, arguments: '', status: 'in_progress' } });
      out += sseEvent('response.function_call_arguments.delta', { output_index: idx, item_id: item.id, delta: item.arguments });
      out += sseEvent('response.function_call_arguments.done', { output_index: idx, item_id: item.id, arguments: item.arguments });
      out += sseEvent('response.output_item.done', { output_index: idx, item });
    }
    idx++;
  }
  out += sseEvent('response.completed', { response: ro('completed', j.output) });
  return out;
}

CODECS.chat.encodeStream = chatStream;
CODECS.anthropic.encodeStream = anthropicStream;
CODECS.responses.encodeStream = responsesStream;

module.exports = { CODECS, textFromContent, detectInbound };
