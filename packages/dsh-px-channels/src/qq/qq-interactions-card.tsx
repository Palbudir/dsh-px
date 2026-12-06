import { controlStyle } from '../../../shared/ui'
import type { PendingInteraction } from '../core/channel-interactions'
import type { QqFeedbackLocation } from './qq-panel-types'

type ValueChangeEvent = { target: { value: string } }

export function QqInteractionsCard({
  items,
  busy,
  answers,
  onAnswerChange,
  onAction,
  feedbackError,
  feedbackInteraction,
  renderFeedback
}: {
  items: PendingInteraction[]
  busy: boolean
  answers: Record<string, string>
  onAnswerChange: (key: string, value: string) => void
  onAction: (kind: string, fields?: Record<string, unknown>) => Promise<void>
  feedbackError: string
  feedbackInteraction: string
  renderFeedback: (location: QqFeedbackLocation, interactionId?: string) => unknown
}): unknown {
  if (!items.length) {
    return null
  }
  const hasOrphanFeedback = Boolean(feedbackError) && !items.some((item) => item.id === feedbackInteraction)

  return (
    <section className="px-card" aria-label="QQ 待处理请求">
      <h3>待处理请求</h3>
      {hasOrphanFeedback && renderFeedback('interaction')}
      <p className="px-muted">与对应的 QQ 聊天是同一个原生请求；任一处处理后，另一处的旧回复即失效。</p>
      {items.map((item) => (
        <div key={item.id} style={{ borderTop: '1px solid var(--px-border)', padding: '12px 0' }}>
          <strong>
            {item.id} · {item.chatId}
          </strong>
          {renderFeedback('interaction', item.id)}
          <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 'inherit' }}>
            {item.text}
          </pre>
          {item.kind === 'approval' ? (
            <div className="px-actions">
              <button
                style={controlStyle}
                disabled={busy}
                onClick={() => void onAction('answer-interaction', { id: item.id, decision: 'allowed-once' })}
              >
                批准一次
              </button>
              <button
                style={controlStyle}
                disabled={busy}
                onClick={() => void onAction('answer-interaction', { id: item.id, decision: 'rejected' })}
              >
                拒绝
              </button>
            </div>
          ) : (
            item.questions?.map((question, index) => {
              const answerKey = item.id + ':' + index
              const answerValue = answers[answerKey] ?? ''
              return (
                <div key={question.id} style={{ marginTop: 10 }}>
                  <label>
                    {index + 1}. {question.question}
                    {item.answered.includes(index) ? '（已记录，可重新填写）' : ''}
                    <input
                      aria-label={'回答第 ' + (index + 1) + ' 题'}
                      style={{ display: 'block', width: '100%', marginTop: 5 }}
                      value={answerValue}
                      placeholder="选项序号或你的文字"
                      onChange={(e: ValueChangeEvent) => onAnswerChange(answerKey, e.target.value)}
                    />
                  </label>
                  <button
                    style={controlStyle}
                    disabled={busy || !answerValue.trim()}
                    onClick={() =>
                      void onAction('answer-interaction', {
                        id: item.id,
                        question: index + 1,
                        answer: answerValue
                      })
                    }
                  >
                    提交本题
                  </button>
                </div>
              )
            })
          )}
        </div>
      ))}
    </section>
  )
}

export function QqUsageGuide({ sessionModelSelection }: { sessionModelSelection?: boolean }): unknown {
  return (
    <details className="px-card">
      <summary>使用方法与范围</summary>
      <ol style={{ paddingLeft: 22, lineHeight: 1.9 }}>
        <li>准备并登录专用 QQ 桥，填写上面的账号、授权成员、独立工作区和角色。</li>
        <li>保存连接配置，点击“检查已保存的连接”，核对成功后开启接入并保存。</li>
        <li>点击“发测试消息给负责人”，再从你的 QQ 私聊回复一条消息，验证模型回答。</li>
        <li>
          群里 @ 它即可交流。负责人可直接私聊安排任务，或在群内用 <code>/task 内容</code>
          ；群任务结果留在原群，私有资料需明确分享。
        </li>
      </ol>
      <p>
        私聊和每个群分别保存上下文。公共聊天只用公开介绍和共享知识，不能访问角色私有记忆或其他聊天。负责人私聊可使用原生任务和工具权限。
      </p>
      <p>
        负责人命令：<code>/help</code>、<code>/new</code>、<code>/stop</code>、<code>/status</code>
        ；群内用 <code>/newtask</code> 新建任务会话。
      </p>
      <p>
        单个问题卡片可以直接回复选项或文字。工具审批或多个问题按 QQ 卡片中的编号使用 <code>/approve</code>、
        <code>/reject</code>、<code>/answer</code>
        ，也可以在本页“待处理请求”中操作。普通文字不会被误当成工具审批；未回答的请求可通过 <code>
          /stop
        </code>{' '}
        取消。
      </p>
      {sessionModelSelection ? (
        <p>
          <code>/model</code> 选择同档模型；<code>/continue 提供商 模型</code> 新建跨档接续会话，原会话保留。
        </p>
      ) : (
        <p className="px-muted">
          当前宿主尚未提供仅本会话的模型切换接口。QQ 模型切换与接续需先更新配套客户端。
        </p>
      )}
      <p className="px-muted">
        智能回复需要 DSH-PX 和 QQ 桥保持运行。普通账号通过第三方桥接，QQ 版本或登录验证变化可能影响连接。
      </p>
    </details>
  )
}
