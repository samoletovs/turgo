import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from 'next-auth';
import { type TRPCContext, createCallerFactory } from '@/server/trpc';
import { appRouter } from '@/server/trpc/router';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { GET as trpcGet, POST as trpcPost } from '@/app/api/trpc/[trpc]/route';
import { getSellerOffers } from '@/server/services/agent-selling';
import { allRowsMatching, rowsMatching } from '@/__tests__/prisma-fake';
import { queryOverHttp as trpcQuery, sessionFor as signedIn } from '@/__tests__/trpc-http';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);

// Mock agent-selling service (dynamic import used by handleOffer / getDailySummary)
vi.mock('@/server/services/agent-selling', () => ({
  evaluateOffer: vi.fn().mockResolvedValue({
    action: 'counter',
    counterPrice: 170,
    message: 'How about €170?',
    reasoning: 'Counter at €170',
  }),
  processIncomingOffer: vi.fn().mockResolvedValue({
    offerId: 'offer-1',
    message: 'Your offer has been submitted. The seller will review it and respond.',
    status: 'PENDING',
  }),
  generateDailySummary: vi.fn().mockResolvedValue({
    agentId: 'agent-1',
    listingTitle: 'Widget',
    date: '2026-02-22',
    metrics: { views: 50, inquiries: 2, offers: 1, priceChanges: 0 },
    highlights: ['Answered 2 buyer questions'],
    recommendations: [],
    pricingStatus: {
      currentPrice: 180,
      originalPrice: 200,
      changePercent: -10,
    },
  }),
  getSellerOffers: vi.fn(),
}));

// ─── Helpers ────────────────────────────────────────────────
const createCaller = createCallerFactory(appRouter);
const validCuid = 'clxxxxxxxxxxxxxxxxxxxxxxxxx';

function authedCtx(userId = 'user-1'): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: {
      user: {
        id: userId,
        name: 'Test',
        email: 't@t.com',
        role: 'USER',
        locale: 'en',
      },
      expires: new Date(Date.now() + 86400_000).toISOString(),
    },
    headers: new Headers(),
  };
}

function anonCtx(): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: null,
    headers: new Headers(),
  };
}

// ─── Reset mocks ────────────────────────────────────────────
beforeEach(() => {
  vi.clearAllMocks();
});

// ──────────────────────────────────────────────
// agent.createSelling
// ──────────────────────────────────────────────
describe('agent.createSelling', () => {
  const validInput = {
    listingId: validCuid,
    urgency: 'ONE_WEEK' as const,
    startingPrice: 200,
    minimumPrice: 100,
    autoRespond: true,
    autoNegotiate: false,
    autoBoost: false,
  };

  it('creates a selling agent with valid input', async () => {
    mockDb.sellingAgent.count.mockResolvedValue(0);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: { plan: { maxSellingAgents: 5 } },
    });
    mockDb.listing.findFirst.mockResolvedValue({ id: validCuid });
    mockDb.sellingAgent.create.mockResolvedValue({
      id: 'sa-1',
      ...validInput,
      currentPrice: 200,
      status: 'ACTIVE',
    });
    mockDb.listing.update.mockResolvedValue({});
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.agent.createSelling(validInput);

    expect(result.id).toBe('sa-1');
    expect(result.status).toBe('ACTIVE');
    expect(mockDb.sellingAgent.create).toHaveBeenCalledOnce();
    expect(mockDb.listing.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: validCuid },
        data: { managedByAgent: true },
      }),
    );
    expect(mockDb.agentAction.create).toHaveBeenCalledOnce();
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.createSelling(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('throws when plan limit exceeded', async () => {
    mockDb.sellingAgent.count.mockResolvedValue(1);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: { plan: { maxSellingAgents: 1 } },
    });

    const caller = createCaller(authedCtx());
    await expect(caller.agent.createSelling(validInput)).rejects.toThrow(/at most 1/);
  });

  it('defaults to 1 agent when no subscription', async () => {
    mockDb.sellingAgent.count.mockResolvedValue(1);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: null,
    });

    const caller = createCaller(authedCtx());
    await expect(caller.agent.createSelling(validInput)).rejects.toThrow(/at most 1/);
  });

  it('rejects invalid urgency value', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      caller.agent.createSelling({
        ...validInput,
        urgency: 'INVALID' as never,
      }),
    ).rejects.toThrow();
  });

  it('rejects negative startingPrice', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      caller.agent.createSelling({ ...validInput, startingPrice: -10 }),
    ).rejects.toThrow();
  });

  it('rejects negative minimumPrice', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.agent.createSelling({ ...validInput, minimumPrice: -5 })).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────
// agent.createBuying
// ──────────────────────────────────────────────
describe('agent.createBuying', () => {
  const validInput = {
    searchCriteria: { categoryId: 'cat-1', keywords: 'phone' },
    maxBudget: 500,
    targetPrice: 300,
    autoNegotiate: false,
    notifyPush: true,
    notifyEmail: true,
  };

  it('creates a buying agent with valid input', async () => {
    mockDb.buyingAgent.count.mockResolvedValue(0);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: { plan: { maxBuyingAgents: 3 } },
    });
    mockDb.buyingAgent.create.mockResolvedValue({
      id: 'ba-1',
      ...validInput,
      status: 'ACTIVE',
    });
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.agent.createBuying(validInput);

    expect(result.id).toBe('ba-1');
    expect(mockDb.buyingAgent.create).toHaveBeenCalledOnce();
    expect(mockDb.agentAction.create).toHaveBeenCalledOnce();
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.createBuying(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('throws when plan limit exceeded', async () => {
    mockDb.buyingAgent.count.mockResolvedValue(1);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: { plan: { maxBuyingAgents: 1 } },
    });

    const caller = createCaller(authedCtx());
    await expect(caller.agent.createBuying(validInput)).rejects.toThrow(/at most 1/);
  });

  it('rejects negative maxBudget', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.agent.createBuying({ ...validInput, maxBudget: -100 })).rejects.toThrow();
  });

  it('accepts empty searchCriteria', async () => {
    mockDb.buyingAgent.count.mockResolvedValue(0);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: { plan: { maxBuyingAgents: 3 } },
    });
    mockDb.buyingAgent.create.mockResolvedValue({
      id: 'ba-2',
      status: 'ACTIVE',
    });
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.agent.createBuying({
      ...validInput,
      searchCriteria: {},
    });
    expect(result.id).toBe('ba-2');
  });

  it('defaults to 3 agents when no subscription', async () => {
    mockDb.buyingAgent.count.mockResolvedValue(3);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'user-1',
      subscription: null,
    });

    const caller = createCaller(authedCtx());
    await expect(caller.agent.createBuying(validInput)).rejects.toThrow(/at most 3/);
  });
});

// ──────────────────────────────────────────────
// agent.updateStatus
// ──────────────────────────────────────────────
describe('agent.updateStatus', () => {
  const validInput = { agentId: validCuid, status: 'PAUSED' as const };

  it('updates a selling agent status', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue({
      id: validCuid,
      userId: 'user-1',
      status: 'ACTIVE',
    });
    mockDb.sellingAgent.update.mockResolvedValue({
      id: validCuid,
      status: 'PAUSED',
    });
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.agent.updateStatus(validInput);

    expect(result.status).toBe('PAUSED');
    expect(mockDb.sellingAgent.update).toHaveBeenCalledOnce();
    expect(mockDb.agentAction.create).toHaveBeenCalledOnce();
  });

  it('falls back to buying agent when selling agent not found', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue(null);
    mockDb.buyingAgent.findFirst.mockResolvedValue({
      id: validCuid,
      userId: 'user-1',
      status: 'ACTIVE',
    });
    mockDb.buyingAgent.update.mockResolvedValue({
      id: validCuid,
      status: 'PAUSED',
    });
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    const result = await caller.agent.updateStatus(validInput);

    expect(result.status).toBe('PAUSED');
    expect(mockDb.buyingAgent.update).toHaveBeenCalledOnce();
    expect(mockDb.agentAction.create).toHaveBeenCalledOnce();
  });

  it('sets completedAt when status is COMPLETED', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue({
      id: validCuid,
      userId: 'user-1',
      status: 'ACTIVE',
    });
    mockDb.sellingAgent.update.mockResolvedValue({
      id: validCuid,
      status: 'COMPLETED',
      completedAt: new Date(),
    });
    mockDb.agentAction.create.mockResolvedValue({});

    const caller = createCaller(authedCtx());
    await caller.agent.updateStatus({
      agentId: validCuid,
      status: 'COMPLETED',
    });

    expect(mockDb.sellingAgent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ completedAt: expect.any(Date) }),
      }),
    );
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.updateStatus(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('rejects invalid status enum', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      caller.agent.updateStatus({
        agentId: validCuid,
        status: 'INVALID' as never,
      }),
    ).rejects.toThrow();
  });

  it('rejects non-cuid agentId', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      caller.agent.updateStatus({ agentId: 'not-a-cuid', status: 'PAUSED' }),
    ).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────
// agent.submitOffer (strategy-based offer submission)
// ──────────────────────────────────────────────
describe('agent.submitOffer', () => {
  const validInput = {
    sellingAgentId: validCuid,
    listingId: validCuid,
    offerPrice: 150,
    message: "I'm interested!",
  };

  it('submits an offer and returns a BuyerOfferAck', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue({
      userId: 'seller-1',
      listing: { userId: 'seller-1', status: 'ACTIVE' },
    });
    mockDb.sellingAgent.findUnique.mockResolvedValue({
      id: 'sa-1',
      sellingStrategyId: 'SEALED_BID',
      strategyConfig: null,
      minimumPrice: 100,
      currentPrice: null,
      urgency: 'ONE_WEEK',
      totalInquiries: 0,
      listing: {
        id: validCuid,
        title: 'Test Listing',
        price: 200,
        currency: 'EUR',
        viewCount: 10,
        createdAt: new Date(),
        expiresAt: null,
      },
    });
    mockDb.offer.findFirst.mockResolvedValue(null);
    mockDb.offer.create.mockResolvedValue({
      id: 'offer-1',
      price: 150,
      status: 'PENDING',
      createdAt: new Date(),
    });

    const caller = createCaller(authedCtx());
    const result = await caller.agent.submitOffer(validInput);

    expect(result).toHaveProperty('offerId');
    expect(result).toHaveProperty('message');
    expect(result).toHaveProperty('status');
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.submitOffer(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('rejects non-positive amount', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.agent.submitOffer({ ...validInput, offerPrice: -10 })).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────
// agent.acceptOffer / agent.declineOffer
// ──────────────────────────────────────────────
describe('agent.acceptOffer', () => {
  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.acceptOffer({ offerId: validCuid })).rejects.toThrow(/UNAUTHORIZED/);
  });
});

describe('agent.declineOffer', () => {
  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.declineOffer({ offerId: validCuid })).rejects.toThrow(/UNAUTHORIZED/);
  });
});

// ──────────────────────────────────────────────
// agent.getDailySummary
// ──────────────────────────────────────────────
describe('agent.getDailySummary', () => {
  it('returns a daily summary for owned agent', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue({
      id: validCuid,
      userId: 'user-1',
    });

    const caller = createCaller(authedCtx());
    const result = await caller.agent.getDailySummary({ agentId: validCuid });

    expect(result).toHaveProperty('agentId');
    expect(result).toHaveProperty('metrics');
    expect(result).toHaveProperty('highlights');
  });

  it('throws when agent not found', async () => {
    mockDb.sellingAgent.findFirst.mockResolvedValue(null);

    const caller = createCaller(authedCtx());
    await expect(caller.agent.getDailySummary({ agentId: validCuid })).rejects.toThrow(
      'Agent not found',
    );
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.agent.getDailySummary({ agentId: validCuid })).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });
});

// ──────────────────────────────────────────────
// Agent ownership over the real /api/trpc route
// ──────────────────────────────────────────────
describe('agent ownership over /api/trpc', () => {
  const sellingAgentId = 'csellingagent000000000001';
  const buyingAgentId = 'cbuyingagent0000000000001';
  const sellerListingId = 'csellerlisting00000000001';

  const sellingAgents = [{ id: sellingAgentId, userId: 'seller-1' }];
  const buyingAgents = [{ id: buyingAgentId, userId: 'buyer-1' }];
  const listings = [{ id: sellerListingId, userId: 'seller-1' }];

  // A sealed-bid log entry records the seller's minimum price.
  const sellerActions = [
    {
      id: 'action-1',
      sellingAgentId,
      buyingAgentId: null,
      agentType: 'SELLING',
      actionType: 'AUTO_NEGOTIATE',
      description: 'Offer €700 is below minimum €7341. Silently rejected.',
      metadata: { offerPrice: 700 },
      createdAt: new Date('2026-12-01T10:00:00Z'),
    },
  ];
  const buyerActions = [
    {
      id: 'action-2',
      sellingAgentId: null,
      buyingAgentId,
      agentType: 'BUYING',
      actionType: 'LISTING_CREATED',
      description: 'Buying agent started — budget €900',
      metadata: null,
      createdAt: new Date('2026-12-01T11:00:00Z'),
    },
  ];
  const sellerOffers = [
    {
      offerId: 'offer-1',
      price: 6123,
      isAboveMinimum: true,
      createdAt: new Date('2026-12-01T12:00:00Z'),
      expiresAt: null,
      status: 'PENDING' as const,
      buyerLabel: 'Buyer #1',
    },
  ];

  function sessionFor(userId: string): Session {
    return {
      user: { id: userId, email: `${userId}@example.test`, role: 'USER', locale: 'en' },
      expires: '',
    };
  }

  async function readResponse(response: Response) {
    const body = await response.text();
    return { status: response.status, body, data: JSON.parse(body).result?.data?.json };
  }

  function queryOverHttp(path: string, input: unknown) {
    const query = encodeURIComponent(JSON.stringify({ json: input }));
    const request = new Request(`http://localhost/api/trpc/${path}?input=${query}`);
    return trpcGet(request as Parameters<typeof trpcGet>[0]).then(readResponse);
  }

  function mutateOverHttp(path: string, input: unknown) {
    const request = new Request(`http://localhost/api/trpc/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: input }),
    });
    return trpcPost(request as Parameters<typeof trpcPost>[0]).then(readResponse);
  }

  beforeEach(() => {
    mockDb.sellingAgent.findFirst.mockImplementation(rowsMatching(sellingAgents));
    mockDb.buyingAgent.findFirst.mockImplementation(rowsMatching(buyingAgents));
    mockDb.listing.findFirst.mockImplementation(rowsMatching(listings));
    mockDb.agentAction.findMany.mockResolvedValue(sellerActions);
    vi.mocked(getSellerOffers).mockResolvedValue(sellerOffers);
  });

  it("does not show a selling agent's activity log to another user", async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));

    const { status, body } = await queryOverHttp('agent.getActions', {
      agentId: sellingAgentId,
      limit: 20,
    });

    expect(status).toBe(404);
    expect(body).not.toContain('7341');
    expect(mockDb.agentAction.findMany).not.toHaveBeenCalled();
  });

  it('shows the seller their own agent activity log', async () => {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));

    const { status, data } = await queryOverHttp('agent.getActions', {
      agentId: sellingAgentId,
      limit: 20,
    });

    expect(status).toBe(200);
    expect(data.actions).toEqual([expect.objectContaining({ id: 'action-1' })]);
  });

  it('shows the buyer their own buying agent activity log', async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));
    mockDb.agentAction.findMany.mockResolvedValue(buyerActions);

    const { status, data } = await queryOverHttp('agent.getActions', {
      agentId: buyingAgentId,
      limit: 20,
    });

    expect(status).toBe(200);
    expect(data.actions).toEqual([expect.objectContaining({ id: 'action-2' })]);
  });

  it("does not show a selling agent's offers to another user", async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));

    const { status, body } = await queryOverHttp('agent.listOffers', { agentId: sellingAgentId });

    expect(status).toBe(404);
    expect(body).not.toContain('6123');
    expect(getSellerOffers).not.toHaveBeenCalled();
  });

  it('shows the seller the offers on their own agent', async () => {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));

    const { status, data } = await queryOverHttp('agent.listOffers', { agentId: sellingAgentId });

    expect(status).toBe(200);
    expect(data).toEqual([expect.objectContaining({ offerId: 'offer-1', price: 6123 })]);
    expect(getSellerOffers).toHaveBeenCalledWith(sellingAgentId);
  });

  it("does not attach a selling agent to another user's listing", async () => {
    mockAuth.mockResolvedValue(sessionFor('intruder-1'));
    mockDb.sellingAgent.count.mockResolvedValue(0);
    mockDb.user.findUnique.mockResolvedValue({
      id: 'intruder-1',
      subscription: { plan: { maxSellingAgents: 5 } },
    });
    mockDb.sellingAgent.create.mockResolvedValue({ id: 'cintruderagent00000000001' });
    mockDb.listing.update.mockResolvedValue({});
    mockDb.agentAction.create.mockResolvedValue({});

    const { status } = await mutateOverHttp('agent.createSelling', {
      listingId: sellerListingId,
      urgency: 'ONE_DAY',
      startingPrice: 1000,
      minimumPrice: 10,
    });

    expect(status).toBe(404);
    expect(mockDb.sellingAgent.create).not.toHaveBeenCalled();
    expect(mockDb.listing.update).not.toHaveBeenCalled();
  });
});

// ──────────────────────────────────────────────
// Listings in agent views over the real /api/trpc route
// ──────────────────────────────────────────────
describe('listings in agent views over /api/trpc', () => {
  // Distinctive values, so the raw response body can be searched for them.
  const sellerEmail = 'seller-private-inbox@example.test';
  const sellerAiPrice = 4321.5;
  const ownEmail = 'my-own-inbox@example.test';
  const ownAiPrice = 1234.5;

  function storedListing(
    id: string,
    userId: string,
    contactEmail: string,
    aiSuggestedPrice: number,
  ) {
    return {
      id,
      userId,
      title: `Road bike ${id}`,
      slug: `road-bike-${id}`,
      description: 'A light road bike in good condition.',
      price: 1100,
      currency: 'EUR',
      negotiable: true,
      condition: 'USED',
      status: 'ACTIVE',
      managedByAgent: true,
      viewCount: 3,
      contactPhone: null,
      contactEmail,
      aiGeneratedDescription: true,
      aiSuggestedPrice,
      address: null,
      latitude: 56.95,
      longitude: 24.1,
      expiresAt: null,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      updatedAt: new Date('2026-12-01T00:00:00Z'),
      categoryId: 'cat-1',
      locationId: 'loc-1',
      location: { id: 'loc-1', name: { en: 'Riga' } },
      images: [
        { id: `img-${id}`, listingId: id, url: `https://example.test/${id}.jpg`, isPrimary: true },
      ],
      priceHistory: [
        { id: `price-${id}`, listingId: id, price: 1100, changedAt: new Date('2026-12-01') },
      ],
    };
  }

  const ownListing = storedListing('cownlisting00000000000001', 'user-1', ownEmail, ownAiPrice);
  const otherListing = storedListing(
    'cotherlisting000000000001',
    'seller-2',
    sellerEmail,
    sellerAiPrice,
  );

  const ownSellingAgent = {
    id: 'cownsellingagent000000001',
    userId: 'user-1',
    listingId: ownListing.id,
    status: 'ACTIVE',
    currentPrice: 1100,
    listing: ownListing,
    actions: [],
  };
  // Attached to another seller's listing before createSelling checked ownership.
  const attachedSellingAgent = {
    ...ownSellingAgent,
    id: 'cattachedagent00000000001',
    listingId: otherListing.id,
    listing: otherListing,
  };
  const buyingAgent = {
    id: 'cbuyingagent0000000000001',
    userId: 'user-1',
    status: 'ACTIVE',
    searchCriteria: { query: 'road bike' },
    maxBudget: 1500,
    matchCount: 1,
    bestMatchScore: 87,
    actions: [],
    matches: [{ id: 'match-1', listingId: otherListing.id, dealScore: 87, listing: otherListing }],
  };

  function useSellingAgents(sellingAgents: Record<string, unknown>[]) {
    mockDb.sellingAgent.findMany.mockImplementation(allRowsMatching(sellingAgents));
    mockDb.sellingAgent.findFirst.mockImplementation(rowsMatching(sellingAgents));
  }

  function expectNoSellerSecrets(body: string) {
    for (const secret of [sellerEmail, String(sellerAiPrice)]) expect(body).not.toContain(secret);
  }

  beforeEach(() => {
    mockAuth.mockResolvedValue(signedIn('user-1'));
    useSellingAgents([ownSellingAgent]);
    mockDb.buyingAgent.findMany.mockImplementation(allRowsMatching([buyingAgent]));
    mockDb.buyingAgent.findFirst.mockImplementation(rowsMatching([buyingAgent]));
  });

  it("does not send another seller's contact email or AI price with a buying agent", async () => {
    const { status, body, data } = await trpcQuery('agent.myAgents');

    expect(status).toBe(200);
    expectNoSellerSecrets(body);
    expect(data.buyingAgents[0].matches[0].listing).toMatchObject({
      id: otherListing.id,
      title: otherListing.title,
      slug: otherListing.slug,
      price: 1100,
      images: [expect.objectContaining({ url: otherListing.images[0].url })],
    });
  });

  it("does not send another seller's contact email or AI price with a buying agent's detail", async () => {
    const { status, body, data } = await trpcQuery('agent.getById', { id: buyingAgent.id });

    expect(status).toBe(200);
    expectNoSellerSecrets(body);
    expect(data).toMatchObject({ type: 'buying', agent: { id: buyingAgent.id } });
    expect(data.agent.matches[0].listing).toMatchObject({
      id: otherListing.id,
      title: otherListing.title,
      price: 1100,
      location: otherListing.location,
      images: [expect.objectContaining({ url: otherListing.images[0].url })],
    });
  });

  it.each(['agent.myAgents', 'agent.getById'])(
    'returns only visible matched listings through %s',
    async (path) => {
      const listings = [
        { ...otherListing, id: 'active', title: 'Active match', status: 'ACTIVE' },
        { ...otherListing, id: 'sold', title: 'Sold match', status: 'SOLD' },
        { ...otherListing, id: 'draft', title: 'Draft match', status: 'DRAFT' },
        { ...otherListing, id: 'moderation', title: 'Moderation match', status: 'MODERATION' },
        { ...otherListing, id: 'rejected', title: 'Rejected match', status: 'REJECTED' },
        { ...otherListing, id: 'expired', title: 'Expired match', status: 'EXPIRED' },
        { ...ownListing, id: 'own-draft', title: 'Own draft match', status: 'DRAFT' },
      ];
      const agentWithMatches = {
        ...buyingAgent,
        matches: listings.map((listing) => ({
          id: listing.id,
          listingId: listing.id,
          dealScore: 87,
          listing,
        })),
      };
      mockDb.buyingAgent.findMany.mockImplementation(allRowsMatching([agentWithMatches]));
      mockDb.buyingAgent.findFirst.mockImplementation(rowsMatching([agentWithMatches]));

      const { status, body, data } = await trpcQuery(
        path,
        path === 'agent.getById' ? { id: buyingAgent.id } : undefined,
      );

      expect(status).toBe(200);
      const returnedMatches =
        path === 'agent.myAgents' ? data.buyingAgents[0].matches : data.agent.matches;
      expect(returnedMatches.map(({ id }: { id: string }) => id)).toEqual([
        'active',
        'sold',
        'own-draft',
      ]);
      for (const title of ['Draft match', 'Moderation match', 'Rejected match', 'Expired match']) {
        expect(body).not.toContain(title);
      }
    },
  );

  it.each(['agent.myAgents', 'agent.getById'])(
    'does not return hidden matches from an unfiltered database result through %s',
    async (path) => {
      const listings = [
        { id: 'active', status: 'ACTIVE', userId: 'seller-2' },
        { id: 'sold', status: 'SOLD', userId: 'seller-2' },
        { id: 'draft', status: 'DRAFT', userId: 'seller-2' },
        { id: 'moderation', status: 'MODERATION', userId: 'seller-2' },
        { id: 'rejected', status: 'REJECTED', userId: 'seller-2' },
        { id: 'expired', status: 'EXPIRED', userId: 'seller-2' },
        { id: 'own-draft', status: 'DRAFT', userId: 'user-1' },
      ];
      const unfilteredAgent = {
        ...buyingAgent,
        matches: listings.map((listing) => ({
          id: listing.id,
          listingId: listing.id,
          dealScore: 87,
          listing: { ...listing, title: `Title ${listing.id}`, price: 1100, images: [] },
        })),
      };
      mockDb.buyingAgent.findMany.mockResolvedValue([unfilteredAgent]);
      mockDb.buyingAgent.findFirst.mockResolvedValue(unfilteredAgent);

      const { status, body, data } = await trpcQuery(
        path,
        path === 'agent.getById' ? { id: buyingAgent.id } : undefined,
      );

      expect(status).toBe(200);
      const matches = path === 'agent.myAgents' ? data.buyingAgents[0].matches : data.agent.matches;
      expect(matches.map(({ id }: { id: string }) => id)).toEqual(['active', 'sold', 'own-draft']);
      for (const match of matches) expect(match.listing).not.toHaveProperty('userId');
      for (const id of ['draft', 'moderation', 'rejected', 'expired']) {
        expect(body).not.toContain(`Title ${id}"`);
      }
      const query = path === 'agent.myAgents' ? mockDb.buyingAgent.findMany : mockDb.buyingAgent.findFirst;
      expect(query.mock.calls[0][0].include.matches.include.listing.select.userId).toBe(true);
    },
  );

  it('still sends the seller their own listing in full with their selling agent', async () => {
    const { status, data } = await trpcQuery('agent.myAgents');

    expect(status).toBe(200);
    expect(data.sellingAgents).toHaveLength(1);
    expect(data.sellingAgents[0].listing).toMatchObject({
      id: ownListing.id,
      slug: ownListing.slug,
      contactEmail: ownEmail,
      aiSuggestedPrice: ownAiPrice,
      images: [expect.objectContaining({ url: ownListing.images[0].url })],
    });
  });

  it("still sends the seller their own listing in full with their selling agent's detail", async () => {
    const { status, data } = await trpcQuery('agent.getById', { id: ownSellingAgent.id });

    expect(status).toBe(200);
    expect(data).toMatchObject({
      type: 'selling',
      agent: {
        id: ownSellingAgent.id,
        listing: {
          contactEmail: ownEmail,
          aiSuggestedPrice: ownAiPrice,
          priceHistory: [expect.objectContaining({ price: 1100 })],
        },
      },
    });
  });

  it("does not list a selling agent attached to another seller's listing", async () => {
    useSellingAgents([ownSellingAgent, attachedSellingAgent]);

    const { status, body, data } = await trpcQuery('agent.myAgents');

    expect(status).toBe(200);
    expectNoSellerSecrets(body);
    expect(data.sellingAgents.map(({ id }: { id: string }) => id)).toEqual([ownSellingAgent.id]);
  });

  it("answers for a selling agent attached to another seller's listing as for a missing one", async () => {
    useSellingAgents([ownSellingAgent, attachedSellingAgent]);

    const attached = await trpcQuery('agent.getById', { id: attachedSellingAgent.id });
    const missing = await trpcQuery('agent.getById', { id: 'cmissingagent000000000001' });

    expectNoSellerSecrets(attached.body);
    expect(attached.data).toBeUndefined();
    expect(attached.status).toBe(missing.status);
    expect(attached.body).toContain('Agent not found');
  });
});
