/**
 * Server-only client for Candle.lk's private catalog API.
 * The shared secret must never be sent to the browser or the model.
 */

const FETCH_TIMEOUT_MS = 8_000
const MAX_PRODUCTS = 12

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
    .replace(/\s+/g, ' ')
    .replace(/[^a-zA-Z0-9\s\-]/g, '')
    .slice(0, 80)
}

function formatPrice(amount: number): string {
  return `LKR ${Math.round(amount)}`
}

export function formatCatalogForPrompt(products: CandleCatalogProduct[]): string[] {
  return products.slice(0, MAX_PRODUCTS).map((product) => {
    const variants = product.variants
      .map((variant) => {
        const label = variant.size || variant.name || 'Standard'
        const stock = variant.inStock ? `${variant.stockQuantity} in stock` : 'sold out'
        const was =
          variant.compareAtPrice && variant.compareAtPrice > variant.price
            ? ` (was ${formatPrice(variant.compareAtPrice)})`
            : ''
        return `${label} ${formatPrice(variant.price)}${was}, ${stock}`
      })
      .join('; ')
    const stock = product.inStock ? 'in stock' : 'sold out'
    const from =
      product.fromPrice != null ? ` from ${formatPrice(product.fromPrice)}` : ''
    return `${product.name}${from} — ${stock}. ${variants}. ${product.url}`
  })
}

export async function retrieveCatalogForQuery(
  queryText: string,
): Promise<string[]> {
  const config = catalogConfig()
  if (!config) return []

  const search = sanitizeCatalogSearch(queryText)
  const params = new URLSearchParams({ limit: String(MAX_PRODUCTS) })
  if (search.length >= 2) params.set('search', search)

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
      return []
    }
    const body = (await response.json()) as { products?: CandleCatalogProduct[] }
    if (!Array.isArray(body.products)) return []
    return formatCatalogForPrompt(body.products)
  } catch (err) {
    console.warn(
      '[candle catalog] lookup error:',
      err instanceof Error ? err.message : err,
    )
    return []
  } finally {
    clearTimeout(timer)
  }
}
