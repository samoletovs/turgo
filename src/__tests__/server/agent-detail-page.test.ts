import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { matchesWhere } from '@/__tests__/prisma-fake';
import { sessionFor } from '@/__tests__/trpc-http';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({ Link: () => null }));

import AgentDetailPage from '@/app/[locale]/dashboard/agents/[id]/page';
import { auth } from '@/lib/auth';

describe('buying agent detail page', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(sessionFor('buyer-1'));
    mockDb.sellingAgent.findUnique.mockResolvedValue(null);
    mockDb.buyingAgent.findUnique.mockResolvedValue({
      id: 'agent-1',
      userId: 'buyer-1',
      status: 'ACTIVE',
      maxBudget: 1000,
      createdAt: new Date('2026-12-01'),
      actions: [],
      matches: [],
      _count: { actions: 0, matches: 0 },
    });
  });

  it('queries only matches with listings visible to the buyer', async () => {
    await AgentDetailPage({ params: Promise.resolve({ locale: 'en', id: 'agent-1' }) });

    const where = mockDb.buyingAgent.findUnique.mock.calls[0][0].include.matches.where;
    expect(where).toBeDefined();
    const matches = [
      { listing: { id: 'active', userId: 'seller-1', status: 'ACTIVE' } },
      { listing: { id: 'sold', userId: 'seller-1', status: 'SOLD' } },
      { listing: { id: 'draft', userId: 'seller-1', status: 'DRAFT' } },
      { listing: { id: 'moderation', userId: 'seller-1', status: 'MODERATION' } },
      { listing: { id: 'rejected', userId: 'seller-1', status: 'REJECTED' } },
      { listing: { id: 'expired', userId: 'seller-1', status: 'EXPIRED' } },
      { listing: { id: 'own-draft', userId: 'buyer-1', status: 'DRAFT' } },
    ];
    expect(matches.filter((match) => matchesWhere(match, where)).map((match) => match.listing.id))
      .toEqual(['active', 'sold', 'own-draft']);
  });
});
