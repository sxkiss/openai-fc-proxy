# openai-fc-proxy

[中文](./README.md)

**Universal protocol-conversion proxy** — gives LLMs that don't natively support `tools` full OpenAI / Anthropic / Responses function-calling compatibility.

<div align="center">

<img src="./assets/wechat-reward.png" alt="WeChat reward code" width="240" />

**If this project saved you time, feel free to scan and buy me a coffee ☕**
Donations are entirely voluntary — they unlock nothing and don't affect usage in any way.

</div>

---

## What it does

Many LLM backends (local models, some domestic APIs, self-hosted services) don't support the `tools` / `function calling` parameter. This proxy sits between the client and the model and performs **universal protocol conversion**:

- **Three inbound endpoints**: OpenAI Chat `/v1/chat/completions`, OpenAI Responses `/v1/responses`, Anthropic Messages `/v1/messages`
- **Three upstream protocols**: any of the above can be used as the upstream protocol
- **Full tool-call compatibility**: no matter which protocol the client uses to send tools and which the upstream expects, the proxy converts both ways — injecting tool definitions into the prompt and parsing standard `tool_calls` from the model's text response

In short: **Claude Code, Codex CLI, and any OpenAI SDK client can talk to a plain text-only model and use tools normally.**

## How it works

```
Any inbound protocol             Universal engine                  Any upstream protocol
/v1/chat/completions  ─┐
/v1/responses         ─┼─► decode → canonical chat ──► inject tools ──► encode ──► chat / responses / messages
/v1/messages          ─┘                                   │
                                                           └─ parse tools ←─ decode ←─ upstream response
```

1. Decode the inbound request into a canonical (OpenAI chat) representation
2. Inject tool definitions into the system prompt (minimal neutral format, avoids upstream content filters)
3. Encode and forward the request using the configured upstream protocol
4. Decode the upstream response back to canonical, parse tool calls from text
5. Encode the response in the inbound protocol (streaming and non-streaming both supported)

## Features

- **Three-protocol bidirectional conversion** — any inbound × any upstream combination
- **Tool-call emulation** — plain text models produce standard `tool_calls` / `tool_use` / `function_call`
- **Streaming output** — complete SSE event sequences for all three protocols
- **Configurable upstream protocol** — set per upstream service, defaults to `chat`
- **Multi-upstream routing** — route by model name, with alias support and random selection
- **Tool-parse retry** — automatically re-asks when the upstream omits tool blocks, with schema validation
- **Zero dependencies** — pure Node.js (>=18), no npm install
- **Optional auth** — client key whitelist + custom upstream token

## Quick start

### Docker

```bash
docker compose up -d
```

The image is built by this repo's CI and pushed to GHCR. Compose defaults to the Nanjing University domestic mirror (`ghcr.nju.edu.cn`) — no login needed to pull. Listens on port `3003` (host-mapped to `4200`).

```bash
# Overseas / official registry
FCP_IMAGE=ghcr.io/sxkiss/openai-fc-proxy:latest docker compose up -d
```

> **Image visibility**: GHCR package visibility is separate from the repo. The maintainer must do a one-time switch in Package Settings → Danger Zone → Change visibility → Public; CI pushes stay public afterwards.

### Native Node.js

```bash
node index.js
```

### Client setup

```bash
# OpenAI Chat
curl http://localhost:3003/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"glm5","messages":[{"role":"user","content":"hi"}],"tools":[...]}'

# Anthropic (Claude Code)
# point base_url to http://localhost:3003, protocol = anthropic

# OpenAI Responses (Codex CLI)
# point base_url to http://localhost:3003/v1, wire_api = responses
```

## Configuration

### Environment variables

| Variable | Description | Default |
|:---|:---|:---|
| `PORT` | Listen port | `3003` |
| `BIND` | Listen address | `0.0.0.0` |
| `UPSTREAM_URL` | Single upstream URL (when no routes config) | `http://localhost:11434` |
| `ROUTES_FILE` | Multi-upstream routing config JSON path | empty |
| `UPSTREAM_PROTOCOL` | Global upstream protocol (`chat` / `responses` / `anthropic`) | `chat` |
| `UPSTREAM_DS_TOKEN` | Custom upstream token | empty |
| `CLIENT_KEYS` | Client key whitelist (comma-separated) | empty (no auth) |
| `FC_RETRY_ENABLED` | Retry on tool-parse failure | `false` |
| `FC_RETRY_MAX` | Max retry attempts | `3` |
| `UPSTREAM_RETRY` | Upstream request retries | `1` |
| `UPSTREAM_RETRY_DELAY` | Retry delay (seconds) | `0.5` |

### Multi-upstream routing (routes.json)

```json
{
  "services": [
    {
      "name": "glm",
      "base_url": "http://host.docker.internal:8787",
      "api_key": "sk-local",
      "protocol": "chat",
      "models": ["glm5", "glm-5"],
      "is_default": true
    },
    {
      "name": "anthropic-upstream",
      "base_url": "https://api.example.com",
      "api_key": "sk-xxx",
      "protocol": "anthropic",
      "models": ["claude-sonnet-4"]
    }
  ]
}
```

`protocol` can be `chat` (default), `responses`, or `anthropic`. Model aliases use `alias:actual-model`; requesting an alias randomly picks one upstream.

## Project structure

```
index.js              HTTP entry, unified routing for all three endpoints
src/
  universal.js        Universal orchestration engine (core)
  protocol.js         Three-protocol codecs + outbound streaming wrappers
  anthropic.js        Anthropic Messages protocol adapter
  responses.js        OpenAI Responses protocol adapter
  prompt.js           Tool definitions → system prompt
  parser.js           Tool-call text parsing
  retry.js            Parse retry / upstream retry
  router.js           Multi-upstream routing / model aliases
  messages.js         Message normalization / tool history
  ...                 auth / tokens / schema / think helpers
```

## License

MIT © physics-dimension

Built on the original MIT-licensed [openai-fc-proxy](https://github.com/dimthink/openai-fc-proxy), with universal protocol conversion, Anthropic / Responses endpoints, and configurable upstream protocols added. Original copyright notice in [LICENSE](./LICENSE).
