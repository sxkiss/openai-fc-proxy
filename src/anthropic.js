'use strict';

// ============================================================
// Anthropic Messages <-> Chat 适配器
// 让 Anthropic 客户端（Claude Code 等）能用 fc-proxy 的工具调用能力
// /v1/messages (Anthropic) -> 转 chat -> 本机 /v1/chat/completions -> 转回 Anthropic
// ============================================================

/** Anthropic content blocks -> 纯文本 */
function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => {
      if (typeof c === 'string') return c;
      if (c && typeof c === 'object') {
        if (c.type === 'text') return c.text || '';
        if (c.type === 'tool_result') {
          const t = textFromContent(c.content);
          return t;
        }
      }
      return '';
    }).filter(Boolean).join('\n');
  }
  return '';
}

/** Anthropic /v1/messages 请求体 -> chat 请求体 */
function anthropicToChat(body) {
  const messages = [];

  // system 单独字段 -> system message
  if (body.system) {
    const sys = typeof body.system === 'string'
      ? body.system
      : textFromContent(body.system);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const msg of (body.messages || [])) {
    const role = msg.role;
    const content = msg.content;

    if (role === 'assistant') {
      // assistant 消息里可能有 tool_use blocks
      const toolUses = Array.isArray(content)
        ? content.filter(b => b && b.type === 'tool_use')
        : [];
      const text = textFromContent(content);
      if (toolUses.length) {
        messages.push({
          role: 'assistant',
          content: text || null,
          tool_calls: toolUses.map(tu => ({
            id: tu.id,
            type: 'function',
            function: { name: tu.name, arguments: JSON.stringify(tu.input || {}) },
          })),
        });
      } else {
        messages.push({ role: 'assistant', content: text });
      }
    } else if (role === 'user') {
      // user 消息里可能有 tool_result blocks -> chat role:tool
      const blocks = Array.isArray(content) ? content : [];
      const toolResults = blocks.filter(b => b && b.type === 'tool_result');
      if (toolResults.length) {
        for (const tr of toolResults) {
          messages.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: textFromContent(tr.content),
          });
        }
        // user 消息里除 tool_result 外的文本
        const otherText = blocks.filter(b => !(b && b.type === 'tool_result'))
          .map(b => (b && b.type === 'text') ? b.text : (typeof b === 'string' ? b : ''))
          .filter(Boolean).join('\n');
        if (otherText) messages.push({ role: 'user', content: otherText });
      } else {
        messages.push({ role: 'user', content: textFromContent(content) });
      }
    }
  }

  // Anthropic tools -> chat tools
  const tools = [];
  for (const t of (body.tools || [])) {
    tools.push({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    });
  }

  const chat = {
    model: body.model || 'auto',
    messages,
    stream: false, // 绕开 GLM 流式标签损坏 bug，拿完整结果再包装
  };
  if (tools.length) chat.tools = tools;
  return chat;
}

/** chat 非流式响应 -> Anthropic /v1/messages 响应体 */
function chatToAnthropic(chatResp, model) {
  const choice = chatResp.choices && chatResp.choices[0];
  const msg = (choice && choice.message) || {};
  const content = [];
  const text = msg.content;
  if (text && typeof text === 'string' && text.trim()) {
    content.push({ type: 'text', text });
  }

  const toolCalls = msg.tool_calls || [];
  for (const tc of toolCalls) {
    let input = {};
    try {
      input = typeof tc.function.arguments === 'string'
        ? JSON.parse(tc.function.arguments)
        : (tc.function.arguments || {});
    } catch { input = {}; }
    content.push({
      type: 'tool_use',
      id: tc.id,
      name: tc.function.name,
      input,
    });
  }

  const stopReason = toolCalls.length
    ? 'tool_use'
    : (choice && choice.finish_reason === 'length' ? 'max_tokens' : 'end_turn');

  const usage = chatResp.usage || {};
  return {
    id: 'msg_' + Math.random().toString(16).slice(2, 28),
    type: 'message',
    role: 'assistant',
    model: model || chatResp.model || 'glm5',
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens || 0,
      output_tokens: usage.completion_tokens || 0,
    },
  };
}

/** Anthropic 流式 SSE 事件（chat 非流式结果 -> 一次性发出完整流） */
function anthropicStreamEvents(anthropicResp) {
  const ev = (type, obj) => `event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`;
  let out = '';
  const model = anthropicResp.model;

  // message_start
  out += ev('message_start', {
    message: {
      id: anthropicResp.id, type: 'message', role: 'assistant', content: [],
      model, stop_reason: null, stop_sequence: null,
      usage: { input_tokens: anthropicResp.usage.input_tokens, output_tokens: 0 },
    },
  });

  let idx = 0;
  for (const block of anthropicResp.content) {
    if (block.type === 'text') {
      out += ev('content_block_start', { index: idx, content_block: { type: 'text', text: '' } });
      out += ev('content_block_delta', { index: idx, delta: { type: 'text_delta', text: block.text } });
      out += ev('content_block_stop', { index: idx });
    } else if (block.type === 'tool_use') {
      out += ev('content_block_start', {
        index: idx,
        content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
      });
      out += ev('content_block_delta', {
        index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
      });
      out += ev('content_block_stop', { index: idx });
    }
    idx++;
  }

  out += ev('message_delta', {
    delta: { stop_reason: anthropicResp.stop_reason, stop_sequence: null },
    usage: { output_tokens: anthropicResp.usage.output_tokens },
  });
  out += ev('message_stop', {});
  return out;
}

module.exports = { anthropicToChat, chatToAnthropic, anthropicStreamEvents };
