# openai-fc-proxy

[English](./README_EN.md)

**通用协议转换代理** —— 给不原生支持 `tools` 的大模型，补上 OpenAI / Anthropic / Responses 三套标准工具调用协议。

<div align="center">

<img src="./assets/wechat-reward.png" alt="微信赞赏码" width="240" />

**如果这个项目帮到了你，欢迎扫码赞赏一杯咖啡 ☕**
赞赏完全自愿，不解锁任何功能，也不影响任何使用方式。

</div>

---

## 这是什么

很多 LLM 后端（本地模型、部分国内 API、自建服务）不原生支持 `tools` / `function calling` 参数。本代理在客户端和模型之间做一层**通用协议转换**：

- **三个入站端点**：OpenAI Chat `/v1/chat/completions`、OpenAI Responses `/v1/responses`、Anthropic Messages `/v1/messages`
- **三个上游协议**：上面三种任意一种，均可作为上游协议
- **工具调用全兼容**：不管客户端用哪套协议发工具、上游用哪套协议收，代理都能双向转换，工具定义注入 prompt、从模型文本回复里解析出标准 `tool_calls`

换句话说：**Claude Code、Codex CLI、任何 OpenAI SDK 客户端，都能对接一个只会聊天的纯文本模型，并正常使用工具调用。**

## 工作原理

```
任意入站协议                    通用引擎                        任意上游协议
/v1/chat/completions  ─┐
/v1/responses         ─┼─► decode → canonical chat ──► 工具注入 ──► encode ──► chat / responses / messages
/v1/messages          ─┘                                  │
                                                          └─ 工具解析 ←─ decode ←─ 上游响应
```

1. 入站请求解码为统一的 canonical（OpenAI chat 格式）
2. 工具定义注入系统提示词（极简中性格式，规避上游风控）
3. 按配置的上游协议编码请求并转发
4. 上游响应解码回 canonical，从文本中解析工具调用
5. 按入站协议编码响应返回（流式 / 非流式都支持）

## 特性

- **三协议双向转换** — Chat / Responses / Anthropic 任意入站 × 任意上游组合
- **工具调用模拟** — 纯文本模型也能产出标准 `tool_calls` / `tool_use` / `function_call`
- **流式输出** — 三种协议各自的 SSE 事件格式完整还原
- **上游协议可配置** — 每个上游服务单独指定协议，不配默认 `chat`
- **多上游路由** — 按模型名路由到不同服务，支持别名随机选择
- **工具解析重试** — 上游没吐工具块时自动重问，带 schema 校验
- **零依赖** — 纯 Node.js（>=18），无需 npm install
- **可选鉴权** — 客户端 key 白名单 + 上游自定义 token

## 快速开始

### Docker

```bash
docker compose up -d
```

容器镜像由本仓库 CI 自动构建并推送到 GHCR，compose 默认走南京大学国内加速源（`ghcr.nju.edu.cn`），无需登录即可拉取。服务监听 `3003` 端口（宿主机映射 `4200`）。

```bash
# 海外/官方源
FCP_IMAGE=ghcr.io/sxkiss/openai-fc-proxy:latest docker compose up -d
```

> **镜像公开**：GHCR 包可见性与仓库独立，首次需维护者在包 Settings → Danger Zone → Change visibility → Public 做一次性切换，之后 CI 推送会保持公开。

### 原生 Node.js

```bash
node index.js
```

### 客户端接入

```bash
# OpenAI Chat
curl http://localhost:3003/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"glm5","messages":[{"role":"user","content":"你好"}],"tools":[...]}'

# Anthropic（Claude Code）
# base_url 指向 http://localhost:3003，协议选 anthropic

# OpenAI Responses（Codex CLI）
# base_url 指向 http://localhost:3003/v1，wire_api = responses
```

## 配置

### 环境变量

| 变量 | 说明 | 默认 |
|:---|:---|:---|
| `PORT` | 监听端口 | `3003` |
| `BIND` | 监听地址 | `0.0.0.0` |
| `UPSTREAM_URL` | 单上游地址（无 routes 配置时） | `http://localhost:11434` |
| `ROUTES_FILE` | 多上游路由配置 JSON 路径 | 空 |
| `UPSTREAM_PROTOCOL` | 全局上游协议（`chat` / `responses` / `anthropic`） | `chat` |
| `UPSTREAM_DS_TOKEN` | 上游自定义 token | 空 |
| `CLIENT_KEYS` | 客户端 key 白名单（逗号分隔） | 空（不鉴权） |
| `FC_RETRY_ENABLED` | 工具解析失败重试 | `false` |
| `FC_RETRY_MAX` | 最大重试次数 | `3` |
| `UPSTREAM_RETRY` | 上游请求重试次数 | `1` |
| `UPSTREAM_RETRY_DELAY` | 重试间隔（秒） | `0.5` |

### 多上游路由（routes.json）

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

`protocol` 可选 `chat`（默认）、`responses`、`anthropic`。模型别名用 `alias:actual-model` 格式，请求 alias 时随机选一个上游。

## 目录结构

```
index.js              HTTP 入口，三端点统一路由
src/
  universal.js        通用编排引擎（核心）
  protocol.js         三协议编解码 + 出站流式包装
  anthropic.js        Anthropic Messages 协议适配
  responses.js        OpenAI Responses 协议适配
  prompt.js           工具定义 → 系统提示词
  parser.js           工具调用文本解析
  retry.js            解析重试 / 上游重试
  router.js           多上游路由 / 模型别名
  messages.js         消息规范化 / 工具历史
  ...                 鉴权 / token / schema / think 等辅助模块
```

## License

MIT © physics-dimension

本项目基于原作者 MIT 许可的 [openai-fc-proxy](https://github.com/dimthink/openai-fc-proxy) 二次开发，新增通用协议转换、Anthropic / Responses 端点、多上游协议可配置等能力。原版权声明见 [LICENSE](./LICENSE)。
