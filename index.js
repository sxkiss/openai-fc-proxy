'use strict';

const http = require('http');
const { PORT, BIND, routes } = require('./src/config');
const { markers } = require('./src/delimiter');
const { handleUniversal } = require('./src/universal');

// ============================================================
// Universal protocol-conversion proxy
//   入站 chat / responses / anthropic
//   -> canonical (OpenAI chat) + 工具注入/解析
//   -> 上游 chat / responses / anthropic（可配置）
//   -> 出站按入站协议编码（流式/非流式）
// ============================================================

const server = http.createServer((req, res) => {
  // 三个入站端点统一走通用引擎
  if (req.method === 'POST' && (
    req.url.includes('/v1/chat/completions') ||
    req.url.includes('/v1/responses') || req.url === '/responses' ||
    req.url.includes('/v1/messages')
  )) {
    return handleUniversal(req, res);
  }
  // 其它请求（/v1/models 等）：简单 404，后续可扩展
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(PORT, BIND, () => {
  const protocols = routes && routes.services
    ? routes.services.map(s => `${s.name}:${s.protocol || 'chat'}`).join(', ')
    : (process.env.UPSTREAM_PROTOCOL || 'chat');
  console.log('');
  console.log('='.repeat(60));
  console.log('  openai-fc-proxy — Universal Protocol Converter');
  console.log('='.repeat(60));
  console.log(`  Listen:       ${BIND}:${PORT}`);
  console.log(`  Inbound:      /v1/chat/completions, /v1/responses, /v1/messages`);
  console.log(`  Upstream:     ${protocols}`);
  console.log(`  Canonical:    OpenAI chat (tools injected via prompt)`);
  console.log(`  Delimiters:   ${markers.TC_START} ... ${markers.TC_END}`);
  console.log('='.repeat(60));
  console.log('');
});
