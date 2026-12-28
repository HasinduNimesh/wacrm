import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import {
  cancelCandleOrder,
  createCandleOrder,
  extractMentionedProductImages,
  formatCandleCancelReply,
  formatCandleOrderReply,
  parseCandleCancelAction,
  parseCandleOrderAction,
  retrieveCatalogWithMedia,
  retrieveRecentOrdersForPhone,
} from '@/lib/candle/catalog'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { detectInappropriateMessage, INAPPROPRIATE_FLAG_REPLY } from './moderation'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import {
  engineSendMedia,
  engineSendText,
  loadAccountMetaCredentials,
} from '@/lib/flows/meta-send'
import { sendTypingIndicator } from '@/lib/whatsapp/meta-api'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
  /** Meta's wamid of the customer message we're replying to. When set,
   *  a typing indicator (which also marks it read) is shown while the
   *  reply is generated. Optional so older callers keep working. */
  inboundMessageId?: string
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const {
    accountId,
    conversationId,
    contactId,
    configOwnerUserId,
    inboundMessageId,
  } = args

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(accountId)
    if (!config || !config.autoReplyEnabled) return

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) return

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) return
    if (conv.assigned_agent_id) return // a human owns this thread
    if (conv.ai_autoreply_disabled) return // handed off / turned off here
    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound).
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) return

    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) return

    // Zero-cost pre-LLM moderation: if the customer's latest message contains
    // profanity, slurs, or sexually suggestive/inappropriate language, pause the AI
    // immediately (0 LLM tokens spent), flag the thread, and notify the customer.
    const latest = latestUserMessage(messages)
    const mod = detectInappropriateMessage(latest)
    if (mod.flagged) {
      const preview = latest.replace(/\s+/g, ' ').trim().slice(0, 100)
      await db
        .from('conversations')
        .update({
          ai_autoreply_disabled: true,
          ai_handoff_summary: `🚩 Flagged for inappropriate language (${mod.category}) — AI paused to save cost. Message: “${preview}”`,
        })
        .eq('id', conversationId)
        .eq('account_id', accountId)

      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .eq('account_id', accountId)
          .is('assigned_agent_id', null)
      }

      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: INAPPROPRIATE_FLAG_REPLY,
        aiGenerated: true,
      })
      return
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Every gate has passed — we're committed to attempting a reply, so
    // show the customer "typing…" (and mark their message read) while the
    // retrieval + LLM round trips run. Meta clears the indicator after
    // 25 s or when our reply lands, whichever is first, so there's
    // nothing to undo on the handoff / no-text path. Strictly
    // best-effort: a failed indicator must never cost us the reply.
    if (inboundMessageId) {
      await showTypingIndicator(db, accountId, inboundMessageId)
    }

    // Ground the reply in the account's knowledge base, live catalog, and
    // this verified WhatsApp contact's own recent Candle.lk orders.
    const recentCatalogQuery = messages
      .filter((m) => m.role === 'user')
      .slice(-3)
      .map((m) => m.content)
      .join(' ')

    const { data: contactRow } = await db
      .from('contacts')
      .select('phone, name, email')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle()

    const [knowledge, catalogResult, orders] = await Promise.all([
      retrieveKnowledge(db, accountId, config, latest),
      retrieveCatalogWithMedia(recentCatalogQuery || latest),
      retrieveRecentOrdersForPhone(contactRow?.phone),
    ])

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      catalog: catalogResult.lines,
      orders,
    })

    const { text, handoff, usage } = await generateReply({
      config,
      systemPrompt,
      messages,
    })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human. We (a) pause the bot here
      // (sticky until re-enabled), (b) route the conversation to the
      // configured handoff agent — null leaves it in the shared queue —
      // and (c) leave a short internal note so whoever picks it up has
      // context. Assigning fires the `on_conversation_assigned` trigger,
      // which notifies the agent.
      const summary = buildHandoffSummary({
        messages,
        replyCount: conv.ai_reply_count ?? 0,
      })
      await db
        .from('conversations')
        .update({ ai_autoreply_disabled: true, ai_handoff_summary: summary })
        .eq('id', conversationId)
      // Only set the assignee when a target is configured AND the thread
      // isn't already owned — never stomp an existing human assignment.
      if (config.handoffAgentId) {
        await db
          .from('conversations')
          .update({ assigned_agent_id: config.handoffAgentId })
          .eq('id', conversationId)
          .is('assigned_agent_id', null)
      }
      return
    }

    if (
      inboundMessageId &&
      (await hasNewerInbound(db, conversationId, inboundMessageId))
    ) {
      return
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) return

    let outboundText = text
    const { cleanText: afterOrderStrip, orderAction } = parseCandleOrderAction(text)
    const { cleanText, cancelAction } = parseCandleCancelAction(afterOrderStrip)
    if (orderAction) {
      const safeKey = inboundMessageId
        ? `wacrm-${inboundMessageId.replace(/[^a-zA-Z0-9-]/g, '').slice(-48)}`
        : undefined
      const idempotencyKey = safeKey && safeKey.length >= 16 ? safeKey : undefined

      const orderResult = await createCandleOrder({
        action: orderAction,
        fallbackPhone: contactRow?.phone,
        fallbackName: contactRow?.name,
        fallbackEmail: contactRow?.email,
        idempotencyKey,
      })

      if (!orderResult.ok) {
        console.warn('[ai auto-reply] createCandleOrder failed:', orderResult.error)
      }
      const safeOrderError =
        !orderResult.ok && /stock|voucher|address|city|phone|quantity|unavailable/i.test(orderResult.error)
          ? orderResult.error
          : 'Please double-check your items and delivery details, or place your order at https://www.candle.lk'
      outboundText = orderResult.ok
        ? formatCandleOrderReply(orderResult.order)
        : `Sorry, I couldn't place your order right now. ${safeOrderError}`
    } else if (cancelAction) {
      const cancelResult = await cancelCandleOrder({
        action: cancelAction,
        verifiedPhone: contactRow?.phone,
      })
      outboundText = cancelResult.ok
        ? formatCandleCancelReply(cancelResult)
        : cancelResult.error
    } else {
      outboundText = cleanText
    }

    if (!outboundText) return

    const productImages = orderAction || cancelAction
      ? []
      : extractMentionedProductImages(outboundText, catalogResult.products, 3)

    if (productImages.length === 1 && outboundText.length <= 950) {
      try {
        await engineSendMedia({
          accountId,
          userId: configOwnerUserId,
          conversationId,
          contactId,
          kind: 'image',
          link: productImages[0].imageUrl,
          caption: outboundText,
          aiGenerated: true,
        })
        return
      } catch (mediaErr) {
        console.warn('[ai auto-reply] product image send failed, falling back to text:', mediaErr)
      }
    }

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: outboundText,
      aiGenerated: true,
    })

    if (productImages.length >= 2) {
      for (const card of productImages.slice(0, 3)) {
        try {
          await engineSendMedia({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            kind: 'image',
            link: card.imageUrl,
            caption: card.caption,
            aiGenerated: true,
          })
        } catch (mediaErr) {
          console.warn('[ai auto-reply] extra product image send failed:', mediaErr)
        }
      }
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}

async function hasNewerInbound(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
  inboundMessageId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from('messages')
    .select('message_id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'customer')
    .order('created_at', { ascending: false })
    .limit(1)
  if (error || !data || data.length === 0) return false
  return data[0].message_id !== inboundMessageId
}

/**
 * Best-effort "typing…" for the inbound we're about to answer. Swallows
 * every failure (no WhatsApp config, bad token, Meta 4xx) with a warning
 * — the indicator is cosmetic, the reply is not.
 */
async function showTypingIndicator(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  inboundMessageId: string,
): Promise<void> {
  try {
    const { phoneNumberId, accessToken } = await loadAccountMetaCredentials(
      db,
      accountId,
    )
    await sendTypingIndicator({
      phoneNumberId,
      accessToken,
      messageId: inboundMessageId,
    })
  } catch (err) {
    console.warn('[ai auto-reply] typing indicator failed (continuing):', err)
  }
}
