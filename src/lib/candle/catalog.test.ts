import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatCatalogForPrompt,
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
    expect(url).toContain('search=vanilla+candle')
    expect(init.headers).toMatchObject({
      Authorization: `Bearer ${'a'.repeat(32)}`,
    })
    expect(lines[0]).toContain('Vanilla from LKR 2500')
  })
})
