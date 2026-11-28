import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import type { SearchDocument } from '@/server/services/search';

const searchMocks = vi.hoisted(() => ({ search: vi.fn(), synchronize: vi.fn() }));
vi.mock('@/server/services/search', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/services/search')>()),
  searchListings: searchMocks.search,
}));
vi.mock('@/server/services/search-sync', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/services/search-sync')>()),
  synchronizeSearch: searchMocks.synchronize,
}));
vi.mock('@/server/services/search-read', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/services/search-read')>();
  return {
    ...actual,
    searchPublicListings: vi.fn(actual.searchPublicListings),
  };
});

import { searchPublicListings } from '@/server/services/search-read';
import { monitorForMatches } from '@/server/services/agent-buying';

function searchDocument(id: string): SearchDocument {
  return {
    id,
    title: 'Camera',
    slug: id,
    description: 'Camera listing',
    price: 200,
    currency: 'EUR',
    condition: 'USED',
    status: 'ACTIVE',
    negotiable: true,
    categoryId: 'cat-1',
    categorySlug: 'cameras',
    categoryName: 'Cameras',
    locationId: 'loc-1',
    locationSlug: 'riga',
    locationName: 'Riga',
    managedByAgent: false,
    viewCount: 0,
    imageCount: 1,
    hasImages: true,
    createdAt: new Date().toISOString(),
  };
}

function listing(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: 'Camera',
    slug: id,
    description:
      'A detailed camera listing description that exceeds one hundred characters to earn a quality score.',
    price: 200,
    currency: 'EUR',
    condition: 'USED',
    status: 'ACTIVE',
    negotiable: true,
    categoryId: 'cat-1',
    locationId: 'loc-1',
    managedByAgent: true,
    viewCount: 0,
    createdAt: new Date(Date.now() - 10 * 24 * 60 * 60 * 1000),
    updatedAt: new Date(),
    images: [{ id: `${id}-image` }],
    user: { _count: { reviewsReceived: 2 } },
    ...overrides,
  };
}

describe('buying-agent marketplace search integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    searchMocks.synchronize.mockResolvedValue({ documents: 5, uploaded: 0, deleted: 0 });
    searchMocks.search.mockResolvedValue({
      hits: [
        searchDocument('already-matched'),
        searchDocument('new-match'),
        searchDocument('below-minimum'),
        searchDocument('over-budget'),
        searchDocument('private-listing'),
      ],
      totalHits: 5,
    });
  });

  it('calls the real shared search-read path before excluding prior matches and creating one match', async () => {
    const records = [
      listing('already-matched'),
      listing('new-match'),
      listing('below-minimum', { price: 50 }),
      listing('over-budget', { price: 501 }),
      listing('private-listing', { status: 'DRAFT' }),
    ];
    mockDb.buyingAgent.findUnique.mockResolvedValue({
      id: 'buying-agent',
      status: 'ACTIVE',
      searchCriteria: {
        keywords: 'camera',
        categoryId: 'cat-1',
        locationId: 'loc-1',
        condition: 'USED',
        minPrice: 100,
      },
      maxBudget: 500,
      targetPrice: 300,
      matches: [{ listingId: 'already-matched' }],
    });
    mockDb.listing.count.mockResolvedValue(2);
    mockDb.listing.findMany.mockImplementation(async ({ where }) => {
      const candidateIds =
        typeof where === 'object' &&
        where !== null &&
        'AND' in where &&
        Array.isArray(where.AND) &&
        typeof where.AND[1] === 'object' &&
        where.AND[1] !== null &&
        'id' in where.AND[1] &&
        typeof where.AND[1].id === 'object' &&
        where.AND[1].id !== null &&
        'in' in where.AND[1].id &&
        Array.isArray(where.AND[1].id.in)
          ? where.AND[1].id.in
          : [];

      return records.filter(
        (record) =>
          record.status === 'ACTIVE' &&
          record.categoryId === 'cat-1' &&
          record.locationId === 'loc-1' &&
          record.condition === 'USED' &&
          Number(record.price) >= 100 &&
          Number(record.price) <= 500 &&
          candidateIds.includes(record.id),
      );
    });
    mockDb.listing.findUnique.mockResolvedValue(records[1]);
    mockDb.marketSnapshot.findFirst.mockResolvedValue({ medianPrice: 300 });
    mockDb.agentMatch.create.mockResolvedValue({});
    mockDb.agentAction.create.mockResolvedValue({});
    mockDb.buyingAgent.update.mockResolvedValue({});

    await expect(monitorForMatches('buying-agent')).resolves.toBe(1);

    expect(searchPublicListings).toHaveBeenCalledWith(
      mockDb,
      expect.objectContaining({
        query: 'camera',
        categoryId: 'cat-1',
        locationId: 'loc-1',
        condition: 'USED',
        minPrice: 100,
        maxPrice: 500,
        page: 1,
        limit: 100,
      }),
    );
    expect(searchMocks.synchronize).toHaveBeenCalledOnce();
    expect(searchMocks.search).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'camera',
        categoryId: 'cat-1',
        locationId: 'loc-1',
        condition: 'USED',
        minPrice: 100,
        maxPrice: 500,
        page: 1,
        limit: 501,
      }),
    );
    expect(mockDb.listing.count).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'ACTIVE',
          categoryId: 'cat-1',
          locationId: 'loc-1',
          condition: 'USED',
          price: { gte: 100, lte: 500 },
        }),
      }),
    );
    expect(mockDb.listing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 0,
        take: 100,
        where: expect.objectContaining({
          AND: expect.arrayContaining([
            expect.objectContaining({
              status: 'ACTIVE',
              categoryId: 'cat-1',
              locationId: 'loc-1',
              condition: 'USED',
              price: { gte: 100, lte: 500 },
            }),
          ]),
        }),
      }),
    );
    expect(mockDb.agentMatch.create).toHaveBeenCalledTimes(1);
    expect(mockDb.agentMatch.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ listingId: 'new-match', status: 'NEW' }),
      }),
    );
    expect(mockDb.agentAction.create).toHaveBeenCalledTimes(1);
    expect(mockDb.agentAction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ actionType: 'MATCH_FOUND' }),
      }),
    );
  });
});
