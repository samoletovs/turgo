import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from 'next-auth';
import { type TRPCContext, createCallerFactory } from '@/server/trpc';
import { appRouter } from '@/server/trpc/router';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { getRedis } from '@/lib/redis';
import { GET as trpcGet } from '@/app/api/trpc/[trpc]/route';
import { allRowsMatching, countMatching, rowsMatching } from '@/__tests__/prisma-fake';
import { queryOverHttp, sessionFor as signedIn } from '@/__tests__/trpc-http';

// Mock the view-counter service (fire-and-forget, no DB call)
vi.mock('@/server/services/view-counter', () => ({
  incrementViewCount: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/redis', () => ({ getRedis: vi.fn() }));

const mockAuth = vi.mocked(auth);

// ─── Helpers ────────────────────────────────────────────────
const createCaller = createCallerFactory(appRouter);

function authedCtx(overrides: Partial<TRPCContext> = {}): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: {
      user: {
        id: 'user-1',
        name: 'Test',
        email: 't@t.com',
        role: 'USER',
        locale: 'en',
      },
      expires: new Date(Date.now() + 86400_000).toISOString(),
    },
    headers: new Headers(),
    ...overrides,
  };
}

function anonCtx(overrides: Partial<TRPCContext> = {}): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: null,
    headers: new Headers(),
    ...overrides,
  };
}

// ─── Reset mocks ────────────────────────────────────────────
beforeEach(() => {
  vi.clearAllMocks();
});

// ─── listing.create ─────────────────────────────────────────
describe('listing.create', () => {
  const validInput = {
    title: 'Great item for sale',
    description: 'A really nice item that is in great condition and worth buying right now.',
    price: 150,
    categoryId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
  };

  it('creates a listing with valid input', async () => {
    const fakeListing = {
      id: 'listing-1',
      ...validInput,
      slug: 'great-item-for-sale-abc123',
      userId: 'user-1',
      status: 'DRAFT',
      price: 150,
    };

    mockDb.listing.create.mockResolvedValue(fakeListing);
    mockDb.priceHistory.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.listing.create(validInput);

    expect(result).toMatchObject({ id: 'listing-1', status: 'DRAFT' });
    expect(mockDb.listing.create).toHaveBeenCalledOnce();
    expect(mockDb.priceHistory.create).toHaveBeenCalledWith({
      data: { listingId: 'listing-1', price: 150 },
    });
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.listing.create(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('throws on invalid input (short title)', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.listing.create({ ...validInput, title: 'Hi' })).rejects.toThrow();
  });

  it('throws on invalid input (negative price)', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.listing.create({ ...validInput, price: -5 })).rejects.toThrow();
  });
});

// ─── listing.getById ────────────────────────────────────────
describe('listing.getById', () => {
  it('returns listing with correct shape', async () => {
    const fakeListing = {
      id: 'listing-1',
      title: 'Test Listing',
      description: 'A test',
      price: 100,
      slug: 'test-listing',
      status: 'ACTIVE',
      user: { id: 'user-1', name: 'Test', avatar: null },
      category: { id: 'cat-1', name: 'Electronics' },
      location: null,
      images: [],
      attributes: [],
      sellingAgent: null,
      boosts: [],
      _count: { favorites: 0 },
    };

    mockDb.listing.findUnique.mockResolvedValue(fakeListing);

    const caller = createCaller(anonCtx());
    const result = await caller.listing.getById({
      id: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result).toMatchObject({
      id: 'listing-1',
      title: 'Test Listing',
      user: expect.objectContaining({ id: 'user-1' }),
      category: expect.objectContaining({ id: 'cat-1' }),
    });
    expect(mockDb.listing.findUnique).toHaveBeenCalledOnce();
    // viewCount is now incremented via Redis-backed incrementViewCount (fire-and-forget)
  });

  it('returns null for non-existent listing', async () => {
    mockDb.listing.findUnique.mockResolvedValue(null);

    const caller = createCaller(anonCtx());
    const result = await caller.listing.getById({
      id: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result).toBeNull();
    // Should NOT increment view count (incrementViewCount not called)
  });

  it('rejects invalid id format', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.listing.getById({ id: 'not-a-cuid' })).rejects.toThrow();
  });
});

// ─── listing.getById over the real /api/trpc route ──────────
describe('listing.getById over /api/trpc', () => {
  const listingId = 'clxxxxxxxxxxxxxxxxxxxxxxxxx';

  function sessionFor(userId: string): Session {
    return {
      user: { id: userId, email: `${userId}@example.test`, role: 'USER', locale: 'en' },
      expires: '',
    };
  }

  // Distinctive values, so the raw response body can be searched for them.
  const sellingAgent = {
    id: 'csellingagent000000000001',
    userId: 'seller-1',
    listingId,
    status: 'ACTIVE',
    urgency: 'ONE_DAY',
    sellingStrategyId: 'DUTCH_AUCTION',
    startingPrice: 1200,
    minimumPrice: 734.5,
    currentPrice: 1100,
    maxDiscountPercent: 38.25,
    autoRespond: true,
    autoNegotiate: true,
    autoBoost: false,
    strategyConfig: { startPrice: 1250 },
    deadline: new Date('2026-12-31T00:00:00Z'),
    priceAdjustSchedule: [{ day: 3, price: 911 }],
    totalViews: 40,
    totalInquiries: 4,
    totalOffers: 2,
    bestOfferPrice: 812,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    completedAt: null,
  };

  const listing = {
    id: listingId,
    userId: 'seller-1',
    title: 'Road bike',
    slug: 'road-bike',
    description: 'A light road bike in good condition.',
    price: 1100,
    currency: 'EUR',
    status: 'ACTIVE',
    user: { id: 'seller-1', name: 'Seller', avatar: null },
    category: { id: 'cat-1', name: { en: 'Bikes' } },
    location: null,
    images: [],
    attributes: [],
    sellingAgent,
    boosts: [
      {
        id: 'boost-1',
        listingId,
        type: 'FEATURED',
        startAt: new Date('2026-12-01T00:00:00Z'),
        endAt: new Date('2027-01-01T00:00:00Z'),
        stripePaymentId: 'pi_seller_payment',
        stripeEventId: 'evt_seller_payment',
      },
    ],
    _count: { favorites: 3 },
  };

  async function getListingOverHttp() {
    const input = encodeURIComponent(JSON.stringify({ json: { id: listingId } }));
    const request = new Request(`http://localhost/api/trpc/listing.getById?input=${input}`);
    const response = await trpcGet(request as Parameters<typeof trpcGet>[0]);
    const body = await response.text();
    return { status: response.status, body, data: JSON.parse(body).result?.data?.json };
  }

  beforeEach(() => {
    mockDb.listing.findUnique.mockResolvedValue(listing);
  });

  it.each([
    { viewer: 'an anonymous visitor', session: null },
    { viewer: 'a signed-in buyer', session: sessionFor('buyer-1') },
  ])("does not send the seller's minimum price or strategy to $viewer", async ({ session }) => {
    mockAuth.mockResolvedValue(session);

    const { status, body, data } = await getListingOverHttp();

    expect(status).toBe(200);
    expect(data.sellingAgent).toEqual({
      id: sellingAgent.id,
      status: 'ACTIVE',
      autoRespond: true,
      autoNegotiate: true,
      currentPrice: 1100,
    });
    for (const secret of [
      'minimumPrice',
      '734.5',
      'maxDiscountPercent',
      'strategyConfig',
      'priceAdjustSchedule',
      'bestOfferPrice',
      'pi_seller_payment',
      'evt_seller_payment',
    ]) {
      expect(body).not.toContain(secret);
    }
    expect(data.boosts).toEqual([expect.objectContaining({ id: 'boost-1', type: 'FEATURED' })]);
  });

  it('still sends the seller their own agent settings', async () => {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));

    const { status, data } = await getListingOverHttp();

    expect(status).toBe(200);
    expect(data.sellingAgent).toMatchObject({
      minimumPrice: 734.5,
      maxDiscountPercent: 38.25,
      strategyConfig: { startPrice: 1250 },
      priceAdjustSchedule: [{ day: 3, price: 911 }],
      bestOfferPrice: 812,
    });
    expect(data.boosts[0]).toMatchObject({ stripePaymentId: 'pi_seller_payment' });
  });
});

// ─── Public listing fields over the real /api/trpc route ────
describe('public listing fields over /api/trpc', () => {
  // Distinctive values, so the raw response body can be searched for them.
  const sellerEmail = 'seller-private-inbox@example.test';
  const aiPrice = 4321.5;
  const secrets = ['contactEmail', sellerEmail, 'aiSuggestedPrice', String(aiPrice)];

  function storedListing(id: string, status = 'ACTIVE') {
    return {
      id,
      userId: 'seller-1',
      title: `Road bike ${id}`,
      slug: `road-bike-${id}`,
      description: 'A light road bike in good condition.',
      price: 1100,
      currency: 'EUR',
      negotiable: true,
      condition: 'USED',
      status,
      managedByAgent: false,
      viewCount: 3,
      contactPhone: 'phone-shown-on-the-listing-page',
      contactEmail: sellerEmail,
      aiGeneratedDescription: true,
      aiSuggestedPrice: aiPrice,
      address: 'Street 1',
      latitude: 56.95,
      longitude: 24.1,
      expiresAt: null,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      updatedAt: new Date('2026-12-01T00:00:00Z'),
      categoryId: 'cat-1',
      locationId: null,
      user: { id: 'seller-1', name: 'Seller', avatar: null },
      category: { id: 'cat-1', slug: 'bikes', name: { en: 'Bikes' } },
      location: null,
      images: [
        { id: 'img-1', listingId: id, url: 'https://example.test/bike.jpg', isPrimary: true },
      ],
      attributes: [],
      sellingAgent: null,
      boosts: [
        {
          id: `boost-${id}`,
          listingId: id,
          type: 'FEATURED',
          startAt: new Date('2020-01-01T00:00:00Z'),
          endAt: new Date('2099-01-01T00:00:00Z'),
          stripePaymentId: null,
          stripeEventId: null,
        },
      ],
      _count: { favorites: 2 },
    };
  }

  const listings = [
    storedListing('clistingone00000000000001'),
    storedListing('clistingtwo00000000000001'),
  ];

  function expectNoSellerSecrets(text: string) {
    for (const secret of secrets) expect(text).not.toContain(secret);
  }

  beforeEach(() => {
    mockAuth.mockResolvedValue(null);
    mockDb.listing.findMany.mockImplementation(allRowsMatching(listings));
    mockDb.listing.count.mockImplementation(countMatching(listings));
    mockDb.listing.findUnique.mockImplementation(rowsMatching(listings));
    vi.mocked(getRedis).mockResolvedValue(null);
  });

  it("does not send sellers' contact email or AI price in a listing page to anyone", async () => {
    const { status, body, data } = await queryOverHttp('listing.list', { limit: 100 });

    expect(status).toBe(200);
    expectNoSellerSecrets(body);
    expect(data.total).toBe(2);
    expect(data.listings[0]).toMatchObject({
      id: listings[0].id,
      title: listings[0].title,
      price: 1100,
      images: [expect.objectContaining({ url: 'https://example.test/bike.jpg' })],
      category: expect.objectContaining({ slug: 'bikes' }),
      _count: { favorites: 2 },
    });
  });

  it('caches and serves featured listings without the private fields', async () => {
    const cache = new Map<string, string>();
    // An entry cached before the allowlist existed must not be served again.
    cache.set('cache:featured:8', JSON.stringify(listings));
    vi.mocked(getRedis).mockResolvedValue({
      get: async (key: string) => cache.get(key) ?? null,
      set: async (key: string, value: string) => {
        cache.set(key, value);
        return 'OK';
      },
    } as unknown as Awaited<ReturnType<typeof getRedis>>);

    const first = await queryOverHttp('listing.featured', { limit: 8 });
    const fromCache = await queryOverHttp('listing.featured', { limit: 8 });

    for (const response of [first, fromCache]) {
      expect(response.status).toBe(200);
      expectNoSellerSecrets(response.body);
      expect(response.data).toEqual([
        expect.objectContaining({ id: listings[0].id, title: listings[0].title }),
        expect.objectContaining({ id: listings[1].id, title: listings[1].title }),
      ]);
    }
    const written = [...cache.entries()].filter(([key]) => key !== 'cache:featured:8');
    expect(written).toHaveLength(1);
    expectNoSellerSecrets(written[0][1]);
    expect(mockDb.listing.findMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    { viewer: 'an anonymous visitor', session: null },
    { viewer: 'a signed-in buyer', session: signedIn('buyer-1') },
  ])("does not send a listing's private fields to $viewer", async ({ session }) => {
    mockAuth.mockResolvedValue(session);

    const { status, body, data } = await queryOverHttp('listing.getById', { id: listings[0].id });

    expect(status).toBe(200);
    expectNoSellerSecrets(body);
    // What the listing page shows every visitor is still there.
    expect(data).toMatchObject({
      title: listings[0].title,
      description: listings[0].description,
      contactPhone: 'phone-shown-on-the-listing-page',
      address: 'Street 1',
      user: { id: 'seller-1', name: 'Seller', avatar: null },
      images: [expect.objectContaining({ url: 'https://example.test/bike.jpg' })],
      _count: { favorites: 2 },
    });
  });

  it('still sends the seller their own private fields', async () => {
    mockAuth.mockResolvedValue(signedIn('seller-1'));

    const { status, data } = await queryOverHttp('listing.getById', { id: listings[0].id });

    expect(status).toBe(200);
    expect(data).toMatchObject({ contactEmail: sellerEmail, aiSuggestedPrice: aiPrice });
  });
});

// ─── Listings that are not public over the real /api/trpc route ─
describe('listings that are not public over /api/trpc', () => {
  const listingId = 'cprivatelisting0000000001';

  function listingIn(status: string) {
    return {
      id: listingId,
      userId: 'seller-1',
      title: 'Unpublished road bike',
      status,
      user: { id: 'seller-1', name: 'Seller', avatar: null },
      category: { id: 'cat-1', name: { en: 'Bikes' } },
      location: null,
      images: [],
      attributes: [],
      sellingAgent: null,
      boosts: [],
      _count: { favorites: 0 },
    };
  }

  function getListing() {
    return queryOverHttp('listing.getById', { id: listingId });
  }

  it.each(
    ['DRAFT', 'MODERATION', 'REJECTED', 'EXPIRED'].flatMap((status) => [
      { status, viewer: 'an anonymous visitor', session: null },
      { status, viewer: 'another user', session: signedIn('buyer-1') },
    ]),
  )('does not show a $status listing to $viewer', async ({ status, session }) => {
    mockDb.listing.findUnique.mockImplementation(rowsMatching([listingIn(status)]));
    mockAuth.mockResolvedValue(session);

    const { status: httpStatus, body, data } = await getListing();

    expect(httpStatus).toBe(200);
    expect(data).toBeNull();
    expect(body).not.toContain('Unpublished road bike');
  });

  it.each(['DRAFT', 'REJECTED', 'EXPIRED'])(
    'still shows the seller their own %s listing',
    async (status) => {
      mockDb.listing.findUnique.mockImplementation(rowsMatching([listingIn(status)]));
      mockAuth.mockResolvedValue(signedIn('seller-1'));

      const { data } = await getListing();

      expect(data).toMatchObject({ id: listingId, status });
    },
  );

  it('shows a sold listing to everyone, as the listing page does', async () => {
    mockDb.listing.findUnique.mockImplementation(rowsMatching([listingIn('SOLD')]));
    mockAuth.mockResolvedValue(null);

    const { data } = await getListing();

    expect(data).toMatchObject({ id: listingId, status: 'SOLD' });
  });

  it('does not list expired listings to the public', async () => {
    const expired = [listingIn('EXPIRED')];
    mockDb.listing.findMany.mockImplementation(allRowsMatching(expired));
    mockDb.listing.count.mockImplementation(countMatching(expired));
    mockAuth.mockResolvedValue(null);

    const { status, body } = await queryOverHttp('listing.list', { status: 'EXPIRED' });

    expect(status).toBe(400);
    expect(body).not.toContain('Unpublished road bike');
    expect(mockDb.listing.findMany).not.toHaveBeenCalled();
  });
});
