/** 凭据登记：谁签发、谁持有、放在哪、怎么轮换。只有元数据，不含密钥内容。 */
import type { EnvironmentAuthorization } from '@agent-mesh/contracts/planes'

/** Mesh 自己的凭据；宿主的凭据由各适配包在清单里声明。 */
const CREDENTIALS = {
  'agent-identity': [
    'Agent 身份',
    '本机签发',
    '本节点守护',
    '本机 Agent 与守护',
    'agents.<id>.hostFile 或 mesh.json 同目录 <id>-host.json',
    '私有普通文件',
    'credential rotate <agent>',
  ],
  operator: ['Operator 身份', '本机签发', '本节点守护', '本机运维与守护', 'stateDir/operator.json', '私有普通文件', '停机替换后由守护重新签发'],
  'mesh-env': ['环境凭证文件', '本机配置', '节点运维', '本节点守护', 'mesh.json 同目录 mesh.env', '私有普通文件且属主为运行用户', '节点运维更新引用值'],
  'peer-token': ['节点间令牌', '节点间', '双方节点运维', '通信双方节点', 'mesh.env 中的节点间令牌引用', '随 mesh.env', '通信双方协调更新'],
  'config-secret': [
    '第三方服务密钥',
    '第三方',
    '服务提供方',
    '本节点守护',
    'mesh.json 里写成 env:NAME 或 envfile:<路径>#NAME 的引用',
    '私有普通文件',
    '服务侧签发后更新引用的文件',
  ],
  'skill-env': [
    '技能 .env',
    '中心下发',
    '第三方或技能发布方',
    '主库及适用节点和宿主',
    '技能包、节点副本和宿主安装目录中的 .env',
    '私有普通文件',
    '发布新技能版本',
  ],
  'mcp-env': ['MCP .env', '中心下发', '第三方或 MCP 发布方', '主库及适用节点', 'MCP 包和节点副本中的 .env', '私有普通文件', '发布新 MCP 版本'],
  'mcp-auth': [
    'MCP 登录令牌',
    '主节点独有',
    'OAuth 服务',
    '主节点',
    'stateDir/credentials/mcp/<名称>.json',
    '私有普通文件',
    '自动刷新；失效后用 mcp-lib login 重新登录',
  ],
  'tls-key': ['TLS 私钥', '本机配置', '节点运维', '本节点 HTTP 服务', 'tls.keyFile', '私有文件', '替换密钥及配套证书'],
  'shell-ca': [
    'Shell CA 私钥',
    '本机签发',
    '本节点守护或节点运维',
    '目标节点',
    'shell.caKeyFile 或 stateDir/shell/ca',
    '私有文件',
    '更换 CA 并同步 SSH 信任配置',
  ],
  'shell-key': [
    'Shell 会话私钥',
    '本机签发',
    '发起侧 CLI 或守护',
    '发起节点',
    '临时 mesh-shell-*/id 或 stateDir/shell/mux/<连接>/id',
    '私有文件',
    '每次登录重新生成，连上后删除',
  ],
  'shell-cert': [
    'Shell 会话证书',
    '本机签发',
    '目标节点 Shell CA',
    '发起侧 CLI 或守护',
    '与 Shell 会话私钥同一目录',
    '私有目录',
    '每次登录重新签发，连上后删除',
  ],
} as const

export type CredentialId = keyof typeof CREDENTIALS

/** 宿主凭据：字段与登记表一致，另带位置检查和授权状态的读取方法。 */
export interface HostCredential {
  id: string
  name: string
  category: string
  issuer: string
  holder: string
  permissions: string
  rotation: string
  locate(stateDir: string): { location: string; status: 'ok' | 'missing' | 'too-open' }
  /** 授权的状态和到期时间，供控制台显示；没有有效期的凭据不提供。 */
  observe?(stateDir: string): EnvironmentAuthorization
}

export const CREDENTIAL_REGISTRY = Object.entries(CREDENTIALS).map(([id, [name, category, issuer, holder, location, permissions, rotation]]) => ({
  id: id as CredentialId,
  name,
  category,
  issuer,
  holder,
  location,
  permissions,
  rotation,
}))
