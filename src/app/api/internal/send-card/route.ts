import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/ai/admin-client'
import { engineSendMedia } from '@/lib/flows/meta-send'
import { MetaApiError } from '@/lib/whatsapp/meta-api'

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

function isAllowedImageUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  try {
    const url = new URL(raw.trim())
    if (url.protocol !== 'https:') return null
    const host = url.hostname.toLowerCase()
    if (
      host === 'www.candle.lk' ||
      host === 'candle.lk' ||
      host.endsWith('.r2.dev') ||
      host.endsWith('.candle-lk.workers.dev')
    ) {
      return url.toString()
    }
    return null
  } catch {
    return null
  }
}

/**
 * Private endpoint for Candle.lk Admin to send a generated Gift Voucher or Promo
 * Card PNG directly through the connected Candle.lk WhatsApp Business number.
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
  const imageUrl = isAllowedImageUrl(raw.imageUrl)
  const caption =
    typeof raw.caption === 'string' ? raw.caption.trim().slice(0, 1000) : ''
  const recipientName =
    typeof raw.recipientName === 'string' ? raw.recipientName.trim().slice(0, 80) : ''

  if (!phone) {
    return json({ error: 'Please enter a valid WhatsApp phone number.' }, 400)
  }
  if (!imageUrl) {
    return json({ error: 'Invalid or disallowed card image URL.' }, 400)
  }

  try {
    const db = supabaseAdmin()

    // Load the active WhatsApp Business configuration (pin to CANDLE_ACCOUNT_ID when set).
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

    // Find existing contact by last 9 digits, or create one.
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
        console.error('[internal/send-card] contact create failed:', createContactErr?.message)
        return json({ error: 'Could not create contact in waCRM.' }, 500)
      } else {
        contactId = createdContact.id
      }
      if (!contactId) {
        return json({ error: 'Could not resolve contact in waCRM.' }, 500)
      }
    }

    // Find latest conversation for this contact, or create one.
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
        console.error('[internal/send-card] conversation create failed:', createConvErr?.message)
        return json({ error: 'Could not open conversation in waCRM.' }, 500)
      }
      conversationId = createdConv.id
    }

    const result = await engineSendMedia({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      kind: 'image',
      link: imageUrl,
      caption: caption || undefined,
      aiGenerated: false,
    })

    return json(
      {
        success: true,
        messageId: result.whatsapp_message_id,
        conversationId,
      },
      200,
    )
  } catch (err) {
    if (err instanceof MetaApiError && (err.code === 131047 || err.subcode === 131047)) {
      return json(
        {
          error:
            'This customer has not messaged our WhatsApp (+94 75 609 6065) in the last 24 hours, so Meta blocks free-form images. Ask them to send "Hi" first, or use Copy Image.',
          code: 'window_closed',
        },
        409,
      )
    }
    const msg = err instanceof Error ? err.message : 'Failed to send card on WhatsApp'
    console.error('[internal/send-card] send failed:', msg)
    return json({ error: msg }, 502)
  }
}
