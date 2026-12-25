/** skill、mcp-lib、settings：共享库命令。命令行给人看，读命令总是带上版本记录和安装情况。 */
import { readFileSync } from 'node:fs'
import { ensure, MeshError } from '@agent-mesh/kernel/errors'
import { absolute, defined, type Flags } from './args.ts'
import type { CliGroup, CliRequest } from './request.ts'

const list = (value: string | undefined) =>
  value
    ?.split(',')
    .map((item) => item.trim())
    .filter(Boolean)

/** 要写入的内容：--delete、--text、--input 或 --package 之一。 */
function payload(f: Flags): Flags {
  if (f.delete === true) return { delete: true }
  if (f.text !== undefined) return { text: f.text }
  if (f.input !== undefined) return { text: readFileSync(f.input, 'utf8') }
  ensure(f.package !== undefined, 'Provide --text, --input FILE, --package DIR or --delete')
  return { sourcePath: absolute(f.package) }
}

export function parseLibraryCommand(
  group: 'skill' | 'mcp-lib',
  action: string | undefined,
  ref: string | undefined,
  f: Flags,
): Required<Omit<CliRequest, 'timeoutMs'>> {
  const prefix = group === 'skill' ? 'skill' : 'mcp'
  const request = (args: Flags = {}) => ({ method: `${prefix}.${action}`, args })
  const named = () => ensure(f.name, '--name is required')
  switch (action) {
    case 'read':
      ensure(ref, `${group} read requires a NAME or REF`)
      return request({ ref, ...(f.version ? { version: f.version } : {}), details: true })
    case 'update': {
      ensure(!ref, `${group} update takes no REF; ${prefix === 'skill' ? 'skills are' : 'MCPs are'} keyed by --name`)
      named()
      ensure(
        prefix === 'skill' || ['text', 'input', 'package', 'delete'].filter((key) => f[key] !== undefined).length <= 1,
        'Provide only one of --text, --input FILE, --package DIR or --delete',
      )
      return request(
        defined({
          name: f.name,
          description: f.description || undefined,
          version: f.version || undefined,
          meshIds: list(f['mesh-id']),
          agentIds: list(f['agent-id']),
          ...payload(f),
        }),
      )
    }
    case 'rollback':
      if (prefix === 'mcp' && ref) break
      named()
      ensure(f.version, '--version is required')
      return request({ name: f.name, version: f.version })
    case 'reinstall':
      if (ref) break
      named()
      return request(defined({ name: f.name, target: f.target }))
    case 'list':
      if (ref) break
      return request({ details: true })
    case 'sync':
      if (ref) break
      return request()
    case 'login':
      if (prefix === 'skill') break
      ensure(ref, 'mcp-lib login requires a NAME')
      return request(defined({ name: ref, complete: f.complete, accept: f.accept === true ? true : undefined }))
    case 'logout':
      if (prefix === 'skill') break
      ensure(ref, 'mcp-lib logout requires a NAME')
      return request({ name: ref })
  }
  throw new MeshError(-32602, `Unknown ${group} command`)
}

export function parseSettingsCommand(action: string | undefined, ref: string | undefined, f: Flags): Required<Omit<CliRequest, 'timeoutMs'>> {
  ensure(!ref, 'Settings commands take no positional argument')
  switch (action) {
    case 'read':
      return { method: 'settings.read', args: { version: f.version, details: true } }
    case 'update':
      ensure(['text', 'input', 'delete'].filter((key) => f[key] !== undefined).length === 1, 'Provide exactly one of --text, --input FILE or --delete')
      return {
        method: 'settings.update',
        args: {
          text: f.input === undefined ? f.text : readFileSync(f.input, 'utf8'),
          delete: f.delete,
          version: f.version,
          meshIds: f['mesh-id']?.split(','),
          agentIds: f['agent-id']?.split(','),
        },
      }
    case 'rollback':
      ensure(f.version, '--version is required')
      return { method: 'settings.rollback', args: { version: f.version } }
    case 'sync':
      return { method: 'settings.sync', args: {} }
    case 'reinstall':
      return { method: 'settings.reinstall', args: { target: f.target } }
    default:
      throw new MeshError(-32602, 'Unknown settings command')
  }
}

export const skill: CliGroup = ({ action, ref, flags }) => parseLibraryCommand('skill', action, ref, flags)
export const mcpLib: CliGroup = ({ action, ref, flags }) => parseLibraryCommand('mcp-lib', action, ref, flags)
export const settings: CliGroup = ({ action, ref, flags }) => parseSettingsCommand(action, ref, flags)
