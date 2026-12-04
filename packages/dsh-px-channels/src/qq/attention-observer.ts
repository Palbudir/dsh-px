import { ChannelAttentionObserver } from '../core/channel-attention-observer'
import type { QqNotice } from './attention-inbox'

export type { AttentionDecision } from '../core/channel-attention-observer'

export class QqAttentionObserver extends ChannelAttentionObserver<QqNotice> {}
