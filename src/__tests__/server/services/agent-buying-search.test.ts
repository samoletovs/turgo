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

const nonmatchingIds = [
  'below-minimum',
  'over-budget',
  'private-listing',
  'wrong-category',
  'wrong-location',
  'wrong-condition',
];

type Where = Record<string, unknown>;

/** Minimal in-memory evaluation of the Prisma listing filters used by search-read. */
function matchesWhere(record: Record<string, unknown>, where: Where): boolean {
  return Object.entries(where).every(([field, condition]) => {
    if (field === 'AND') return (condition as Where[]).every((part) => matchesWhere(record, part));
    if (field === 'OR') return (condition as Where[]).some((part) => matchesWhere(record, part));
    const value = record[field];
    if (typeof condition !== 'object' || condition === null) return value === condition;
    const filter = condition as Where;
    return Object.entries(filter).every(([operator, operand]) => {
      switch (operator) {
        case 'in':
          return (operand as unknown[]).includes(value);
        case 'gte':
          return Number(value) >= Number(operand);
        case 'lte':
          return Number(value) <= Number(operand);
        case 'contains':
          return filter.mode === 'insensitive'
            ? String(value).toLowerCase().includes(String(operand).toLowerCase())
            : String(value).includes(String(operand));
        case 'mode':
          return true;
        default:
          throw new Error(`Unsupported listing filter: ${field}.${operator}`);
      }
    });
  });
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
        ...nonmatchingIds.map(searchDocument),
      ],
      totalHits: 2 + nonmatchingIds.length,
    });
  });

  it('calls the real shared search-read path before excluding prior matches and creating one match', async () => {
    const records: Record<string, unknown>[] = [
      listing('already-matched'),
      listing('new-match'),
      listing('below-minimum', { price: 50 }),
      listing('over-budget', { price: 501 }),
      listing('private-listing', { status: 'DRAFT' }),
      listing('wrong-category', { categoryId: 'cat-2' }),
      listing('wrong-location', { locationId: 'loc-2' }),
      listing('wrong-condition', { condition: 'NEW' }),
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
    // Evaluate whatever filter the shared search path builds, so a missing filter lets
    // nonmatching records through instead of being masked by a hard-coded fixture filter.
    const filterRecords = (where: Where) => records.filter((record) => matchesWhere(record, where));
    mockDb.listing.count.mockImplementation(async ({ where }) => filterRecords(where).length);
    mockDb.listing.findMany.mockImplementation(async ({ where, skip = 0, take }) =>
      filterRecords(where).slice(skip, take === undefined ? undefined : skip + take),
    );
    mockDb.listing.findUnique.mockImplementation(
      async ({ where }) => records.find((record) => record.id === where.id) ?? null,
    );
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

    const scoredIds = mockDb.listing.findUnique.mock.calls.map(([args]) => args.where.id);
    const matchedIds = mockDb.agentMatch.create.mock.calls.map(([args]) => args.data.listingId);
    expect(scoredIds).toEqual(['new-match']);
    expect(matchedIds).toEqual(['new-match']);
    for (const id of nonmatchingIds) {
      expect(scoredIds).not.toContain(id);
      expect(matchedIds).not.toContain(id);
    }
  });
});
