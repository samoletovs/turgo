import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { matchesWhere, projectRow, rowsMatching } from '@/__tests__/prisma-fake';
import { mutateOverHttp, queryOverHttp, sessionFor } from '@/__tests__/trpc-http';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);

type Row = Record<string, unknown>;

/**
 * The Offer table with the schema's unique keys, enforced the way PostgreSQL does:
 * `@@unique([listingId, buyerId, status])`, a unique `supersededById`, and
 * `ON DELETE SET NULL` for offers that point at a deleted one.
 */
function offerTable(seed: Row[]) {
  let rows: Row[] = seed.map((row) => ({ supersededById: null, ...row }));
  let created = 0;

  function assertUnique(candidate: Row[]) {
    const statuses = new Set<string>();
    const successors = new Set<unknown>();
    for (const row of candidate) {
      const key = `${row.listingId}/${row.buyerId}/${row.status}`;
      const successor = row.supersededById;
      if (statuses.has(key) || (successor != null && successors.has(successor))) {
        throw Object.assign(new Error('Unique constraint failed on Offer'), { code: 'P2002' });
      }
      statuses.add(key);
      if (successor != null) successors.add(successor);
    }
  }

  function replace(next: Row[]) {
    assertUnique(next);
    rows = next;
  }

  const findOne = async (args: { where?: Row }) => {
    const row = rows.find((candidate) => matchesWhere(candidate, args.where));
    return row ? projectRow(row, args) : null;
  };

  return {
    byId: (id: string) => rows.find((row) => row.id === id),
    all: () => rows,
    findUnique: findOne,
    findFirst: findOne,
    findMany: async (args: { where?: Row }) =>
      rows.filter((row) => matchesWhere(row, args.where)).map((row) => projectRow(row, args)),
    count: async (args: { where?: Row }) =>
      rows.filter((row) => matchesWhere(row, args.where)).length,
    create: async ({ data }: { data: Row }) => {
      created += 1;
      const row = {
        id: `cnewoffer${String(created).padStart(16, '0')}`,
        createdAt: new Date(Date.UTC(2026, 11, 2, 0, created)),
        supersededById: null,
        ...data,
      };
      replace([...rows, row]);
      return { ...row };
    },
    update: async ({ where, data }: { where: Row; data: Row }) => {
      const target = rows.find((row) => matchesWhere(row, where));
      if (!target) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
      const updated = { ...target, ...data };
      replace(rows.map((row) => (row === target ? updated : row)));
      return { ...updated };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      let count = 0;
      const next = rows.map((row) => {
        if (!matchesWhere(row, where)) return row;
        count += 1;
        return { ...row, ...data };
      });
      replace(next);
      return { count };
    },
    deleteMany: async ({ where }: { where: Row }) => {
      const deleted = new Set(rows.filter((row) => matchesWhere(row, where)).map((row) => row.id));
      rows = rows
        .filter((row) => !deleted.has(row.id))
        .map((row) => (deleted.has(row.supersededById) ? { ...row, supersededById: null } : row));
      return { count: deleted.size };
    },
  };
}

describe('offers over /api/trpc', () => {
  const bikeId = 'clistingbike0000000000001';
  const lampId = 'clistinglamp0000000000001';
  const draftId = 'clistingdraft000000000001';
  const soldId = 'clistingsold0000000000001';
  const bikeAgentId = 'cagentbike000000000000001';
  const lampAgentId = 'cagentlamp000000000000001';
  const draftAgentId = 'cagentdraft00000000000001';
  const soldAgentId = 'cagentsold000000000000001';

  function listing(id: string, userId: string, status: string, price: number) {
    return {
      id,
      userId,
      status,
      title: 'Road bike',
      price,
      currency: 'EUR',
      viewCount: 0,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      expiresAt: null,
    };
  }

  function sellingAgent(id: string, agentListing: ReturnType<typeof listing>, extra: Row = {}) {
    return {
      id,
      userId: agentListing.userId,
      listingId: agentListing.id,
      status: 'ACTIVE',
      sellingStrategyId: 'SEALED_BID',
      urgency: 'ONE_WEEK',
      minimumPrice: 800,
      currentPrice: agentListing.price,
      totalInquiries: 0,
      strategyConfig: null,
      listing: agentListing,
      ...extra,
    };
  }

  // The bike sells by sealed bid with a secret minimum of €800; the lamp at a fixed €500.
  const agents = [
    sellingAgent(bikeAgentId, listing(bikeId, 'seller-1', 'ACTIVE', 1000)),
    sellingAgent(lampAgentId, listing(lampId, 'seller-2', 'ACTIVE', 500), {
      sellingStrategyId: 'FIXED_PRICE',
      minimumPrice: 400,
    }),
    sellingAgent(draftAgentId, listing(draftId, 'seller-1', 'DRAFT', 1000)),
    sellingAgent(soldAgentId, listing(soldId, 'seller-1', 'SOLD', 1000)),
  ];

  let offers: ReturnType<typeof offerTable>;

  function useOffers(seed: Row[] = []) {
    offers = offerTable(seed);
    for (const method of [
      'findUnique',
      'findFirst',
      'findMany',
      'count',
      'create',
      'update',
      'updateMany',
      'deleteMany',
    ] as const) {
      mockDb.offer[method].mockImplementation(offers[method]);
    }
  }

  function offerRow(id: string, listingId: string, buyerId: string, status: string, price: number) {
    const agent = agents.find((candidate) => candidate.listingId === listingId)!;
    return {
      id,
      listingId,
      buyerId,
      sellingAgentId: agent.id,
      status,
      price,
      isAboveMinimum: price >= agent.minimumPrice,
      createdAt: new Date('2026-12-01T12:00:00Z'),
    };
  }

  function submit(
    buyerId: string,
    offerPrice: number,
    target = { agentId: bikeAgentId, listingId: bikeId },
  ) {
    mockAuth.mockResolvedValue(sessionFor(buyerId));
    return mutateOverHttp('agent.submitOffer', {
      sellingAgentId: target.agentId,
      listingId: target.listingId,
      offerPrice,
    });
  }

  /** A copy of the table, to compare before and after a refused call. */
  function snapshot() {
    return offers.all().map((row) => ({ ...row }));
  }

  async function sellerOfferPrices() {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));
    const { status, data } = await queryOverHttp('agent.listOffers', { agentId: bikeAgentId });
    expect(status).toBe(200);
    return (data as { price: number }[]).map(({ price }) => price);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.sellingAgent.findFirst.mockImplementation(rowsMatching(agents));
    mockDb.sellingAgent.findUnique.mockImplementation(rowsMatching(agents));
    mockDb.agentAction.create.mockResolvedValue({});
    useOffers();
  });

  it("takes a buyer's second and third offer and shows the seller only the latest", async () => {
    for (const price of [900, 950, 990]) {
      const { status, data } = await submit('buyer-1', price);
      expect(status).toBe(200);
      expect(data).toMatchObject({ status: 'PENDING', offerId: expect.any(String) });
    }

    expect(await sellerOfferPrices()).toEqual([990]);
    const latest = offers.all().find((offer) => offer.price === 990)!;
    expect(offers.all().find((offer) => offer.price === 950)).toMatchObject({
      status: 'SUPERSEDED',
      supersededById: latest.id,
    });
  });

  it('answers an offer below the minimum exactly like one at the minimum', async () => {
    // Both buyers already made one cheap offer, which the agent silently rejected.
    expect((await submit('buyer-1', 500)).status).toBe(200);
    expect((await submit('buyer-2', 500)).status).toBe(200);

    const below = await submit('buyer-1', 600);
    const atMinimum = await submit('buyer-2', 800);

    expect(below.status).toBe(200);
    expect(atMinimum.status).toBe(200);
    const { offerId: belowId, ...belowAck } = below.data;
    const { offerId: atMinimumId, ...atMinimumAck } = atMinimum.data;
    expect(belowAck).toEqual(atMinimumAck);
    expect(belowId).toEqual(expect.any(String));
    expect(atMinimumId).toEqual(expect.any(String));
    expect(belowId).not.toBe(atMinimumId);

    // The agent still applies the minimum: the seller sees only the qualifying offer.
    expect(await sellerOfferPrices()).toEqual([800]);
  });

  it.each([
    {
      attempt: "another listing's agent",
      target: { agentId: bikeAgentId, listingId: lampId },
      buyer: 'buyer-1',
      status: 404,
    },
    {
      attempt: 'a listing that is not public',
      target: { agentId: draftAgentId, listingId: draftId },
      buyer: 'buyer-1',
      status: 404,
    },
    {
      attempt: 'a sold listing',
      target: { agentId: soldAgentId, listingId: soldId },
      buyer: 'buyer-1',
      status: 400,
    },
    {
      attempt: "the seller's own listing",
      target: { agentId: bikeAgentId, listingId: bikeId },
      buyer: 'seller-1',
      status: 400,
    },
  ])('refuses an offer through $attempt', async ({ target, buyer, status }) => {
    const response = await submit(buyer, 900, target);

    expect(response.status).toBe(status);
    expect(mockDb.offer.create).not.toHaveBeenCalled();
    expect(offers.all()).toEqual([]);
  });

  it('answers a repeat purchase like any other offer and keeps the first sale', async () => {
    const lamp = { agentId: lampAgentId, listingId: lampId };
    const first = await submit('buyer-1', 500, lamp);
    expect(first.status).toBe(200);
    expect(offers.all()).toEqual([expect.objectContaining({ price: 500, status: 'ACCEPTED' })]);

    const again = await submit('buyer-1', 520, lamp);

    expect(again.status).toBe(200);
    expect(again.data).toEqual({ ...first.data, offerId: expect.any(String) });
    expect(offers.all()).toEqual([
      expect.objectContaining({ price: 500, status: 'ACCEPTED' }),
      expect.objectContaining({ price: 520, status: 'REJECTED' }),
    ]);
  });

  it('does not show the seller a stored offer that names another listing', async () => {
    const stray = offerRow('cstrayoffer00000000000001', lampId, 'buyer-1', 'PENDING', 950);
    useOffers([{ ...stray, sellingAgentId: bikeAgentId }]);

    expect(await sellerOfferPrices()).toEqual([]);
  });

  describe('accepting and declining', () => {
    const chosen = 'cofferchosen0000000000001';
    const rival = 'cofferrival00000000000001';
    const rivalEarlier = 'cofferrivalold00000000001';
    const otherListing = 'cofferlamp000000000000001';

    beforeEach(() => {
      useOffers([
        offerRow(chosen, bikeId, 'buyer-1', 'PENDING', 900),
        offerRow(rival, bikeId, 'buyer-2', 'PENDING', 850),
        // The rival's earlier cheap offer, silently rejected.
        offerRow(rivalEarlier, bikeId, 'buyer-2', 'REJECTED', 500),
        offerRow(otherListing, lampId, 'buyer-1', 'PENDING', 450),
      ]);
    });

    it('lets the seller accept an offer and closes only the other offers on that listing', async () => {
      mockAuth.mockResolvedValue(sessionFor('seller-1'));

      const { status, data } = await mutateOverHttp('agent.acceptOffer', { offerId: chosen });

      expect(status).toBe(200);
      expect(data).toEqual({ success: true });
      expect(offers.byId(chosen)).toMatchObject({ status: 'ACCEPTED' });
      expect(offers.byId(rival)).toMatchObject({ status: 'REJECTED' });
      expect(offers.byId(otherListing)).toMatchObject({ status: 'PENDING' });
    });

    it('lets the seller decline an offer from a buyer who was turned down before', async () => {
      mockAuth.mockResolvedValue(sessionFor('seller-1'));

      const { status, data } = await mutateOverHttp('agent.declineOffer', { offerId: rival });

      expect(status).toBe(200);
      expect(data).toEqual({ success: true });
      expect(offers.byId(rival)).toMatchObject({ status: 'REJECTED' });
      expect(offers.byId(chosen)).toMatchObject({ status: 'PENDING' });
    });

    it.each([
      { procedure: 'agent.acceptOffer', caller: 'buyer-1' },
      { procedure: 'agent.acceptOffer', caller: 'seller-2' },
      { procedure: 'agent.declineOffer', caller: 'buyer-1' },
      { procedure: 'agent.declineOffer', caller: 'seller-2' },
    ])(
      "does not let $caller use $procedure on the seller's offer",
      async ({ procedure, caller }) => {
        mockAuth.mockResolvedValue(sessionFor(caller));
        const before = snapshot();

        const { status } = await mutateOverHttp(procedure, { offerId: chosen });

        expect(status).toBe(404);
        expect(offers.all()).toEqual(before);
      },
    );

    it("does not let a seller accept a stray offer that names another seller's listing", async () => {
      const stray = 'cstrayoffer00000000000001';
      useOffers([
        { ...offerRow(stray, lampId, 'buyer-2', 'PENDING', 600), sellingAgentId: bikeAgentId },
        offerRow(otherListing, lampId, 'buyer-1', 'PENDING', 450),
      ]);
      mockAuth.mockResolvedValue(sessionFor('seller-1'));
      const before = snapshot();

      const { status } = await mutateOverHttp('agent.acceptOffer', { offerId: stray });

      expect(status).toBe(404);
      expect(offers.all()).toEqual(before);
    });
  });
});
