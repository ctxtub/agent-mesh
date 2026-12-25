/** 帮助文本。 */
import { commandWords } from './args.ts'

const LINES = [
  'agent-mesh start --config FILE',
  'agent-mesh web --config FILE [--port N] (local read-only console)',
  'agent-mesh web --config FILE --public (public entry: HTTPS on console.public.listen behind Cloudflare Access)',
  'agent-mesh config check --config FILE',
  'agent-mesh whoami',
  'agent-mesh agents list',
  'agent-mesh scheduler policy',
  'agent-mesh policy show|history',
  'agent-mesh policy set --file FILE [--note TEXT] (requires --admin-file)',
  'agent-mesh policy rollback VERSION (requires --admin-file)',
  'agent-mesh job list|history',
  'agent-mesh job show ID',
  'agent-mesh job runs [ID] [--limit N] [--before CURSOR]',
  'agent-mesh job set --file FILE [--note TEXT] (requires --admin-file)',
  'agent-mesh job enable ID (requires --admin-file)',
  'agent-mesh job disable ID (requires --admin-file)',
  'agent-mesh job rollback VERSION (requires --admin-file)',
  'agent-mesh job run ID [--slot ISO --confirm-unsent] [--no-deliver] (requires --admin-file)',
  'agent-mesh notify send --title T [--urgency normal|urgent] [--markdown] [--dedupe-key K] (--text S | --input FILE)',
  'agent-mesh assistant try --text S --admin-file FILE',
  'agent-mesh assistant logs [--level error|warn|info] [--page N] --admin-file FILE',
  'agent-mesh assistant persona|rules show|set|reset [--input FILE] --admin-file FILE',
  'agent-mesh notice list [--status unread|acked] [--source S] [--since ISO] [--limit N] [--before CURSOR]',
  'agent-mesh notice read ID',
  'agent-mesh notice ack ID (requires --admin-file)',
  'agent-mesh notice post --source S --title T (--text S | --text-file FILE | stdin) [--urgency normal|urgent] [--markdown] [--file FILE] [--delivery-id ID] [--channel inbox|all|ID] --admin-file FILE',
  'agent-mesh credential list|rotate AGENT (requires --admin-file)',
  'agent-mesh channel list',
  'agent-mesh channel sync',
  'agent-mesh quota list',
  'agent-mesh models list --to NODE/AGENT',
  'agent-mesh run --agent NAME --text TASK [--conversation HANDLE] [--model ID [--provider NAME] [--effort LEVEL]]',
  'agent-mesh task send --to auto|NODE/AGENT --text TASK [--model ID [--provider NAME] [--effort LEVEL]] [--dry-run | --decision REF] [--wait 30s]',
  'agent-mesh task get|cancel|wait|events REF [--compact for get|wait] [--steps N|all --after SEQ --raw for get|wait] [--timeout 10m for wait]',
  'agent-mesh task input REF --text TEXT [--wait 1s] (answer a waiting task or add instructions to a running task that supports steer)',
  'agent-mesh approval respond REF --approval-id ID --decision approve|decline',
  'agent-mesh task list [--limit N] [--cursor N] [--state STATE]',
  'agent-mesh task push endpoint (pre-allowlist this exact callback URL on the sender)',
  'agent-mesh task push create|get|list|delete REF',
  'agent-mesh skill list',
  'agent-mesh skill read NAME_OR_REF [--version V]',
  'agent-mesh skill update --name NAME [--version V] [--mesh-id M] [--agent-id A] [--description D] [--text T | --input FILE | --package DIR | --delete]',
  'agent-mesh skill rollback --name NAME --version V',
  'agent-mesh skill sync',
  'agent-mesh skill reinstall --name NAME [--target NODE/AGENT]',
  'agent-mesh skill install --directory DIR',
  'agent-mesh mcp-lib list',
  'agent-mesh mcp-lib read NAME_OR_REF [--version V]',
  'agent-mesh mcp-lib update --name NAME [--version V] [--mesh-id M] [--agent-id A] [--description D] [--text T | --input FILE | --package DIR | --delete]',
  'agent-mesh mcp-lib rollback --name NAME --version V',
  'agent-mesh mcp-lib sync',
  'agent-mesh mcp-lib reinstall --name NAME [--target NODE/AGENT]',
  'agent-mesh mcp-lib login NAME [--complete URL | --accept] (requires --admin-file; OAuth MCPs; --accept confirms a changed definition)',
  'agent-mesh mcp-lib logout NAME (requires --admin-file)',
  'agent-mesh settings read [--version V]',
  'agent-mesh settings update [--version V] [--mesh-id M] [--agent-id A] (--text T | --input FILE | --delete)',
  'agent-mesh settings rollback --version V',
  'agent-mesh settings sync',
  'agent-mesh settings reinstall [--target NODE/AGENT]',
  'agent-mesh mcp-run NAME [--node-dir DIR] [--host-file FILE]',
  'agent-mesh shell NODE (interactive SSH terminal)',
  'agent-mesh shell exec NODE [--timeout 60s] [--cwd DIR] [--env K=V] [--stdin] [--max-output BYTES] [--timings] -- CMD',
  'agent-mesh shell push LOCAL_FILE NODE:REMOTE_ABS_PATH [--timeout 10m]',
  'agent-mesh shell pull NODE:REMOTE_ABS_PATH LOCAL_FILE [--timeout 10m]',
  'agent-mesh shell sessions',
  'agent-mesh shell kill SESSION_ID',
  'agent-mesh doctor',
  'agent-mesh mcp',
  'agent-mesh mcp-public NAME --config FILE (public entry for cloud MCP clients: mcp.public.NAME behind Cloudflare Access)',
]
const FOOTER = 'Agent Mesh uses the configured host connection; --admin-file is for maintenance only.'
const SHELL_EXEC_NOTE =
  'shell exec: a single argument after -- runs as-is; with several arguments each one is POSIX-quoted, so &&, | and * are passed literally (quote the whole command as one argument to use shell syntax).'

/** 需要显示帮助时返回文本。`shell exec` 的 `--` 之后是远端命令，里面的 --help 不算。 */
export async function helpFor(argv: string[]): Promise<string | undefined> {
  const separator = argv.indexOf('--')
  const own = separator < 0 ? argv : argv.slice(0, separator)
  const scanned = own.includes('shell') && own.includes('exec') ? own : argv
  if (argv.length && !scanned.includes('--help')) return undefined
  const words = commandWords(scanned)
  const lines = [...LINES, ...(await import('./daemon.ts')).pluginCliHelp(), FOOTER]
  const matched = lines.filter((line) => {
    const [program, group, action] = line.split(' ')
    return program === 'agent-mesh' && group === words[0] && (!words[1] || action?.split('|').includes(words[1]))
  })
  const note = words[0] === 'shell' && (!words[1] || words[1] === 'exec') ? [SHELL_EXEC_NOTE] : []
  return [...(matched.length ? matched : lines), ...note].join('\n')
}
