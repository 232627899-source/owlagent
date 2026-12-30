/* 最小 mock MCP server（仅供离线测试 probeStdioMcp）：从 stdin 读 newline-delimited JSON，
   对 initialize 回 serverInfo，对 tools/list 回 3 个假工具。跑完即删，不进 dist。 */
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === 'initialize') {
      reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-mcp', version: '0.0.1' },
        },
      });
    } else if (msg.method === 'tools/list') {
      reply({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            { name: 'echo', description: '回显', inputSchema: { type: 'object' } },
            { name: 'add', description: '相加', inputSchema: { type: 'object' } },
            { name: 'now', description: '当前时间', inputSchema: { type: 'object' } },
          ],
        },
      });
    }
    // notifications/initialized 等无需回复。
  }
});
function reply(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}
