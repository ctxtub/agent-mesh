/**
 * 用户发来的图片：存成 DSH 附件随消息交给模型，交不了的写明原因；没有会话再用到的文件由这里删掉。
 */
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { imageExtension } from '@agent-mesh/kernel/file-name'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-compaction-image-offload/projection'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'

/** 一轮最多交给模型几张。 */
export const TURN_IMAGES = 9
/**
 * 一次请求最多带几张，超出时从最早的省略起，每次省略 IMAGE_STEP 张。
 * 上限加上一轮的张数，省略到放得下为止，删掉的不会超过原有的，所以本轮的图总在。
 */
export const REQUEST_IMAGES = 12
export const IMAGE_STEP = 4
/** 单张原图的上限，和渠道、网页上传一致。 */
export const IMAGE_BYTES = 30 * 1024 * 1024

const MEDIA_TYPES: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }

export type ImagePart = { type: 'image'; attachment: ImageAttachmentRef }
export interface Admitted {
  parts: ImagePart[]
  /** 没交给模型的图片和原因。 */
  missed: { path: string; reason: string }[]
}

const reasonFor = (code: unknown) =>
  /TOO_LARGE|TOO_MANY_PIXELS/.test(String(code)) ? '图片太大' : code === 'UNSUPPORTED_IMAGE_TYPE' ? '格式不支持，只能看 png、jpg、webp 和 gif' : '读不出来'

/** 日志只记错误码：读写文件的报错里带着图片的路径。 */
export function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && /^\w+$/.test(code) ? code : 'UNKNOWN'
}

/** 逐张存下，一张不行不影响别的。enabled 为 false 表示模型不看图，report 收到错误码。 */
export async function admitImages(store: AttachmentStore, paths: readonly string[], enabled: boolean, report: (code: string) => void): Promise<Admitted> {
  const out: Admitted = { parts: [], missed: [] }
  for (const path of new Set(paths)) {
    const miss = (reason: string) => void out.missed.push({ path, reason })
    if (!enabled) miss('当前模型不能看图')
    else if (out.parts.length === TURN_IMAGES) miss(`一次最多看 ${TURN_IMAGES} 张`)
    else {
      try {
        if ((await stat(path)).size > IMAGE_BYTES) {
          miss('图片太大')
          continue
        }
        const data = await readFile(path)
        const mediaType = MEDIA_TYPES[imageExtension(data) ?? '']
        if (!mediaType) {
          miss(reasonFor('UNSUPPORTED_IMAGE_TYPE'))
          continue
        }
        const [attachment] = await store.saveImages([{ data, mediaType, name: basename(path) }])
        out.parts.push({ type: 'image', attachment })
      } catch (error) {
        const code = codeOf(error)
        report(code)
        miss(reasonFor(code))
      }
    }
  }
  return out
}

export const missedNotice = (missed: Admitted['missed']) =>
  missed.length
    ? `<imageNotice>系统提示：下面的图片没能交给你，你看不到内容。\n${missed.map(({ path, reason }) => `- ${path}：${reason}`).join('\n')}\n需要里面的内容就带上路径派任务去看，并照实告诉用户你没看到和原因，不要猜。</imageNotice>`
    : ''

/** 省略了哪些图片：刚发的，还是以前的。 */
export type Omitted = 'recent' | 'earlier'
export const omittedNotice = (which: Omitted, failure: Failure) =>
  `<imageNotice>系统提示：${which === 'earlier' ? '以前发来的图片现在读不到了' : refused(failure) ? '刚发来的图片被模型的内容审核拦下了' : '模型接口没有收下刚发来的图片'}，你看不到内容。需要里面的内容就带上消息里的图片路径派任务去看，并照实告诉用户你没看到，不要猜。</imageNotice>`

/** 会话里仍会发给模型的图片：消息序号，和它们在消息里的位置。 */
function retained(session: Session, seqs: readonly SessionSeq[] = session.surface.nodes) {
  return seqs.flatMap((seq) => {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message') return []
    const images = (session.deriveEventMessage(event)?.content ?? []).filter((block) => block.type === 'image')
    const indexes = images.flatMap((block, index) => (block.offloaded ? [] : [index]))
    return indexes.length ? [{ seq, indexes, refs: indexes.map((index) => images[index].attachment) }] : []
  })
}

/** 从此不再把这些图片发给模型，换成一句占位文字。没有可省略的返回 false。 */
function omit(session: Session, found: ReturnType<typeof retained>): boolean {
  if (!found.length) return false
  session.append('image/offload', { targets: found.map(({ seq, indexes }) => ({ seq, imageIndexes: indexes })) })
  return true
}
export const omitImages = (session: Session, seqs: readonly SessionSeq[]) => omit(session, retained(session, seqs))

const ATTACHMENT_FAILURE = /^(ATTACHMENT_|INVALID_ATTACHMENT_REF$|IMAGE_REQUEST_TOO_LARGE$)/
const REJECTED = new Set(['INVALID_REQUEST', 'UNSUPPORTED_CONTENT', 'MODEL_UNSUPPORTED', 'CONTENT_REFUSED', 'HTTP_415', 'HTTP_422'])
const MENTIONS_IMAGE = /\b(images?|vision|multi-?modal|modalit(y|ies))\b|图片|图像|视觉|多模态/i
const REFUSES = /support|accept|allow|invalid|unable|cannot|can't|could not|fail|不支持|无法|不能|失败/i

const REVIEWED =
  /(\b|_)safety\b|prohibited_content|\b(blocklist|spii|flagged)\b|prompt blocked|stopped with: sensitive|content[\s_-]?(filter|moderation|policy)|内容审核|敏感(内容|词)/i
/** 密钥、额度、限流和中止，去掉图片也没用。 */
const UNRELATED = new Set([
  ...['AUTH', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID'],
  ...['QUOTA', 'ACCOUNT_QUOTA', 'RATE_LIMIT', 'ABORTED'],
])

export interface Failure {
  code: string
  message: string
}
/** 被模型的内容审核拦下。DSH 没有统一的错误码，Gemini 的只看得出措辞。 */
export const refused = ({ code, message }: Failure) => code === 'CONTENT_REFUSED' || REVIEWED.test(message)
/** 看得出是图片引起的。接口的说法各不相同，请求本身被拒时一律先按图片处理。 */
export const imageFailure = (failure: Failure) => {
  const { code, message } = failure
  return ATTACHMENT_FAILURE.test(code) || REJECTED.has(code) || refused(failure) || (MENTIONS_IMAGE.test(message) && REFUSES.test(message))
}
/** 和图片无关的失败，图片要留着。 */
export const unrelated = (failure: Failure) => UNRELATED.has(failure.code) && !imageFailure(failure)

/** 按有没有答复过分开：最近一次完整答完的轮次之后的都算新图。只调用了工具不算答复。 */
function grouped(session: Session): Record<Omitted, ReturnType<typeof retained>> {
  const answered = session.snapshotEvents().findLast((event) => event.type === 'turn/end' && event.data.reason.kind === 'completed')?.seq ?? -1
  const found = retained(session)
  return { recent: found.filter(({ seq }) => seq > answered), earlier: found.filter(({ seq }) => seq <= answered) }
}

/**
 * 请求失败时省略图片，没有可省略的返回空。认不出原因的失败也先怀疑新图：它还没被成功答复过，留着会让后面每一轮都失败。
 * 看得出是图片的问题时，省略新图还不行再省略以前的；存下的文件读不到时反过来。内容被拦时以前的图已经被收下过，不是原因。
 */
export function omitFailed(session: Session, failure: Failure): Omitted | undefined {
  if (unrelated(failure)) return
  const groups = grouped(session)
  const order: Omitted[] = ATTACHMENT_FAILURE.test(failure.code)
    ? ['earlier', 'recent']
    : imageFailure(failure) && !refused(failure)
      ? ['recent', 'earlier']
      : ['recent']
  return order.find((which) => omit(session, groups[which]))
}
/** 一轮最终失败后省略所有没答复过的图片。 */
export const omitUnanswered = (session: Session) => omit(session, grouped(session).recent)

/** 删掉会话不再用到的图片。请求用的缩略图可以重新生成，有图被删时一起清空。 */
export async function sweepImages(root: string, store: AttachmentStore, session: Session): Promise<void> {
  const keep = new Set(retained(session).flatMap(({ refs }) => refs.map((ref) => store.imageHostPath(ref))))
  const stored = await readdir(join(root, 'attachments'), { recursive: true, withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const unused = stored
    .filter((entry) => entry.isFile())
    .flatMap((entry) => (keep.has(join(entry.parentPath, entry.name)) ? [] : [join(entry.parentPath, entry.name)]))
  if (!unused.length) return
  for (const path of unused) await rm(path, { force: true })
  await rm(join(root, 'cache'), { recursive: true, force: true })
}
