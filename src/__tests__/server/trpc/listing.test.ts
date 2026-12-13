import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from 'next-auth';
import { type TRPCContext, createCallerFactory } from '@/server/trpc';
import { appRouter } from '@/server/trpc/router';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { GET as trpcGet } from '@/app/api/trpc/[trpc]/route';

// Mock the view-counter service (fire-and-forget, no DB call)
vi.mock('@/server/services/view-counter', () => ({
  incrementViewCount: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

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
