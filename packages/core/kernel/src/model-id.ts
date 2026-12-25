/**
 * 模型标识归一（纯字符串函数，零 I/O、零仓库内依赖）。
 *
 * 模型合并键 modelKey 的规则只在这里定义一次，与宿主插件无关，新宿主、新网关、
 * 官方目录增删模型都不需要改规则：
 * 1. `fusion-` 开头（组合模型）整体保留；
 * 2. 去掉网关与路由前缀：`custom:gateway:`、`anthropic:`、`auto/` 等取最后一个 `:`、`/` 之后，
 *    写成 JSON 数组的 `["提供方","模型"]` 取模型；
 * 3. 小写，`.` 与 `_` 归一为 `-`（`claude-fable-5.1` 与 `claude-fable-5-1` 同键）；
 * 4. 官方目录（models.dev）里本身有这个条目，就原样作为键（如 `claude-opus-5-5-fast`、`qwen3-max`）；
 * 5. 否则从末尾剥离后缀：推理档位（REASONING_EFFORTS）去掉，服务档（SERVICE_TIERS）保留并留在键尾，
 *    遇到其他词立即停止。推理档位不改变按 token 计价，是同一模型；服务档价格不同，是不同的行。
 * 认不出的后缀一律不合并：宁可多出一行，也不把不同模型并成一行。
 */

/** 推理档位后缀：同一模型的不同推理强度，合并。 */
const REASONING_EFFORTS: ReadonlySet<string> = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** 服务档后缀：价格或上下文不同的服务档，保留在合并键里。 */
export const SERVICE_TIERS: ReadonlySet<string> = new Set(['fast', 'priority', 'lightning', 'thinking', '1m'])

/** 给人看的模型名：id 是 JSON 数组 `["提供方","模型"]` 时取模型，其余写法原样返回。 */
export const modelName = (id: string): string => {
  if (!id.startsWith('[')) return id
  try {
    const parts: unknown = JSON.parse(id)
    if (Array.isArray(parts) && parts.length === 2 && parts.every((part) => typeof part === 'string' && part)) return parts[1]
  } catch {
    // 不是合法 JSON，按普通 id 处理。
  }
  return id
}

/** 去掉网关与路由前缀：取最后一个 `:` 再最后一个 `/` 之后的部分。 */
export const tail = (id: string): string => {
  const name = modelName(id)
  const value = name.slice(name.lastIndexOf(':') + 1)
  return value.slice(value.lastIndexOf('/') + 1)
}

/** 归一化：小写，`.` 与 `_` 换成 `-`（元数据索引键与 modelKey 共用）。 */
export const canon = (id: string): string => id.toLowerCase().replace(/[._]/g, '-')

/**
 * 模型合并键。hasOfficial(key) 判断官方目录里是否有该（已归一的）条目；不传则视为都没有。
 * 无副作用；同一输入恒得同一输出。
 */
export function modelKey(id: string, hasOfficial: (key: string) => boolean = () => false): string {
  if (id.startsWith('fusion-')) return canon(id)
  const full = canon(tail(id))
  if (hasOfficial(full)) return full
  const words = full.split('-')
  const tiers: string[] = []
  while (words.length > 1) {
    const last = words[words.length - 1]
    if (REASONING_EFFORTS.has(last)) words.pop()
    else if (SERVICE_TIERS.has(last)) tiers.unshift(words.pop() as string)
    else break
  }
  return [...words, ...tiers].join('-')
}
