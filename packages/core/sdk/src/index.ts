/** 独立控制台与语音桥使用的 Mesh SDK。 */
export { connect, type RpcPeer } from '@agent-mesh/infra/ipc'
export { ensure, integer, MeshError } from '@agent-mesh/kernel/errors'
export { consoleError, consoleJson, consoleQuery, handleAssistantHttp, serveAssistantFile, serveConsoleFile } from './console-http.ts'
export { AccessGate, type AccessVerdict, accessToken, type JwksFetcher } from './public-entry.ts'
