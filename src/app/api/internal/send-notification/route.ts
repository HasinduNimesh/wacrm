import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { engineSendText, loadAccountMetaCredentials } from '@/lib/flows/meta-send'
import { persistBotMessage } from '@/lib/whatsapp/engine-send'
import { MetaApiError, sendTemplateMessage } from '@/lib/whatsapp/meta-api'

export const dynamic = 'force-dynamic'

const NO_STORE = {
  'Cache-Control': 'private, no-store, max-age=0',
  Pragma: 'no-cache',
}

function json(body: unknown, status: number) {
  return NextResponse.json(body, { status, headers: NO_STORE })
}

function bearerMatches(header: string | null, secret: string): boolean {
  if (!header) return false
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!match) return false
  const a = createHash('sha256').update(match[1]).digest()
  const b = createHash('sha256').update(secret).digest()
  return timingSafeEqual(a, b)
}

function normalizeSriLankaPhone(raw: unknown): string {
  if (typeof raw !== 'string' && typeof raw !== 'number') return ''
  let digits = String(raw).replace(/\D/g, '')
  if (digits.startsWith('00')) digits = digits.slice(2)
  else if (digits.startsWith('0')) digits = '94' + digits.slice(1)
  if (digits.startsWith('940') && digits.length === 12) digits = '94' + digits.slice(3)
  if (digits.length === 9) digits = '94' + digits
  return digits.length >= 10 && digits.length <= 15 ? digits : ''
}

/**
 * Private endpoint for Candle.lk (web & admin) to send automated WhatsApp
 * notifications (TransExpress delivery updates, 14-day review/recycle reminders,
 * and Back-in-Stock alerts) via the connected Candle.lk WhatsApp Business number.
 *
 * Auth: Authorization: Bearer <CANDLE_CATALOG_API_SECRET>
 */
export async function POST(request: Request) {
  const secret = process.env.CANDLE_CATALOG_API_SECRET?.trim()
  if (!secret || secret.length < 32) {
    return json({ error: 'not_configured' }, 503)
  }
  if (!bearerMatches(request.headers.get('authorization'), secret)) {
    return json({ error: 'unauthorized' }, 401)
  }

  const body = await request.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return json({ error: 'Invalid JSON payload' }, 400)
  }

  const raw = body as Record<string, unknown>
  const phone = normalizeSriLankaPhone(raw.phone)
  const recipientName =
    typeof raw.recipientName === 'string' ? raw.recipientName.trim().slice(0, 80) : ''
  const templateName =
    typeof raw.templateName === 'string' ? raw.templateName.trim().slice(0, 80) : ''
  const language =
    typeof raw.language === 'string' && raw.language.trim() ? raw.language.trim() : 'en_US'
  const templateParams = Array.isArray(raw.templateParams)
    ? raw.templateParams.map((p) => String(p ?? '').trim().slice(0, 200))
    : []
  const text = typeof raw.text === 'string' ? raw.text.trim().slice(0, 1500) : ''

  if (!phone) {
    return json({ error: 'Valid WhatsApp phone number is required.' }, 400)
  }
  if (!templateName && !text) {
    return json({ error: 'Either templateName or text is required.' }, 400)
  }

  try {
    const db = supabaseAdmin()

    const pinnedAccountId = process.env.CANDLE_ACCOUNT_ID?.trim() || ''
    let waQuery = db.from('whatsapp_config').select('account_id, user_id')
    if (pinnedAccountId) {
      waQuery = waQuery.eq('account_id', pinnedAccountId)
    } else {
      waQuery = waQuery.order('updated_at', { ascending: false })
    }
    const { data: waConfig, error: waErr } = await waQuery.limit(1).maybeSingle()

    if (waErr || !waConfig?.account_id) {
      return json({ error: 'WhatsApp Business account is not connected in waCRM.' }, 503)
    }

    const accountId: string = waConfig.account_id
    const configOwnerUserId: string = waConfig.user_id
    const last9 = phone.slice(-9)

    // Find or create contact
    const { data: existingContacts } = await db
      .from('contacts')
      .select('id, phone')
      .eq('account_id', accountId)
      .ilike('phone', `%${last9}`)
      .limit(10)

    let contactId =
      (existingContacts || []).find(
        (c: { id: string; phone?: string | null }) =>
          (c.phone || '').replace(/\D/g, '').slice(-9) === last9,
      )?.id || null

    if (!contactId) {
      const { data: createdContact, error: createContactErr } = await db
        .from('contacts')
        .insert({
          account_id: accountId,
          user_id: configOwnerUserId,
          phone: `+${phone}`,
          phone_normalized: phone,
          name: recipientName || `+${phone}`,
        })
        .select('id')
        .single()

      if (createContactErr?.code === '23505') {
        const { data: raced } = await db
          .from('contacts')
          .select('id')
          .eq('account_id', accountId)
          .or(`phone_normalized.eq.${phone},phone.eq.+${phone}`)
          .limit(1)
          .maybeSingle()
        contactId = raced?.id || null
      } else if (createContactErr || !createdContact?.id) {
        return json({ error: 'Could not create contact in waCRM.' }, 500)
      } else {
        contactId = createdContact.id
      }
      if (!contactId) {
        return json({ error: 'Could not resolve contact in waCRM.' }, 500)
      }
    }

    // Find or create conversation
    const { data: existingConv } = await db
      .from('conversations')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contactId)
      .order('last_message_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    let conversationId = existingConv?.id || null
    if (!conversationId) {
      const { data: createdConv, error: createConvErr } = await db
        .from('conversations')
        .insert({
          account_id: accountId,
          user_id: configOwnerUserId,
          contact_id: contactId,
          status: 'open',
        })
        .select('id')
        .single()

      if (createConvErr || !createdConv?.id) {
        return json({ error: 'Could not open conversation in waCRM.' }, 500)
      }
      conversationId = createdConv.id
    }

    // 1. Try Meta Template first when requested (works outside the 24h customer window)
    if (templateName) {
      let tplRes: { messageId: string } | null = null
      try {
        const creds = await loadAccountMetaCredentials(db, accountId)
        tplRes = await sendTemplateMessage({
          phoneNumberId: creds.phoneNumberId,
          accessToken: creds.accessToken,
          to: phone,
          accountId,
          templateName,
          language,
          params: templateParams,
        })
      } catch (tplErr) {
        console.warn(
          '[internal/send-notification] template send failed, falling back to text:',
          tplErr instanceof Error ? tplErr.message : tplErr,
        )
        if (!text) {
          throw tplErr
        }
      }

      if (tplRes) {
        const summary = text || `[Template: ${templateName}]`
        // Log to DB outside the template try/catch so a DB hiccup can never trigger a duplicate WhatsApp send.
        try {
          await persistBotMessage(db, {
            accountId,
            conversationId,
            row: {
              sender_type: 'agent',
              sender_id: configOwnerUserId,
              content_text: summary,
              content_type: 'template',
              message_id: tplRes.messageId,
              status: 'sent',
              ai_generated: false,
            },
            lastMessageText: summary.slice(0, 120),
          })
        } catch (dbErr) {
          console.error('[internal/send-notification] failed to persist sent template row:', dbErr)
        }
        return json(
          {
            success: true,
            mode: 'template',
            templateName,
            messageId: tplRes.messageId,
            conversationId,
          },
          200,
        )
      }
    }

    // 2. Plain text message (or fallback when template is not yet approved)
    const textRes = await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: false,
    })

    return json(
      {
        success: true,
        mode: 'text',
        messageId: textRes.whatsapp_message_id,
        conversationId,
      },
      200,
    )
  } catch (err) {
    if (err instanceof MetaApiError && (err.code === 131047 || err.subcode === 131047)) {
      return json(
        {
          error: 'Outside 24-hour WhatsApp window and no approved template was accepted.',
          code: 'window_closed',
        },
        409,
      )
    }
    const msg = err instanceof Error ? err.message : 'Failed to send WhatsApp notification'
    console.error('[internal/send-notification] failed:', msg)
    return json({ error: msg }, 502)
  }
}
