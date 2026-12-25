import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`
export function parseArgs(args) {
  const options = { config: `${homedir()}/.config/agent-mesh/deploy.json`, verifyTimeout: 180000, rescueAfterMs: null, dryRun: false, allowRunning: false }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--help') options.help = true
    else if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--allow-running') options.allowRunning = true
    else if (['--config', '--nodes', '--verify-timeout', '--rescue-after'].includes(arg)) {
      const value = args[++i]
      if (!value || value.startsWith('--')) throw Error(`Missing value for ${arg}`)
      if (arg === '--config') options.config = value
      if (arg === '--nodes') options.nodes = value.split(',')
      const duration = (name) => {
        const match = /^(\d+)(ms|s|m)?$/.exec(value)
        if (!match || !Number(match[1])) throw Error(`Invalid ${name}`)
        return Number(match[1]) * { ms: 1, s: 1000, m: 60000 }[match[2] ?? 's']
      }
      if (arg === '--verify-timeout') options.verifyTimeout = duration('verify timeout')
      if (arg === '--rescue-after') options.rescueAfterMs = duration('rescue delay')
    } else throw Error(`Unknown option: ${arg}`)
  }
  return options
}
export function validateConfig(config) {
  const strings = (value) => Array.isArray(value) && value.length > 0 && value.every((x) => typeof x === 'string' && x.length)
  if (
    !strings(config.cli) ||
    typeof config.remote !== 'string' ||
    !config.remote ||
    typeof config.branch !== 'string' ||
    !config.branch ||
    !Array.isArray(config.nodes) ||
    !config.nodes.length
  )
    throw Error('Invalid deploy config')
  const aliases = new Set()
  for (const node of config.nodes) {
    if (
      typeof node.alias !== 'string' ||
      !node.alias ||
      aliases.has(node.alias) ||
      typeof node.repo !== 'string' ||
      !node.repo ||
      !strings(node.restart) ||
      typeof node.config !== 'string' ||
      !/^(\/|~\/).+/.test(node.config) ||
      (node.local !== undefined && typeof node.local !== 'boolean') ||
      (!node.local && (typeof node.shell !== 'string' || !node.shell)) ||
      (node.rescueSsh !== undefined && (typeof node.rescueSsh !== 'string' || !node.rescueSsh))
    )
      throw Error('Invalid node config')
    aliases.add(node.alias)
  }
  if (config.nodes.filter((node) => node.local).length !== 1) throw Error('Exactly one local repository required')
  if (config.rescueAfterMs !== undefined && !(Number.isSafeInteger(config.rescueAfterMs) && config.rescueAfterMs > 0)) throw Error('Invalid rescueAfterMs')
  return config
}
const localRoot = (path) => (path.startsWith('~/') ? join(homedir(), path.slice(2)) : path)
const repoPath = (path) => (path.startsWith('~/') ? `"$HOME"/${quote(path.slice(2))}` : quote(path))
// 重启前门禁：先在该节点仓库目录跑 config check；|| true 让退出码 1 时仍拿到 stdout 报告。
const configCheckCommand = (node) => `node bin/agent-mesh.mjs config check --config ${repoPath(node.config)} || true`
// 不做安全审计：装完后它还要联网，连不上时会一直重试到超时。
const INSTALL = 'npm ci --no-audit --no-fund --prefer-offline'
// 一次远程 exec 取回节点的全部准备状态：工作区、分支、HEAD、依赖是否与 lock 一致、构建标记。
export function nodeStatusCommand() {
  return `node -e ${quote(`const {execSync}=require('node:child_process');const fs=require('node:fs');const read=p=>{try{return fs.readFileSync(p,'utf8')}catch{return null}};const git=c=>{try{return execSync(c,{encoding:'utf8'}).trim()}catch{return null}};console.log(JSON.stringify({dirty:git('git status --porcelain --untracked-files=no'),branch:git('git branch --show-current'),head:git('git rev-parse HEAD'),deps:(${installedDepsMatch.toString()})(read('package-lock.json'),read('node_modules/.package-lock.json')??'')?'match':'mismatch',commit:(()=>{try{return JSON.parse(read('apps/cli/lib/build-info.json')).commit}catch{return null}})()}));`)}`
}
const GIB = 1024 ** 3
/** 依赖重装、构建和数据库备份之外要留出的余量。 */
export const DISK_MARGIN_BYTES = 2 * GIB
/**
 * 在节点上执行，自成一体，不依赖仓库里的代码（旧版本检出也能跑）。
 * 只给配置时读出磁盘余量和在途任务；再给版本号时备份数据库，并删掉其他版本留下的备份。
 * 同一版本重复部署不覆盖备份：要留的是上一版本最后的数据。
 */
export function nodeData(load, config, version) {
  const fs = load('node:fs')
  const { join } = load('node:path')
  const { DatabaseSync } = load('node:sqlite')
  const { stateDir } = JSON.parse(fs.readFileSync(config, 'utf8'))
  const path = join(stateDir, 'mesh.sqlite')
  const { bavail, bsize } = fs.statfsSync(stateDir)
  const state = { freeBytes: bavail * bsize, databaseBytes: 0, running: 0 }
  if (!fs.existsSync(path)) return state
  state.databaseBytes = fs.statSync(path).size
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=5000')
    const done = ['COMPLETED', 'FAILED', 'CANCELED', 'REJECTED'].map((name) => `'TASK_STATE_${name}'`).join()
    state.running = db.prepare(`SELECT count(*) AS n FROM tasks WHERE state NOT IN (${done})`).get().n
    if (!version) return state
    const prefix = 'mesh.sqlite.pre-'
    const name = prefix + version
    if (!fs.existsSync(join(stateDir, name))) {
      const partial = join(stateDir, `${name}.partial`)
      fs.rmSync(partial, { force: true })
      fs.writeFileSync(partial, '', { mode: 0o600 })
      db.prepare('VACUUM INTO ?').run(partial)
      fs.renameSync(partial, join(stateDir, name))
      state.created = true
    }
    state.backup = name
    state.removed = fs.readdirSync(stateDir).filter((file) => file.startsWith(prefix) && file !== name)
    for (const file of state.removed) fs.rmSync(join(stateDir, file))
    return state
  } finally {
    db.close()
  }
}
export const nodeDataCommand = (node, version) =>
  `node --no-warnings -e ${quote(`console.log(JSON.stringify((${nodeData.toString()})(require,process.argv[1],process.argv[2])))`)} ${repoPath(node.config)}${version ? ` ${quote(version)}` : ''}`
/** 不能部署的原因；可以部署时为 null。 */
export function blockedBy({ freeBytes, databaseBytes, running }, { allowRunning = false } = {}) {
  const needed = DISK_MARGIN_BYTES + databaseBytes
  if (!(freeBytes >= needed)) return `磁盘只剩 ${(freeBytes / GIB).toFixed(1)} GiB，至少需要 ${(needed / GIB).toFixed(1)} GiB`
  if (running && !allowRunning) return `有 ${running} 个任务还没结束，重启会中断它们；等它们结束，或加 --allow-running`
  return null
}
export function nodePlan(node, config, sha = '<SHA>') {
  return {
    alias: node.alias,
    repo: node.repo,
    status: 'one exec: git status, branch, HEAD, lock comparison, build-info commit',
    dependencies: `${INSTALL} unless node_modules/.package-lock.json satisfies package-lock.json`,
    fallback: 'create target-ref bundle, shell push, fetch bundle, verify SHA, remove both bundles',
    verify: 'agents list every 2s; all node entries ready/online at target version/commit; rescue once after 90s',
    check: `cd ${repoPath(node.repo)} && ${nodeStatusCommand()}`,
    preflight: 'free disk and unfinished tasks, before preparing the node and again before restart',
    configCheck: configCheckCommand(node),
    backup: 'copy mesh.sqlite to mesh.sqlite.pre-<version> before restart; remove every other mesh.sqlite.pre-*',
    fetch: `git fetch ${quote(config.remote)} ${quote(config.branch)}`,
    merge: `git merge --ff-only ${quote(sha)}`,
    build: 'npm run build',
    restart: node.local ? node.restart.join('; ') : `nohup sh -c ${quote(`sleep 2; ${node.restart.join('; ')}`)} >/dev/null 2>&1 &`,
  }
}
/** 已装的依赖是否与 lock 一致。只比 node_modules 里的条目，本仓库各包自己的版本号变了不用重装。 */
export function installedDepsMatch(lockText, hiddenText) {
  try {
    const lock = JSON.parse(lockText).packages,
      hidden = JSON.parse(hiddenText).packages
    if (!lock || !hidden || typeof lock !== 'object' || typeof hidden !== 'object' || Array.isArray(lock) || Array.isArray(hidden)) return false
    const same = (key) => lock[key] && hidden[key] && ['version', 'resolved', 'integrity'].every((field) => lock[key][field] === hidden[key][field])
    const installed = (packages) => Object.keys(packages).filter((key) => key.includes('node_modules/'))
    return installed(lock).every((key) => (lock[key].optional && !Object.hasOwn(hidden, key)) || same(key)) && installed(hidden).every(same)
  } catch {
    return false
  }
}
export function verifiedNode(entries, node, sha, version) {
  const rows = entries.filter((row) => row.mesh?.alias === node.alias)
  return rows.length > 0 && rows.every((row) => row.mesh.version === version && row.mesh.commit === sha && ['ready', 'online'].includes(row.status))
}
export function semverCompare(a, b) {
  const parse = (v) =>
    /^(\d+)\.(\d+)\.(\d+)$/
      .exec(v ?? '')
      ?.slice(1)
      .map(Number)
  const x = parse(a),
    y = parse(b)
  if (!x || !y) return null
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
  return 0
}
export function repoSkills(root) {
  const dir = join(root, 'skills')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, 'SKILL.md')))
    .sort()
    .map((name) => {
      const head = /^---\n([\s\S]*?)\n---/.exec(readFileSync(join(dir, name, 'SKILL.md'), 'utf8'))?.[1] ?? ''
      return { name, dir: join(dir, name), version: /^version:\s*(\S+)\s*$/m.exec(head)?.[1] ?? null }
    })
}
// Publish repo skills/ to the shared library when the repo copy is newer, so hosts get the released guidance.
export async function publishSkills(config, skills, { run, log }) {
  const rows = []
  for (const skill of skills) {
    const row = { name: skill.name, repo: skill.version, library: null, action: 'skipped' }
    rows.push(row)
    if (!skill.version) {
      row.reason = 'no version in SKILL.md'
      log(`[skills] ${skill.name} skipped: no version`)
      continue
    }
    try {
      row.library = JSON.parse(await run([...config.cli, 'skill', 'read', skill.name])).currentVersion ?? null
    } catch (error) {
      if (!/Skill not found/.test(error.message)) throw error
    }
    const order = row.library === null ? 1 : semverCompare(skill.version, row.library)
    if (order === null) {
      row.reason = 'unparseable version'
      log(`[skills] ${skill.name} skipped: unparseable version`)
      continue
    }
    if (order < 0) {
      row.reason = 'library is newer than the repo'
      log(`[skills] ${skill.name} library ${row.library} is newer than repo ${skill.version}`)
      continue
    }
    if (order === 0) {
      row.action = 'unchanged'
      continue
    }
    log(`[skills] publish ${skill.name} ${row.library ?? '-'} -> ${skill.version}`)
    const out = JSON.parse(await run([...config.cli, 'skill', 'update', '--name', skill.name, '--package', skill.dir, '--version', skill.version]))
    if (out.error) throw Error(`skill update ${skill.name}: ${out.error}`)
    row.action = 'published'
  }
  return rows
}
export function systemRun(cmd, opts = {}) {
  return new Promise((ok, fail) =>
    execFile(cmd[0], cmd.slice(1), { cwd: opts.cwd, timeout: opts.timeout ?? 60000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.message += `\n${stderr}`
        fail(error)
      } else ok(stdout.trim())
    }),
  )
}
export async function deploy(
  config,
  options,
  { run = systemRun, now = Date.now, sleep = (ms) => new Promise((ok) => setTimeout(ok, ms)), log = (line) => console.error(line) } = {},
) {
  const start = now()
  const result = { ok: false, sha: null, version: null, nodes: [], durationMs: 0 }
  const local = config.nodes.find((node) => node.local)
  const nodes = config.nodes.filter((node) => !options.nodes || options.nodes.includes(node.alias))
  try {
    if (!nodes.length || options.nodes?.some((alias) => !nodes.some((node) => node.alias === alias))) throw Error('Unknown or empty node selection')
    if (options.dryRun) {
      for (const node of nodes) log(`[${node.alias}] plan ${JSON.stringify(nodePlan(node, config))}`)
      return {
        ...result,
        ok: true,
        nodes: nodes.map((node) => ({ alias: node.alias, from: null, synced: 'skip', npmCi: false, built: false, restarted: null, verified: false })),
        dryRun: true,
        plans: nodes.map((node) => nodePlan(node, config)),
        skills: options.nodes
          ? []
          : repoSkills(localRoot(local.repo)).map(({ name, version }) => ({
              name,
              repo: version,
              action: version ? 'publish if newer than library' : 'skip (no version)',
            })),
        durationMs: now() - start,
      }
    }
    const localRun = (cmd, timeout) => run(cmd, { cwd: local.repo, timeout })
    log(`[${local.alias}] determine target`)
    await localRun(['git', 'fetch', config.remote, config.branch])
    const sha = (result.sha = await localRun(['git', 'rev-parse', `${config.remote}/${config.branch}`]))
    const version = (result.version = JSON.parse(await localRun(['git', 'show', `${sha}:package.json`])).version)
    if (!version) throw Error('Target version missing')
    // Remote exec: the CLI prints a JSON envelope and exits 0 even when the remote command fails,
    // so unwrap stdout and turn a non-zero remote exitCode into an error (same contract as local execFile).
    const exec = async (node, command, timeout = 60000) => {
      if (node.local) return run(['sh', '-c', command], { cwd: node.repo, timeout })
      const raw = await run([...config.cli, 'shell', 'exec', node.shell, '--timeout', `${timeout}ms`, '--', `cd ${repoPath(node.repo)} && ${command}`], {
        timeout: timeout + 40000,
      })
      let envelope
      try {
        envelope = JSON.parse(raw)
      } catch {
        throw Error(`[${node.alias}] unexpected shell exec output: ${String(raw).slice(0, 200)}`)
      }
      if (envelope.exitCode !== 0)
        throw Error(
          `[${node.alias}] remote command failed (exit ${envelope.exitCode ?? envelope.exitReason}): ${command}\n${String(envelope.stderr ?? '').slice(0, 500)}`,
        )
      return String(envelope.stdout ?? '').trim()
    }
    // 任何一台不满足就整体停下，三台都不重启。
    const preflight = async (node) => {
      const state = JSON.parse(await exec(node, nodeDataCommand(node)))
      const reason = blockedBy(state, options)
      const row = result.nodes.find((row) => row.alias === node.alias)
      Object.assign(row, { freeBytes: state.freeBytes, running: state.running })
      if (!reason) return
      row.error = reason
      throw Error(`[${node.alias}] ${reason}`)
    }
    const backup = async (node) => {
      const state = JSON.parse(await exec(node, nodeDataCommand(node, version), 240000))
      const row = result.nodes.find((row) => row.alias === node.alias)
      row.backup = state.backup ?? null
      log(
        `[${node.alias}] backup ${state.backup ?? '-'}${state.created ? '' : ' (kept)'}${state.removed?.length ? `, removed ${state.removed.join(' ')}` : ''}`,
      )
    }
    // 远端准备并行，远端 npm ci 串行，避免同时访问 registry。
    let npmCiChain = Promise.resolve()
    const prepare = async (node) => {
      const row = result.nodes.find((row) => row.alias === node.alias)
      try {
        log(`[${node.alias}] prepare`)
        const statusCommand = nodeStatusCommand()
        let status = JSON.parse(await exec(node, statusCommand))
        if (status.dirty) throw Error('Tracked working tree changes')
        if (status.branch !== config.branch) throw Error('Wrong branch')
        row.from = status.head
        if (row.from !== sha) {
          try {
            log(`[${node.alias}] sync github`)
            await exec(node, `git fetch ${quote(config.remote)} ${quote(config.branch)}`)
            if ((await exec(node, `git rev-parse ${quote(`${config.remote}/${config.branch}`)}`)) !== sha) throw Error('Fetched SHA mismatch')
            row.synced = 'github'
          } catch (error) {
            if (node.local) throw error
            log(
              `[${node.alias}] bundle fallback: ${error.message
                .trim()
                .replace(/\s*\n\s*/g, ' / ')
                .slice(0, 300)}`,
            )
            // 远端并行准备，文件名带节点名，互不覆盖。
            const bundle = `/tmp/mesh-deploy-${sha.slice(0, 8)}-${node.alias}.bundle`
            let range = `${config.remote}/${config.branch}`
            try {
              await localRun(['git', 'cat-file', '-e', row.from])
              range = `${row.from}..${sha}`
            } catch {
              /* Full bundle. */
            }
            try {
              // Include the branch ref so the receiving fetch has a named source.
              await localRun([
                'git',
                'bundle',
                'create',
                bundle,
                `${config.remote}/${config.branch}`,
                ...(range === `${config.remote}/${config.branch}` ? [] : [`^${row.from}`]),
              ])
              await run([...config.cli, 'shell', 'push', bundle, `${node.shell}:${bundle}`, '--timeout', '10m'], { timeout: 610000 })
              await exec(
                node,
                `git fetch ${quote(bundle)} ${quote(`refs/remotes/${config.remote}/${config.branch}:refs/remotes/${config.remote}/${config.branch}`)}`,
              )
              if ((await exec(node, `git rev-parse ${quote(`${config.remote}/${config.branch}`)}`)) !== sha) throw Error('Bundle SHA mismatch')
              row.synced = 'bundle'
            } finally {
              let cleanupError
              try {
                await exec(node, `rm -f -- ${quote(bundle)}`)
              } catch (error) {
                cleanupError = error
              }
              await localRun(['rm', '-f', '--', bundle])
              if (cleanupError) throw cleanupError
            }
          }
          await exec(node, `git merge --ff-only ${quote(sha)}`)
          status = JSON.parse(await exec(node, statusCommand))
        }
        if (status.deps !== 'match') {
          log(`[${node.alias}] npm ci`)
          const install = npmCiChain.then(() => exec(node, INSTALL, 600000))
          npmCiChain = install.catch(() => {})
          await install
          row.npmCi = true
        }
        if (status.commit !== sha) {
          log(`[${node.alias}] build`)
          // 构建会重写 build-info，构建后重新取状态核对提交号。
          // 构建输出转 stderr，stdout 只留状态 JSON。
          status = JSON.parse(await exec(node, `npm run build >&2 && ${statusCommand}`, 600000))
          row.built = true
        }
        if (status.commit !== sha) throw Error('Build commit mismatch')
      } catch (error) {
        row.error = error.message
        throw error
      }
    }
    for (const node of nodes) result.nodes.push({ alias: node.alias, from: null, synced: 'skip', npmCi: false, built: false, restarted: null, verified: false })
    log('[preflight] disk and running tasks')
    // 远端 shell exec 用发起机的 CLI。先完成本机准备，避免 CLI 读取正在重装的依赖或还没构建的产物。
    if (nodes.includes(local)) {
      await preflight(local)
      await prepare(local)
    }
    for (const node of nodes) if (!node.local) await preflight(node)
    // 有一台失败也等其余准备完再停，返回的各节点状态才准确。
    const prepared = await Promise.allSettled(nodes.filter((node) => !node.local).map((node) => prepare(node)))
    const failed = prepared.find(({ status }) => status === 'rejected')
    if (failed) throw failed.reason
    for (const node of nodes) await preflight(node)
    const skipped = new Set()
    for (const node of [...nodes.filter((node) => !node.local), ...nodes.filter((node) => node.local)]) {
      log(`[${node.alias}] restart`)
      const row = result.nodes.find((row) => row.alias === node.alias)
      let report = null
      try {
        report = JSON.parse(await exec(node, configCheckCommand(node)))
      } catch {
        /* 无报告按未通过处理。 */
      }
      if (report?.ok !== true) {
        const errors = Array.isArray(report?.errors) && report.errors.length ? report.errors : ['config check did not produce a report']
        row.configCheck = { ok: false, errors }
        row.error = 'config check failed'
        for (const error of errors) log(`[${node.alias}] config check: ${error}`)
        skipped.add(node.alias)
        continue
      }
      row.configCheck = { ok: true, warnings: Array.isArray(report.warnings) ? report.warnings : [] }
      for (const warning of row.configCheck.warnings) log(`[${node.alias}] config check warning: ${warning}`)
      await backup(node)
      await exec(node, nodePlan(node, config, sha).restart)
      row.restarted = node.local ? 'local' : 'mesh'
      if (node.local) {
        const deadline = now() + 60000
        for (;;) {
          try {
            await run([...config.cli, 'whoami'])
            break
          } catch (error) {
            if (now() >= deadline) throw error
            await sleep(1000)
          }
        }
      }
    }
    const pending = nodes.filter((node) => !skipped.has(node.alias))
    if (pending.length) {
      const verificationStart = now()
      const rescued = new Set()
      const rescueAfterMs = options.rescueAfterMs ?? config.rescueAfterMs ?? 90000
      while (now() - verificationStart < options.verifyTimeout) {
        let entries = []
        try {
          const data = JSON.parse(await run([...config.cli, 'agents', 'list']))
          entries = Array.isArray(data) ? data : (data.agents ?? [])
        } catch (error) {
          log(`[verify] ${error.message}`)
        }
        for (const node of pending) {
          const row = result.nodes.find((row) => row.alias === node.alias)
          row.verified = verifiedNode(entries, node, sha, version)
          const seen = entries
            .filter((entry) => entry.mesh?.alias === node.alias)
            .map((entry) => `${entry.mesh.version ?? '-'}/${String(entry.mesh.commit ?? '-').slice(0, 8)}/${entry.status ?? '-'}`)
            .join(' ')
          log(`[${node.alias}] verify ${row.verified ? 'ready' : 'waiting'}${seen ? ` (${seen})` : ''}`)
          if (
            node.rescueSsh &&
            !entries.some((entry) => entry.mesh?.alias === node.alias && entry.mesh.commit === sha) &&
            now() - verificationStart >= rescueAfterMs &&
            !rescued.has(node.alias)
          ) {
            rescued.add(node.alias)
            log(`[${node.alias}] rescue ssh fallback`)
            await run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', node.rescueSsh, node.restart.join('; ')])
            row.restarted = 'rescue'
          }
        }
        if (pending.every((node) => result.nodes.find((row) => row.alias === node.alias).verified)) {
          result.ok = true
          break
        }
        await sleep(2000)
      }
      if (!result.ok) throw Error('Verification timeout')
    }
    if (skipped.size) {
      result.ok = false
      throw Error(`Config check failed: ${[...skipped].join(', ')}`)
    }
    if (!options.nodes) {
      result.ok = false
      result.skills = await publishSkills(config, repoSkills(localRoot(local.repo)), { run, log })
      result.ok = true
    }
  } catch (error) {
    result.error = error.message
    log(`[deploy] ${error.message}`)
  }
  result.durationMs = now() - start
  return result
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseArgs(process.argv.slice(2))
    if (options.help)
      console.log(
        'npm run deploy -- [--config FILE] [--nodes a,b] [--dry-run] [--verify-timeout 180s] [--rescue-after 90s] [--allow-running]\nCheck free disk and unfinished tasks on every node, prepare the selected local node before running remote preparations in parallel (remote npm ci serially), restart remotes then local (each after a database backup; only the latest is kept), verify version/commit; bundle and rescue SSH fallback.\nFull deploys (no --nodes) then publish repo skills/ whose SKILL.md version is newer than the shared library.',
      )
    else {
      const result = await deploy(validateConfig(JSON.parse(readFileSync(options.config, 'utf8'))), options)
      console.log(JSON.stringify(result))
      process.exitCode = result.ok ? 0 : 1
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
