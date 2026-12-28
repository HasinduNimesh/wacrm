import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createCandleOrder,
  formatCatalogForPrompt,
  parseCandleOrderAction,
  retrieveCatalogForQuery,
  sanitizeCatalogSearch,
} from './catalog'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('sanitizeCatalogSearch', () => {
  it('strips punctuation before the catalog request', () => {
    expect(sanitizeCatalogSearch('vanilla, candle%)')).toBe('vanilla candle')
  })
})

describe('formatCatalogForPrompt', () => {
  it('includes public prices and stock, not internal cost fields', () => {
    const lines = formatCatalogForPrompt([
      {
        id: 'p1',
        name: 'Vanilla',
        slug: 'vanilla',
        url: 'https://www.candle.lk/product/vanilla',
        image: null,
        description: 'Warm vanilla',
        featured: true,
        fromPrice: 2500,
        inStock: true,
        variants: [
          {
            id: 'v1',
            name: '100g',
            size: '100g',
            price: 2500,
            compareAtPrice: 3000,
            stockQuantity: 4,
            inStock: true,
          },
        ],
      },
    ])
    expect(lines[0]).toContain('Vanilla from LKR 2500')
    expect(lines[0]).toContain('100g LKR 2500 (was LKR 3000), 4 in stock')
    expect(lines[0]).toContain('https://www.candle.lk/product/vanilla')
    expect(lines[0]).not.toContain('cost')
  })
})

describe('retrieveCatalogForQuery', () => {
  it('returns nothing when the private catalog is not configured', async () => {
    vi.stubEnv('CANDLE_CATALOG_API_URL', '')
    vi.stubEnv('CANDLE_CATALOG_API_SECRET', '')
    await expect(retrieveCatalogForQuery('vanilla')).resolves.toEqual([])
  })

  it('calls the private catalog with a Bearer secret', async () => {
    vi.stubEnv('CANDLE_CATALOG_API_URL', 'https://www.candle.lk')
    vi.stubEnv('CANDLE_CATALOG_API_SECRET', 'a'.repeat(32))
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        products: [
          {
            id: 'p1',
            name: 'Vanilla',
            slug: 'vanilla',
            url: 'https://www.candle.lk/product/vanilla',
            image: null,
            description: 'Warm vanilla',
            featured: true,
            fromPrice: 2500,
            inStock: true,
            variants: [
              {
                id: 'v1',
                name: '100g',
                size: '100g',
                price: 2500,
                compareAtPrice: null,
                stockQuantity: 2,
                inStock: true,
              },
            ],
          },
        ],
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const lines = await retrieveCatalogForQuery('vanilla candle?')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('https://www.candle.lk/api/internal/catalog?')
    expect(url).toContain('limit=35')
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${'a'.repeat(32)}`,
    })
    expect(lines[0]).toContain('Vanilla from LKR 2500')
  })
})

describe('parseCandleOrderAction & createCandleOrder security caps', () => {
  it('caps line items at 5 and quantity per item at 10', () => {
    const raw = `Confirmed! [[CREATE_ORDER:${JSON.stringify({
      items: [
        { variantId: 'v1', quantity: 99 },
        { variantId: 'v2', quantity: 2 },
        { variantId: 'v3', quantity: 1 },
        { variantId: 'v4', quantity: 1 },
        { variantId: 'v5', quantity: 1 },
        { variantId: 'v6', quantity: 1 },
      ],
      firstName: 'Test',
      street: '123 Road',
      city: 'Colombo',
      paymentMethod: 'cod',
    })}]]`
    const { orderAction } = parseCandleOrderAction(raw)
    expect(orderAction?.items).toHaveLength(5)
    expect(orderAction?.items[0].quantity).toBe(10)
  })

  it('always prefers verified WhatsApp fallbackPhone over LLM-supplied phone', async () => {
    vi.stubEnv('CANDLE_CATALOG_API_URL', 'https://www.candle.lk')
    vi.stubEnv('CANDLE_CATALOG_API_SECRET', 'b'.repeat(32))
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        order: {
          orderNumber: 'ORD-1',
          subtotal: 700,
          shippingCost: 499,
          total: 1199,
          paymentMethod: 'cod',
          paymentStatus: 'pending',
          statusUrl: 'https://www.candle.lk/order-confirmation/ORD-1',
        },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await createCandleOrder({
      action: {
        items: [{ variantId: 'v1', quantity: 1 }],
        firstName: 'Attacker',
        phone: '+94770000000',
        street: '123 Road',
        city: 'Colombo',
        paymentMethod: 'cod',
        deliveryMethod: 'STANDARD',
      },
      fallbackPhone: '+94750783355',
    })

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    const sentBody = JSON.parse(String(init.body))
    expect(sentBody.customer.phone).toBe('+94750783355')
  })
})
