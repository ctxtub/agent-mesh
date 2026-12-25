// provenance: synthetic CLI for native MCP command and config round-trip tests.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const host = process.argv[2];
const [group, op, ...args] = process.argv.slice(3);
const path = join(process.env.HOME, { claude: '.claude.json', codex: 'codex-fixture.json' }[host]);

if (process.env.MCP_FIXTURE_FAIL === host && op === 'add') {
  console.error('synthetic native command failure');
  process.exit(3);
}
let doc;
try { doc = JSON.parse(readFileSync(path, 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') throw error; doc = { mcpServers: {} }; }
const entries = doc.mcpServers;
const save = () => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(doc));
};
if (host === 'codex' && [group, op, ...args].join(' ') === 'app-server --listen stdio://') {
  let initialized = false;
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'initialize' && params.clientInfo.name === 'agent-mesh') {
      console.log(JSON.stringify({ method: 'remoteControl/status/changed', params: {} }));
      console.log(JSON.stringify({ id, result: {} }));
    } else if (method === 'initialized') {
      initialized = true;
    } else if (initialized && method === 'config/value/write' && params.mergeStrategy === 'replace') {
      entries[/^mcp_servers\.([\w-]+)$/.exec(params.keyPath)[1]] = { type: 'streamable_http', url: params.value.url };
      save();
      console.log(JSON.stringify({ id, result: { status: 'ok' } }));
    } else {
      process.exit(2);
    }
  }
} else if (host === 'codex' && [group, op, ...args].join(' ') === 'mcp list --json') {
  console.log(JSON.stringify(Object.entries(entries).map(([name, entry]) => ({
    name, enabled: true, disabled_reason: null, transport: { ...entry, env: null }, auth_status: 'unknown'
  }))));
} else {
  if (group !== 'mcp' || (host !== 'codex' && args.splice(0, 2).join(' ') !== '-s user')) process.exit(2);
  const [name, token, ...rest] = args;
  if (op === 'remove') delete entries[name];
  else if (op === 'add-json') entries[name] = JSON.parse(token);
  else if (token === '--') entries[name] = { type: 'stdio', command: rest[0], args: rest.slice(1) };
  else process.exit(2);
  // 模拟宿主写入时自动补字段（读回形状与写入不同）。
  if (process.env.MCP_FIXTURE_EXTRA === host && entries[name]) entries[name].startup_timeout_sec = 30;
  save();
}
