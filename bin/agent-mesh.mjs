#!/usr/bin/env node
import { existsSync } from 'node:fs'

const cli = new URL('../apps/cli/lib/index.js', import.meta.url)
if (!existsSync(cli)) {
  console.error(JSON.stringify({ error: '构建产物缺失：请先运行 npm ci && npm run build', code: 'BUILD_REQUIRED' }))
  process.exitCode = 1
} else {
  try {
    const { main } = await import(cli.href)
    process.exitCode = await main()
  } catch (error) {
    console.error(
      JSON.stringify({
        error: error.message,
        code: error.code ?? 'ERROR',
        ...(error.reason ? { reason: error.reason } : {}),
        ...(error.metadata && Object.keys(error.metadata).length > 0 ? { details: error.metadata } : {}),
      }),
    )
    process.exitCode = 1
  }
}
