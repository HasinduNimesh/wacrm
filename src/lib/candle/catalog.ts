/**
 * Server-only client for Candle.lk's private catalog API.
 * The shared secret must never be sent to the browser or the model.
 */

const FETCH_TIMEOUT_MS = 8_000
const MAX_PRODUCTS = 35

export type CandleCatalogVariant = {
  id: string
  name: string | null
  size: string | null
  price: number
  compareAtPrice: number | null
  stockQuantity: number
  inStock: boolean
}

export type CandleCatalogProduct = {
  id: string
  name: string
  slug: string
  url: string
  image: string | null
  description: string
  featured: boolean
  fromPrice: number | null
  inStock: boolean
  variants: CandleCatalogVariant[]
}

function catalogConfig(): { baseUrl: string; secret: string } | null {
  const baseUrl = process.env.CANDLE_CATALOG_API_URL?.trim().replace(/\/$/, '')
  const secret = process.env.CANDLE_CATALOG_API_SECRET?.trim()
  if (!baseUrl || !secret) return null
  try {
    const url = new URL(baseUrl)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  } catch {
    return null
  }
  return { baseUrl, secret }
}

export function sanitizeCatalogSearch(raw: string): string {
  return raw
    .trim()
    .replace(/['’]s\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .replace(/[^a-zA-Z0-9\s\-]/g, '')
    .slice(0, 80)
}

function formatPrice(amount: number): string {
  return `LKR ${Math.round(amount)}`
}

export function formatCatalogForPrompt(products: CandleCatalogProduct[]): string[] {
  return products.slice(0, MAX_PRODUCTS).map((product) => {
    const cleanName = product.name.trim()
    const variants = product.variants
      .map((variant) => {
        const label = (variant.size || variant.name || 'Standard').trim()
        const stock = variant.inStock ? `${variant.stockQuantity} in stock` : 'sold out'
        const was =
          variant.compareAtPrice && variant.compareAtPrice > variant.price
            ? ` (was ${formatPrice(variant.compareAtPrice)})`
            : ''
        return `${label} ${formatPrice(variant.price)}${was}, ${stock} [variantId:${variant.id}]`
      })
      .join('; ')
    const stock = product.inStock ? 'in stock' : 'sold out'
    const from =
      product.fromPrice != null ? ` from ${formatPrice(product.fromPrice)}` : ''
    return `${cleanName}${from} — ${stock}. ${variants}. ${product.url}`
  })
}

export type CandleOrderItemInput = {
  variantId: string
  quantity: number
}

export type CandleOrderAction = {
  items: CandleOrderItemInput[]
  firstName: string
  lastName?: string
  phone?: string
  email?: string
  street: string
  city: string
  postalCode?: string
  paymentMethod: 'cod' | 'online'
  deliveryMethod?: 'STANDARD' | 'ROUTE' | 'PICKUP'
  deliveryArea?: string
  deliveryNote?: string
  voucherCode?: string
}

export type CandleCreatedOrder = {
  orderNumber: string
  orderId: string
  currency: string
  subtotal: number
  shipping: number
  discount?: number
  voucherCode?: string | null
  total: number
  paymentMethod: 'cod' | 'online'
  paymentUrl: string | null
  confirmationUrl: string
}

const CREATE_ORDER_RE = /\[\[CREATE_ORDER:(\{[\s\S]*?\})\]\]/

/**
 * Extract an optional `[[CREATE_ORDER:{...}]]` directive from the AI reply
 * and strip it from the customer-facing text.
 */
export function parseCandleOrderAction(raw: string): {
  cleanText: string
  orderAction: CandleOrderAction | null
} {
  const match = CREATE_ORDER_RE.exec(raw)
  if (!match) return { cleanText: raw.trim(), orderAction: null }

  const cleanText = raw.replace(CREATE_ORDER_RE, '').trim()
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>
    const rawItems = Array.isArray(parsed.items) ? parsed.items : []
    const items: CandleOrderItemInput[] = rawItems
      .filter(
        (it): it is { variantId: string; quantity: number } =>
          !!it &&
          typeof it === 'object' &&
          typeof (it as Record<string, unknown>).variantId === 'string' &&
          (it as Record<string, unknown>).variantId !== '' &&
          Number.isInteger(Number((it as Record<string, unknown>).quantity)) &&
          Number((it as Record<string, unknown>).quantity) >= 1,
      )
      .map((it) => ({
        variantId: String(it.variantId).trim(),
        quantity: Math.min(10, Math.floor(Number(it.quantity))),
      }))
      .slice(0, 5)

    if (items.length === 0) return { cleanText, orderAction: null }

    const paymentRaw = String(parsed.paymentMethod || 'cod').toLowerCase()
    const paymentMethod: 'cod' | 'online' =
      paymentRaw === 'online' || paymentRaw === 'card' ? 'online' : 'cod'
    const deliveryRaw = String(parsed.deliveryMethod || 'STANDARD').toUpperCase()
    const deliveryMethod: 'STANDARD' | 'ROUTE' | 'PICKUP' =
      deliveryRaw === 'PICKUP' || deliveryRaw === 'ROUTE' ? deliveryRaw : 'STANDARD'

    return {
      cleanText,
      orderAction: {
        items,
        firstName: typeof parsed.firstName === 'string' ? parsed.firstName.trim() : '',
        lastName: typeof parsed.lastName === 'string' ? parsed.lastName.trim() : undefined,
        phone: typeof parsed.phone === 'string' ? parsed.phone.trim() : undefined,
        email: typeof parsed.email === 'string' ? parsed.email.trim() : undefined,
        street: typeof parsed.street === 'string' ? parsed.street.trim() : '',
        city: typeof parsed.city === 'string' ? parsed.city.trim() : '',
        postalCode: typeof parsed.postalCode === 'string' ? parsed.postalCode.trim() : undefined,
        paymentMethod,
        deliveryMethod,
        deliveryArea: typeof parsed.deliveryArea === 'string' ? parsed.deliveryArea.trim() : undefined,
        deliveryNote: typeof parsed.deliveryNote === 'string' ? parsed.deliveryNote.trim() : undefined,
        voucherCode: typeof parsed.voucherCode === 'string' ? parsed.voucherCode.trim().toUpperCase() : undefined,
      },
    }
  } catch (err) {
    console.warn('[candle order] failed to parse CREATE_ORDER JSON:', err)
    return { cleanText, orderAction: null }
  }
}

export async function createCandleOrder(args: {
  action: CandleOrderAction
  fallbackPhone?: string | null
  fallbackName?: string | null
  fallbackEmail?: string | null
  idempotencyKey?: string
}): Promise<{ ok: true; order: CandleCreatedOrder } | { ok: false; error: string }> {
  const config = catalogConfig()
  if (!config) return { ok: false, error: 'Order API is not configured.' }

  const { action, fallbackPhone, fallbackName, fallbackEmail, idempotencyKey } = args
  const firstName = action.firstName || (fallbackName || '').trim() || 'Customer'
  // Always trust the verified WhatsApp contact phone first so a chat cannot place fake COD orders under someone else's number.
  const phone = (fallbackPhone || '').trim() || action.phone || ''
  const email = action.email || (fallbackEmail || '').trim() || undefined

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 15_000)

  try {
    const response = await fetch(`${config.baseUrl}/api/internal/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.secret}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        items: action.items,
        customer: {
          firstName,
          lastName: action.lastName,
          phone,
          email,
          street: action.street,
          city: action.city,
          postalCode: action.postalCode,
        },
        paymentMethod: action.paymentMethod,
        deliveryMethod: action.deliveryMethod || 'STANDARD',
        deliveryArea: action.deliveryArea,
        deliveryNote: action.deliveryNote,
        voucherCode: action.voucherCode,
        idempotencyKey,
      }),
      cache: 'no-store',
      signal: controller.signal,
    })

    const body = (await response.json().catch(() => null)) as
      | (CandleCreatedOrder & { success?: boolean; error?: string })
      | null

    if (!response.ok || !body?.success || !body.orderNumber) {
      return {
        ok: false,
        error: body?.error || `Order request failed (${response.status})`,
      }
    }

    return { ok: true, order: body }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error placing order',
    }
  } finally {
    clearTimeout(timer)
  }
}

function formatLkr(amount: number): string {
  return `LKR ${Math.round(amount).toLocaleString('en-US')}`
}

export function formatCandleOrderReply(order: CandleCreatedOrder): string {
  const fullyCoveredByVoucher = order.total === 0 && Boolean(order.voucherCode)
  const lines = [
    fullyCoveredByVoucher
      ? '*Your Candle.lk order is confirmed & covered by your Gift Voucher!* 🕯️'
      : order.paymentMethod === 'online'
        ? '*Your Candle.lk order has been created!* 🕯️'
        : '*Your Candle.lk Cash on Delivery order is confirmed!* 🕯️',
    `*Order #:* ${order.orderNumber}`,
    `*Subtotal:* ${formatLkr(order.subtotal)}`,
    `*Delivery:* ${order.shipping === 0 ? 'Free' : formatLkr(order.shipping)}`,
  ]

  if (order.voucherCode && Number(order.discount) > 0) {
    lines.push(`*Voucher (${order.voucherCode}):* -${formatLkr(Number(order.discount))}`)
  }

  lines.push(`*Total:* ${formatLkr(order.total)}`)

  if (!fullyCoveredByVoucher && order.paymentMethod === 'online' && order.paymentUrl) {
    lines.push(
      '',
      'Please complete your card payment securely using this link:',
      order.paymentUrl,
    )
  } else {
    lines.push(
      '',
      'Order details:',
      order.confirmationUrl,
    )
  }

  return lines.join('\n')
}

export type CandleOrderStatusItem = {
  productName: string
  variantName: string
  quantity: number
}

export type CandleOrderStatus = {
  orderNumber: string
  status: string
  paymentStatus: string
  paymentMethod: 'cod' | 'online'
  fulfillmentStatus: string
  currency: string
  total: number
  trackingNumber?: string | null
  courierProvider?: string | null
  courierStatus?: string | null
  trackingUrl?: string | null
  createdAt: string | null
  items: CandleOrderStatusItem[]
  paymentUrl: string | null
}

/**
 * Fetch recent Candle.lk orders strictly scoped to the verified WhatsApp
 * contact phone number (NEVER pass user-typed phone numbers here).
 */
export async function retrieveRecentOrdersForPhone(
  verifiedPhone: string | null | undefined,
): Promise<string[]> {
  const config = catalogConfig()
  if (!config || !verifiedPhone) return []
  const digits = verifiedPhone.replace(/\D/g, '')
  if (digits.length < 9) return []

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const params = new URLSearchParams({ phone: digits })
    const response = await fetch(`${config.baseUrl}/api/internal/orders?${params}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.secret}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) return []
    const body = (await response.json().catch(() => null)) as
      | { orders?: CandleOrderStatus[] }
      | null
    if (!Array.isArray(body?.orders) || body.orders.length === 0) return []

    return body.orders.slice(0, 5).map((order) => {
      const itemsSummary = order.items
        .map((it) => `${it.quantity}x ${it.productName}${it.variantName ? ` (${it.variantName})` : ''}`)
        .join(', ')
      const dateStr = order.createdAt ? order.createdAt.slice(0, 10) : 'recent'
      const payLabel =
        order.paymentMethod === 'online'
          ? `Card/PayHere (${order.paymentStatus})`
          : `Cash on Delivery (${order.paymentStatus})`
      const payLink = order.paymentUrl ? ` PayHere link: ${order.paymentUrl}` : ''
      const courierParts: string[] = []
      if (order.courierProvider || order.trackingNumber) {
        courierParts.push(
          `Courier: ${order.courierProvider || 'TransExpress'}${order.trackingNumber ? ` (Waybill: ${order.trackingNumber})` : ''}`,
        )
      }
      if (order.courierStatus) {
        courierParts.push(`Live delivery status: ${order.courierStatus}`)
      }
      if (order.trackingUrl) {
        courierParts.push(`Track: ${order.trackingUrl}`)
      }
      const courierText = courierParts.length > 0 ? ` ${courierParts.join(', ')}.` : ''
      const cancellable =
        order.status === 'pending' &&
        order.paymentMethod === 'cod' &&
        order.paymentStatus === 'pending' &&
        order.fulfillmentStatus === 'unfulfilled'
          ? ' [cancellable:yes]'
          : ' [cancellable:no]'
      return `Order ${order.orderNumber} (${dateStr}) — ${itemsSummary || 'Candle.lk items'}, Total ${formatLkr(order.total)}, Payment: ${payLabel}, Order status: ${order.status}, Fulfillment: ${order.fulfillmentStatus}.${courierText}${cancellable}${payLink}`
    })
  } catch (err) {
    console.warn(
      '[candle orders] status lookup error:',
      err instanceof Error ? err.message : err,
    )
    return []
  } finally {
    clearTimeout(timer)
  }
}

export type CandleCancelAction = {
  orderNumber: string
  reason?: 'mistake' | 'wrong_items' | 'changed_mind' | 'other'
}

const CANCEL_ORDER_RE = /\[\[CANCEL_ORDER:(\{[\s\S]*?\})\]\]/
const VALID_CANCEL_REASONS = new Set(['mistake', 'wrong_items', 'changed_mind', 'other'])

/**
 * Extract an optional `[[CANCEL_ORDER:{"orderNumber":"ORD-...","reason":"..."}]]`
 * directive from the AI reply and strip it from customer-facing text.
 */
export function parseCandleCancelAction(raw: string): {
  cleanText: string
  cancelAction: CandleCancelAction | null
} {
  const match = CANCEL_ORDER_RE.exec(raw)
  if (!match) return { cleanText: raw.trim(), cancelAction: null }

  const cleanText = raw.replace(CANCEL_ORDER_RE, '').trim()
  try {
    const parsed = JSON.parse(match[1]) as Record<string, unknown>
    const orderNumber =
      typeof parsed.orderNumber === 'string' ? parsed.orderNumber.trim() : ''
    if (!orderNumber || orderNumber.length > 80) {
      return { cleanText, cancelAction: null }
    }
    const rawReason = typeof parsed.reason === 'string' ? parsed.reason.trim().toLowerCase() : ''
    const reason = VALID_CANCEL_REASONS.has(rawReason)
      ? (rawReason as CandleCancelAction['reason'])
      : undefined
    return {
      cleanText,
      cancelAction: { orderNumber, reason },
    }
  } catch (err) {
    console.warn('[candle order] failed to parse CANCEL_ORDER JSON:', err)
    return { cleanText, cancelAction: null }
  }
}

/**
 * Cancel a customer's own pending COD order via Candle.lk's private API.
 * `verifiedPhone` MUST come from the database `contacts.phone` row (never chat text).
 */
export async function cancelCandleOrder(args: {
  action: CandleCancelAction
  verifiedPhone: string | null | undefined
}): Promise<{ ok: true; orderNumber: string; alreadyCancelled?: boolean } | { ok: false; error: string }> {
  const config = catalogConfig()
  if (!config) return { ok: false, error: 'Order cancellation API is not configured.' }
  const digits = (args.verifiedPhone || '').replace(/\D/g, '')
  if (digits.length < 9) {
    return { ok: false, error: 'We could not verify your phone number for this order.' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 12_000)

  try {
    const response = await fetch(`${config.baseUrl}/api/internal/orders/cancel`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.secret}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        orderNumber: args.action.orderNumber,
        phone: digits,
        reason: args.action.reason,
      }),
      cache: 'no-store',
      signal: controller.signal,
    })

    const body = (await response.json().catch(() => null)) as
      | { success?: boolean; alreadyCancelled?: boolean; orderNumber?: string; error?: string }
      | null

    if (!response.ok || !body?.success) {
      return {
        ok: false,
        error: body?.error || `Could not cancel this order (${response.status})`,
      }
    }

    return {
      ok: true,
      orderNumber: body.orderNumber || args.action.orderNumber,
      alreadyCancelled: body.alreadyCancelled,
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Network error cancelling order',
    }
  } finally {
    clearTimeout(timer)
  }
}

export function formatCandleCancelReply(result: {
  orderNumber: string
  alreadyCancelled?: boolean
}): string {
  if (result.alreadyCancelled) {
    return `Order *${result.orderNumber}* is already cancelled. Let me know if you'd like to place a new order! 🕯️`
  }
  return [
    '*Your Candle.lk order has been cancelled.* 🕯️',
    `*Order #:* ${result.orderNumber}`,
    'Nothing was charged, and the items have been returned to stock. Let me know anytime if you’d like to order again!',
  ].join('\n')
}

export async function retrieveCatalogWithMedia(
  _queryText: string,
): Promise<{ lines: string[]; products: CandleCatalogProduct[] }> {
  const config = catalogConfig()
  if (!config) return { lines: [], products: [] }

  // Fetch the full published catalog (up to 35 items) without a fragile search filter
  // so typos like "Enngland rose" or "vanila 140" never cause a product to disappear.
  const params = new URLSearchParams({ limit: String(MAX_PRODUCTS) })

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const response = await fetch(`${config.baseUrl}/api/internal/catalog?${params}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${config.secret}`,
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: controller.signal,
    })
    if (!response.ok) {
      console.warn('[candle catalog] lookup failed:', response.status)
      return { lines: [], products: [] }
    }
    const body = (await response.json()) as { products?: CandleCatalogProduct[] }
    if (!Array.isArray(body.products)) return { lines: [], products: [] }
    const products = body.products.slice(0, MAX_PRODUCTS)
    return {
      lines: formatCatalogForPrompt(products),
      products,
    }
  } catch (err) {
    console.warn(
      '[candle catalog] lookup error:',
      err instanceof Error ? err.message : err,
    )
    return { lines: [], products: [] }
  } finally {
    clearTimeout(timer)
  }
}

export async function retrieveCatalogForQuery(
  queryText: string,
): Promise<string[]> {
  const { lines } = await retrieveCatalogWithMedia(queryText)
  return lines
}

const ALLOWED_IMAGE_HOSTS = new Set([
  'www.candle.lk',
  'candle.lk',
  'candle-cdn-worker.candle-lk.workers.dev',
])

/**
 * Convert a Candle.lk product image URL into a WhatsApp-compatible JPEG/PNG URL.
 * Meta's WhatsApp Cloud API image messages require JPEG or PNG (not WebP), so
 * `.webp` photos are routed through Candle.lk's Next.js image optimizer which
 * serves `image/jpeg` when `Accept` does not request WebP.
 */
export function whatsappSafeImageUrl(rawImage: string | null): string | null {
  if (!rawImage) return null
  try {
    const url = new URL(rawImage)
    if (url.protocol !== 'https:' || !ALLOWED_IMAGE_HOSTS.has(url.hostname)) {
      return null
    }
    const lowerPath = url.pathname.toLowerCase()
    if (lowerPath.endsWith('.jpg') || lowerPath.endsWith('.jpeg') || lowerPath.endsWith('.png')) {
      return url.toString()
    }
    if (lowerPath.endsWith('.webp')) {
      return `https://www.candle.lk/_next/image?url=${encodeURIComponent(url.toString())}&w=828&q=75`
    }
    return null
  } catch {
    return null
  }
}

export type CandleProductImageCard = {
  slug: string
  name: string
  imageUrl: string
  caption: string
}

/**
 * Extract up to `maxImages` product photo cards for Candle.lk products
 * explicitly recommended in `replyText` (matched by `/product/<slug>` URL).
 */
export function extractMentionedProductImages(
  replyText: string,
  products: CandleCatalogProduct[],
  maxImages = 3,
): CandleProductImageCard[] {
  if (!replyText || products.length === 0) return []
  const bySlug = new Map<string, CandleCatalogProduct>()
  for (const p of products) {
    bySlug.set(p.slug.toLowerCase(), p)
  }

  const cards: CandleProductImageCard[] = []
  const seen = new Set<string>()
  const slugRe = /\/product\/([a-z0-9-]+)/gi
  let match: RegExpExecArray | null
  while ((match = slugRe.exec(replyText)) !== null) {
    const slug = match[1].toLowerCase()
    if (seen.has(slug)) continue
    const product = bySlug.get(slug)
    if (!product) continue
    const imageUrl = whatsappSafeImageUrl(product.image)
    if (!imageUrl) continue
    seen.add(slug)
    const cleanName = product.name.trim()
    const pricePart = product.fromPrice != null ? ` — from ${formatLkr(product.fromPrice)}` : ''
    cards.push({
      slug,
      name: cleanName,
      imageUrl,
      caption: `*${cleanName}*${pricePart}\n${product.url}`,
    })
    if (cards.length >= maxImages) break
  }
  return cards
}
