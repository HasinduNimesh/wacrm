import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import { loadAiConfig } from '@/lib/ai/config'
import { retrieveKnowledge } from '@/lib/ai/knowledge'
import {
  parseCandleCancelAction,
  parseCandleOrderAction,
  retrieveCatalogForQuery,
} from '@/lib/candle/catalog'
import { generateReply } from '@/lib/ai/generate'
import { buildSystemPrompt } from '@/lib/ai/defaults'
import { latestUserMessage } from '@/lib/ai/query'
import { detectInappropriateMessage, INAPPROPRIATE_FLAG_REPLY } from '@/lib/ai/moderation'
import { AiError, type ChatMessage } from '@/lib/ai/types'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

// Keep the tested transcript bounded, mirroring the live context window.
const MAX_TURNS = 20

/**
 * POST /api/ai/playground  (agent+)
 *
 * Test-chat with the account's agent WITHOUT touching WhatsApp. Runs the
 * exact same path the auto-reply bot uses — knowledge-base retrieval +
 * `auto_reply` system prompt + the configured provider — so what you see
 * here is what a real customer would get. Reads the config even when the
 * master switch is off (requireActive:false) so you can try it before
 * going live. Stateless: the client sends the running transcript each turn.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`ai-playground:${userId}`, RATE_LIMITS.aiDraft)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    const rawMessages = Array.isArray(body?.messages) ? body.messages : null
    if (!rawMessages) {
      return NextResponse.json({ error: t('ai.messagesRequired') }, { status: 400 })
    }

    const messages: ChatMessage[] = rawMessages
      .filter(
        (m: unknown): m is ChatMessage =>
          !!m &&
          typeof m === 'object' &&
          ((m as ChatMessage).role === 'user' ||
            (m as ChatMessage).role === 'assistant') &&
          typeof (m as ChatMessage).content === 'string' &&
          (m as ChatMessage).content.trim().length > 0,
      )
      .slice(-MAX_TURNS)

    if (messages.length === 0) {
      return NextResponse.json(
        { error: t('ai.sendMessageToTest') },
        { status: 400 },
      )
    }

    const config = await loadAiConfig(accountId, {
      requireActive: false,
    }).catch((err) => {
      console.error('[ai/playground] loadAiConfig error:', err)
      throw new AiError(t('ai.storedKeyUndecryptable'), {
        code: 'key_decrypt_failed',
        status: 400,
      })
    })
    if (!config) {
      return NextResponse.json(
        {
          error: t('ai.noAgentConfigured'),
          code: 'ai_not_configured',
        },
        { status: 400 },
      )
    }

    const latest = latestUserMessage(messages)
    const mod = detectInappropriateMessage(latest)
    if (mod.flagged) {
      return NextResponse.json({ reply: INAPPROPRIATE_FLAG_REPLY, handoff: true })
    }
    const recentCatalogQuery = messages
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => m.content)
      .join(' ')
    const knowledge = await retrieveKnowledge(
      supabase,
      accountId,
      config,
      latest,
    )
    const catalog = await retrieveCatalogForQuery(recentCatalogQuery || latest)
    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      catalog,
    })

    const { text, handoff } = await generateReply({ config, systemPrompt, messages })
    const { cleanText: afterOrderStrip, orderAction } = parseCandleOrderAction(text)
    const { cleanText, cancelAction } = parseCandleCancelAction(afterOrderStrip)
    const reply = orderAction
      ? [
          cleanText,
          `[Order ready to submit on WhatsApp: ${orderAction.items.length} item(s), ${orderAction.paymentMethod === 'online' ? 'Card / PayHere payment link' : 'Cash on Delivery'} to ${orderAction.city || 'Pickup'}${orderAction.voucherCode ? `, Voucher: ${orderAction.voucherCode}` : ''}]`,
        ]
          .filter(Boolean)
          .join('\n\n')
      : cancelAction
        ? [
            cleanText,
            `[Order cancellation ready on WhatsApp: ${cancelAction.orderNumber} (verified by customer's WhatsApp phone)]`,
          ]
            .filter(Boolean)
            .join('\n\n')
        : cleanText
    return NextResponse.json({ reply, handoff })
  } catch (err) {
    if (err instanceof AiError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status },
      )
    }
    return toErrorResponse(err)
  }
}
