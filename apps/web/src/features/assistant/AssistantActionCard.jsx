// 决策卡片组件（对话页决策条与任务页待决策共用）：
// 一次一件，多件标「1/N」；多题逐题作答、答完自动提交；支持 approval / single / multi / text 四种题型。
// floating 用于浮在对话上的卡片：题干过长时自己滚动；位置再不够时标题行不动，下面整体滚动。
import { Check } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import MarkdownView from '../../components/MarkdownView.jsx'
import { submitAssistantAnswer } from './assistant-api.js'
import { actionCounterLabel, isRecommendedOption, normalizeActionQuestions, questionStepLabel, recordQuestionAnswer } from './assistant-model.js'

export default function AssistantActionCard({ action, total = 1, floating = false, headerAction, onAnswered }) {
  const actionId = action?.id ?? ''
  const questions = normalizeActionQuestions(action)
  const [step, setStep] = useState(0)
  const [draft, setDraft] = useState({})
  const [multiSelected, setMultiSelected] = useState([])
  const [textValue, setTextValue] = useState('')
  const [rejectMode, setRejectMode] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState('')

  // biome-ignore lint/correctness/useExhaustiveDependencies: 切换到新决策卡时重置全部作答状态
  useEffect(() => {
    setStep(0)
    setDraft({})
    setMultiSelected([])
    setTextValue('')
    setRejectMode(false)
    setSubmitting(false)
    setSubmitted(false)
    setError('')
  }, [actionId])

  if (!action || !actionId) return null

  const currentIndex = Math.min(step, Math.max(0, questions.length - 1))
  const question = questions[currentIndex]
  const counterLabel = actionCounterLabel(total)
  const stepLabel = questionStepLabel(currentIndex, questions.length)
  const isLast = currentIndex >= questions.length - 1
  const locked = submitting || submitted

  const advance = async (value) => {
    if (locked || !question) return
    const next = recordQuestionAnswer(questions, currentIndex, draft, value)
    setDraft(next.answers)
    setError('')
    if (!next.done) {
      setStep(next.nextStep)
      setMultiSelected([])
      setTextValue('')
      setRejectMode(false)
      return
    }
    setSubmitting(true)
    try {
      await submitAssistantAnswer(actionId, next.answers)
      setSubmitted(true)
      await onAnswered?.()
    } catch (err) {
      setError(err?.message ?? '提交失败，请重试')
    } finally {
      setSubmitting(false)
    }
  }

  const toggleMulti = (optionId) => {
    if (locked) return
    setMultiSelected((prev) => (prev.includes(optionId) ? prev.filter((id) => id !== optionId) : [...prev, optionId]))
  }

  const submitMulti = () => {
    if (!question || multiSelected.length === 0) return
    const ordered = question.options.map((o) => o.id).filter((id) => multiSelected.includes(id))
    void advance(ordered.length > 0 ? ordered : multiSelected)
  }

  const submitText = () => {
    const trimmed = textValue.trim()
    if (!trimmed) return
    void advance(trimmed)
  }

  const submitReject = () => {
    const reason = textValue.trim()
    void advance(reason ? { approve: false, reason } : { approve: false })
  }

  return (
    <section
      data-assistant-action={actionId}
      className="flex min-h-0 flex-col gap-3 overflow-hidden rounded-xl border border-warn-ring bg-panel p-3 shadow-card dark:bg-card"
    >
      <div className="flex min-w-0 shrink-0 items-center gap-2 text-ui-caption leading-5">
        <i aria-hidden="true" className="size-2 shrink-0 rounded-full bg-warn-dot" />
        <span className="shrink-0 font-semibold text-warn tabular-nums">{counterLabel ? `等你决定 ${counterLabel}` : '等你决定'}</span>
        {action.title ? <span className="min-w-0 flex-1 truncate font-medium text-foreground">{action.title}</span> : <span className="flex-1" />}
        {stepLabel && !submitted ? <span className="shrink-0 text-muted-foreground tabular-nums">{stepLabel}</span> : null}
        {headerAction}
      </div>

      {submitted ? (
        <div className="flex items-center gap-1.5 text-ui font-medium text-ok">
          <Check className="size-4 shrink-0" aria-hidden="true" />
          <span>已提交</span>
        </div>
      ) : question ? (
        <div className={cn('flex flex-col gap-2', floating && 'min-h-0 overflow-y-auto overscroll-contain [&>*]:shrink-0')}>
          {question.prompt ? (
            <div className={floating ? 'max-h-[24dvh] overflow-y-auto overscroll-contain' : undefined}>
              <MarkdownView text={question.prompt} />
            </div>
          ) : null}

          {question.kind === 'approval' ? (
            rejectMode ? (
              <div className="flex flex-col gap-2">
                <Input
                  type="text"
                  value={textValue}
                  disabled={locked}
                  placeholder="不同意的理由（可不填）"
                  onChange={(e) => setTextValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      submitReject()
                    }
                  }}
                />
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={locked}
                    className="flex-1"
                    onClick={() => {
                      setRejectMode(false)
                      setTextValue('')
                    }}
                  >
                    取消
                  </Button>
                  <Button type="button" size="sm" disabled={locked} className="flex-1" onClick={submitReject}>
                    {isLast ? '提交' : '下一题'}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={locked} className="flex-1" onClick={() => setRejectMode(true)}>
                  不同意
                </Button>
                <Button type="button" size="sm" disabled={locked} className="flex-1" onClick={() => void advance({ approve: true })}>
                  同意
                </Button>
              </div>
            )
          ) : null}

          {question.kind === 'single' ? (
            <div className="flex flex-col gap-1.5">
              {question.options.map((opt) => {
                const recommended = isRecommendedOption(question, opt)
                return (
                  <Button
                    key={opt.id}
                    type="button"
                    variant="outline"
                    disabled={locked}
                    onClick={() => void advance(opt.id)}
                    className={cn(
                      'assistant-option min-h-9 w-full justify-between whitespace-normal px-3 py-2 text-left font-normal',
                      recommended && 'border-warn-dot/60 bg-warn-bg/40 hover:bg-warn-bg/70',
                    )}
                  >
                    <span className="break-words text-ui-body text-foreground">{opt.label}</span>
                    {recommended ? (
                      <Badge variant="warn" className="ml-2 shrink-0">
                        推荐
                      </Badge>
                    ) : null}
                  </Button>
                )
              })}
            </div>
          ) : null}

          {question.kind === 'multi' ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1.5">
                {question.options.map((opt) => {
                  const checked = multiSelected.includes(opt.id)
                  const recommended = isRecommendedOption(question, opt)
                  return (
                    <Button
                      key={opt.id}
                      type="button"
                      variant="outline"
                      disabled={locked}
                      aria-pressed={checked}
                      onClick={() => toggleMulti(opt.id)}
                      className={cn(
                        'assistant-option min-h-9 w-full justify-start gap-2 whitespace-normal px-3 py-2 text-left font-normal',
                        checked && 'border-primary/60 bg-brand-soft',
                      )}
                    >
                      <Checkbox checked={checked} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />
                      <span className="flex-1 break-words text-ui-body text-foreground">{opt.label}</span>
                      {recommended ? (
                        <Badge variant="warn" className="shrink-0">
                          推荐
                        </Badge>
                      ) : null}
                    </Button>
                  )
                })}
              </div>
              <div className="flex justify-end">
                <Button type="button" size="sm" disabled={locked || multiSelected.length === 0} onClick={submitMulti}>
                  {isLast ? '提交' : '下一题'}
                </Button>
              </div>
            </div>
          ) : null}

          {question.kind === 'text' ? (
            <div className="flex items-center gap-2">
              <Input
                type="text"
                value={textValue}
                disabled={locked}
                placeholder="输入回复"
                className="min-w-0 flex-1"
                onChange={(e) => setTextValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    submitText()
                  }
                }}
              />
              <Button type="button" size="sm" disabled={locked || !textValue.trim()} onClick={submitText}>
                {isLast ? '提交' : '下一题'}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {error ? <div className="text-ui-caption text-bad">{error}</div> : null}
    </section>
  )
}
