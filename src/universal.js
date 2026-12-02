'use strict';

// ============================================================
// Universal conversion engine
// 任意入站协议(chat/responses/anthropic) <-> 任意上游协议(chat/responses/anthropic)
// canonical = OpenAI chat 原生格式，工具注入/解析在 canonical 层做，协议无关。
// ============================================================

const { CODECS, detectInbound } = require('./protocol');
const { markers } = require('./delimiter');
const { toolsToPrompt } = require('./prompt');
const { transformMessages, hasToolHistory } = require('./messages');
const { parseWithRetry } = require('./retry');
const { stripToolErrors } = require('./parser');
const { resolveUpstream, getDefaultUpstreamUrl } = require('./router');
const { estimateMessageTokens, ensureUsage } = require('./tokens');
const { authenticate } = require('./auth');
const { fetchWithRetry } = require('./retry');

// 上游协议：环境变量 UPSTREAM_PROTOCOL 或路由服务里的 protocol 字段，默认 chat
function pickUpstreamProtocol(service, originalBody) {
  if (service && service.protocol && CODECS[service.protocol]) return service.protocol;
  const env = process.env.UPSTREAM_PROTOCOL;
  if (env && CODECS[env]) return env;
  return 'chat';
}

function normalizeContent(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (typeof x === 'string' ? x : (x && typeof x.text === 'string' ? x.text : ''))).join('');
  if (c && typeof c === 'object') return c.text || c.content || '';
  return '';
}

/**
 * 统一入口。req/res 是 Node HTTP 对象。
 */
async function handleUniversal(req, res) {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    const rawBody = Buffer.concat(chunks).toString();

    const authError = authenticate(req);
    if (authError) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: authError, type: 'authentication_error' } }));
      return;
    }

    const inbound = detectInbound(req.url);
    if (!inbound) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    const inCodec = CODECS[inbound];

    let body;
    try { body = JSON.parse(rawBody); }
    catch {
      const errBody = inbound === 'anthropic'
        ? { type: 'error', error: { type: 'invalid_request_error', message: 'invalid json' } }
        : { error: { message: 'invalid json' } };
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(errBody));
      return;
    }

    // 1) 入站 decode -> canonical request
    const can = inCodec.decodeReq(body);
    const model = can.model;

    const requestHasTools = Array.isArray(can.tools) && can.tools.length > 0;
    const requestHasToolHistory = hasToolHistory(can.messages);

    // 2) 解析上游（model 路由），确定上游协议
    const { upstreamUrl, headers: upHeaders, actualModel, service } = resolveUpstream(model, req.headers);
    const upstreamProto = pickUpstreamProtocol(service, body);
    const upCodec = CODECS[upstreamProto];

    // 没有 tools 也没有历史：走纯透传式转换（不注入 prompt）
    const allowedNames = requestHasTools
      ? new Set(can.tools.map(t => (t.function || t).name).filter(Boolean))
      : new Set();

    let msgsForUpstream = can.messages;
    if (requestHasTools) {
      const toolsPrompt = toolsToPrompt(can.tools, can.tool_choice);
      msgsForUpstream = transformMessages(can.messages, toolsPrompt, { hasTools: true });
    }

    // 3) canonical -> 上游协议请求体（强制非流式，绕开 GLM 流式标签 bug）
    const upCan = { ...can, model: actualModel, messages: msgsForUpstream, stream: false };
    const upBodyObj = upCodec.encodeReq(upCan, actualModel);
    const bodyStr = JSON.stringify(upBodyObj);

    const base = upstreamUrl.replace(/\/+$/, '');
    let requestUrl;
    if (upstreamProto === 'chat') requestUrl = base.includes('/chat/completions') ? base : base + upCodec.path;
    else if (upstreamProto === 'anthropic') requestUrl = base.includes('/v1/messages') ? base : base + upCodec.path;
    else requestUrl = base.includes('/v1/responses') ? base : base + upCodec.path;

    const headers = { ...upHeaders };
    headers['content-length'] = Buffer.byteLength(bodyStr).toString();
    if (upstreamProto === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
      delete headers['authorization'];
      if (service && service.api_key) headers['x-api-key'] = service.api_key;
    }

    const promptTokens = estimateMessageTokens(msgsForUpstream);

    try {
      const resp = await fetchWithRetry(requestUrl, {
        method: 'POST', headers, body: bodyStr,
      });

      const respText = await resp.text();
      if (!resp.ok) {
        res.writeHead(resp.status, { 'content-type': 'application/json' });
        res.end(respText);
        return;
      }

      let j;
      try { j = JSON.parse(respText); }
      catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'upstream returned non-json' } }));
        return;
      }

      // 上游 200 但 body 带 code:-1 / error（如 GLM 风控）→ 识别为错误
      if ((j.code === -1 || (j.error && !j.choices && !j.output && !j.content)) && !j.choices && !j.output) {
        const msg = j.message || (j.error && (j.error.message || j.error)) || 'upstream error';
        const errBody = inbound === 'anthropic'
          ? { type: 'error', error: { type: 'api_error', message: msg } }
          : { error: { message: msg, type: 'upstream_error' } };
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify(errBody));
        return;
      }

      // 4) 上游响应 -> canonical chat response
      let canResp = upCodec.decodeResp(j);

      // 5) 工具解析（在 canonical 层，协议无关）
      if (allowedNames.size) {
        const choice = (canResp.choices && canResp.choices[0]) || {};
        const message = choice.message || {};
        const content = normalizeContent(message.content);

        // 上游若已原生返回 tool_calls（带合法 name），直接信任，不重复解析
        const nativeTcs = (message.tool_calls || []).filter(t => t && t.function && t.function.name);
        if (!nativeTcs.length) {
          const callUpstream = async (msgs) => {
            const b = JSON.stringify(upCodec.encodeReq(
              { ...upCan, messages: msgs, stream: false }, actualModel));
            const h = { ...headers, 'content-length': Buffer.byteLength(b).toString() };
            const r = await fetchWithRetry(requestUrl, { method: 'POST', headers: h, body: b });
            const rj = await r.json();
            const cr = upCodec.decodeResp(rj);
            const cm = (cr.choices && cr.choices[0] && cr.choices[0].message) || {};
            return { content: normalizeContent(cm.content) };
          };

          const { calls, cleaned } = await parseWithRetry(
            content, allowedNames, can.tools, msgsForUpstream, callUpstream);

          if (calls.length) {
            message.tool_calls = calls;
            message.content = cleaned || null;
            if (!canResp.choices[0].message) canResp.choices[0].message = message;
            Object.assign(canResp.choices[0].message, { tool_calls: calls, content: cleaned || null });
            canResp.choices[0].finish_reason = 'tool_calls';
          } else {
            canResp.choices[0].message.content = stripToolErrors(content);
          }
        }
      }

      ensureUsage(canResp, promptTokens, '');

      // 6) canonical response -> 出站协议格式（按客户端 stream 决定流式/非流式）
      if (body.stream && inCodec.encodeStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(inCodec.encodeStream(canResp, actualModel));
        res.end();
      } else {
        const outBody = inCodec.encodeResp(canResp, actualModel);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(outBody));
      }
    } catch (e) {
      console.error('[universal] error:', e.message);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'universal: ' + e.message } }));
    }
  });
}

module.exports = { handleUniversal };
