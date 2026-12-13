import { isValidElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { allRowsMatching } from '@/__tests__/prisma-fake';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));
vi.mock('@/i18n/navigation', () => ({ Link: () => null }));
vi.mock('@/components/listing-card', () => ({ ListingCard: () => null }));

import FavoritesPage from '@/app/[locale]/favorites/page';
import { ListingCard } from '@/components/listing-card';
import { auth } from '@/lib/auth';

type CardListing = { id: string; title: string };

/** The listings the page renders as cards. */
function cardListings(node: unknown): CardListing[] {
  if (Array.isArray(node)) return node.flatMap(cardListings);
  if (!isValidElement<{ children?: unknown; listing?: CardListing }>(node)) return [];
  if (node.type === ListingCard && node.props.listing) return [node.props.listing];
  return cardListings(node.props.children);
}

describe('favorites page', () => {
  const activeId = 'clistingactive00000000001';
  const soldId = 'clistingsold0000000000001';
  const draftId = 'clistingdraft000000000001';
  const rejectedId = 'clistingrejected000000001';
  const ownDraftId = 'clistingowndraft000000001';

  function storedListing(id: string, userId: string, status: string) {
    return {
      id,
      userId,
      status,
      title: `Listing ${id}`,
      slug: `listing-${id}`,
      price: 250,
      currency: 'EUR',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      images: [{ id: `img-${id}`, listingId: id, url: `https://example.test/${id}.jpg` }],
      location: null,
      boosts: [],
    };
  }

  const listings = [
    storedListing(activeId, 'seller-1', 'ACTIVE'),
    storedListing(soldId, 'seller-1', 'SOLD'),
    storedListing(draftId, 'seller-1', 'DRAFT'),
    storedListing(rejectedId, 'seller-1', 'REJECTED'),
    storedListing(ownDraftId, 'buyer-1', 'DRAFT'),
  ];

  // Saved while public; since then the seller unpublished one and moderators rejected another.
  const favorites = listings.map((listing, index) => ({
    id: `fav-${index}`,
    userId: 'buyer-1',
    listingId: listing.id,
    createdAt: new Date('2026-12-02T00:00:00Z'),
    listing,
  }));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(auth).mockResolvedValue({
      user: { id: 'buyer-1', email: 'buyer-1@example.test', role: 'USER', locale: 'en' },
      expires: '',
    });
    mockDb.favorite.findMany.mockImplementation(allRowsMatching(favorites));
  });

  it('shows only the saved listings the user may still see', async () => {
    const page = await FavoritesPage({ params: Promise.resolve({ locale: 'en' }) });

    const shown = cardListings(page);
    expect(shown.map(({ id }) => id)).toEqual([activeId, soldId, ownDraftId]);
    expect(shown[0]).toMatchObject({ title: `Listing ${activeId}`, price: 250 });
  });
});
