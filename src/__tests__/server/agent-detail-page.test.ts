import { isValidElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { allRowsMatching, rowsMatching } from '@/__tests__/prisma-fake';
import { sessionFor } from '@/__tests__/trpc-http';
import { visibleListingWhere } from '@/server/services/listing-view';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({ Link: () => null }));

import AgentDetailPage from '@/app/[locale]/dashboard/agents/[id]/page';
import AgentsPage from '@/app/[locale]/agents/page';
import AgentsListPage from '@/app/[locale]/dashboard/agents/page';
import { auth } from '@/lib/auth';

function renderedText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(renderedText).join(' ');
  if (isValidElement<{ children?: unknown }>(node)) return renderedText(node.props.children);
  return '';
}

describe('buying agent pages', () => {
  const listings = [
    { id: 'sold', userId: 'seller-1', title: 'Sold match', status: 'SOLD' },
    { id: 'active', userId: 'seller-1', title: 'Active match', status: 'ACTIVE' },
    { id: 'own-draft', userId: 'buyer-1', title: 'Own draft match', status: 'DRAFT' },
    { id: 'draft', userId: 'seller-1', title: 'Draft match', status: 'DRAFT' },
    { id: 'moderation', userId: 'seller-1', title: 'Moderation match', status: 'MODERATION' },
    { id: 'rejected', userId: 'seller-1', title: 'Rejected match', status: 'REJECTED' },
    { id: 'expired', userId: 'seller-1', title: 'Expired match', status: 'EXPIRED' },
  ].map((listing) => ({
    ...listing,
    slug: listing.id,
    price: 250,
    currency: 'EUR',
    images: [],
  }));
  const agentWithMatches = {
    id: 'agent-1',
    userId: 'buyer-1',
    status: 'ACTIVE',
    searchCriteria: { keywords: 'bike' },
    maxBudget: 1000,
    createdAt: new Date('2026-12-01'),
    actions: [],
    matches: listings.map((listing) => ({
      id: listing.id,
      listingId: listing.id,
      dealScore: 80,
      createdAt: new Date('2026-12-01'),
      listing,
    })),
    _count: { actions: 0, matches: listings.length },
  };
  const expectedMatchIds = ['sold', 'active', 'own-draft'];

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue(sessionFor('buyer-1'));
    mockDb.sellingAgent.findUnique.mockResolvedValue(null);
    mockDb.sellingAgent.findMany.mockResolvedValue([]);
    mockDb.buyingAgent.findMany.mockImplementation(allRowsMatching([agentWithMatches]));
    mockDb.buyingAgent.findUnique.mockImplementation(rowsMatching([agentWithMatches]));
  });

  it.each([
    ['detail', () => AgentDetailPage({ params: Promise.resolve({ locale: 'en', id: 'agent-1' }) })],
    ['agents', () => AgentsPage({ params: Promise.resolve({ locale: 'en' }) })],
    ['dashboard agents', () => AgentsListPage({ params: Promise.resolve({ locale: 'en' }) })],
  ])('returns and renders only visible matches on %s', async (page, render) => {
    const pageTree = await render();

    const query = page === 'detail' ? mockDb.buyingAgent.findUnique : mockDb.buyingAgent.findMany;
    expect(query).toHaveBeenCalledOnce();
    // The query itself must carry the visibility rule; the fake then applies it.
    expect(query.mock.calls[0][0].include.matches.where).toEqual({
      listing: visibleListingWhere('buyer-1'),
    });
    expect(query.mock.results[0].value).toBeDefined();
    const returnedAgent =
      page === 'detail'
        ? await query.mock.results[0].value
        : (await query.mock.results[0].value)[0];
    expect(returnedAgent.matches.map(({ id }: { id: string }) => id)).toEqual(expectedMatchIds);

    const text = renderedText(pageTree);
    const renderedVisibleTitles =
      page === 'dashboard agents'
        ? ['Sold match']
        : ['Sold match', 'Active match', 'Own draft match'];
    for (const title of renderedVisibleTitles) {
      expect(text).toContain(title);
    }
    for (const title of ['Draft match', 'Moderation match', 'Rejected match', 'Expired match']) {
      expect(text).not.toContain(title);
    }
  });
});
