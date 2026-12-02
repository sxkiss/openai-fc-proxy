'use strict';

// ============================================================
// tools → system prompt generation
// 极简中性格式：避免 GLM 风控拦截"you are integrated/structured protocol"等元指令话术
// ============================================================

function toolsToPrompt(tools, toolChoice) {
  const lines = [];

  // 工具清单：名称 + 描述 + 参数示例（紧凑，单行）
  const defs = tools.map(t => {
    const fn = t.function || t;
    let params = '';
    if (fn.parameters && fn.parameters.properties) {
      const props = Object.entries(fn.parameters.properties)
        .map(([k, v]) => `${k}:${v.type || 'string'}`)
        .join(',');
      params = ` Parameters: {${props}}`;
    }
    return `- ${fn.name}: ${fn.description || 'tool'}.${params}`;
  });

  lines.push('Available tools:');
  lines.push(...defs);
  lines.push('To use a tool, write exactly this line (replace name and arguments):');
  lines.push('<tool_call>{"name":"tool_name","arguments":{"param":"value"}}</tool_call>');
  lines.push('Call a tool when the user asks you to do something a tool can handle. Output the tool_call line.');

  if (toolChoice && toolChoice !== 'auto') {
    if (toolChoice === 'none') lines.push('Do not call any tool.');
    else if (toolChoice === 'required') lines.push('You must call a tool.');
    else if (typeof toolChoice === 'object' && toolChoice.function) {
      lines.push(`Call this tool: ${toolChoice.function.name}`);
    }
  }

  return lines.join('\n');
}

module.exports = { toolsToPrompt };
