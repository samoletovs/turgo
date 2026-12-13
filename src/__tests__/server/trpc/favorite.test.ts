import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { createCallerFactory } from '@/server/trpc';
import { favoriteRouter } from '@/server/trpc/routers/favorite';
import { auth } from '@/lib/auth';
import { allRowsMatching, countMatching, rowsMatching } from '@/__tests__/prisma-fake';
import { mutateOverHttp, queryOverHttp, sessionFor } from '@/__tests__/trpc-http';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);
const createCaller = createCallerFactory(favoriteRouter);

function authedCaller(userId = 'user-1') {
  return createCaller({
    db: mockDb as never,
    session: {
      user: { id: userId, email: 'test@test.com', role: 'USER', locale: 'en' },
      expires: '',
    },
    headers: new Headers(),
  });
}

function unauthCaller() {
  return createCaller({
    db: mockDb as never,
    session: null,
    headers: new Headers(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

// ──────────────────────────────────────────────────────────────
// toggle
// ──────────────────────────────────────────────────────────────
describe('toggle', () => {
  it('adds favorite when not already favorited', async () => {
    mockDb.favorite.findUnique.mockResolvedValue(null);
    mockDb.listing.findFirst.mockResolvedValue({ id: 'clxxxxxxxxxxxxxxxxxxxxxxxxx' });
    mockDb.favorite.create.mockResolvedValue({
      id: 'fav-1',
      userId: 'user-1',
      listingId: 'listing-1',
    });

    const result = await authedCaller().toggle({
      listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result.favorited).toBe(true);
    expect(mockDb.favorite.create).toHaveBeenCalledWith({
      data: { userId: 'user-1', listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx' },
    });
  });

  it('removes favorite when already favorited', async () => {
    mockDb.favorite.findUnique.mockResolvedValue({
      id: 'fav-1',
      userId: 'user-1',
      listingId: 'listing-1',
    });
    mockDb.favorite.delete.mockResolvedValue({ id: 'fav-1' });

    const result = await authedCaller().toggle({
      listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result.favorited).toBe(false);
    expect(mockDb.favorite.delete).toHaveBeenCalledWith({
      where: { id: 'fav-1' },
    });
  });

  it('rejects unauthenticated users', async () => {
    await expect(
      unauthCaller().toggle({ listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx' }),
    ).rejects.toThrow('UNAUTHORIZED');
  });
});

// ──────────────────────────────────────────────────────────────
// myFavorites
// ──────────────────────────────────────────────────────────────
describe('myFavorites', () => {
  it('returns paginated favorites for user', async () => {
    mockDb.favorite.findMany.mockResolvedValue([
      {
        id: 'fav-1',
        listing: {
          id: 'l1',
          title: 'Car',
          images: [],
          location: null,
          category: null,
        },
      },
      {
        id: 'fav-2',
        listing: {
          id: 'l2',
          title: 'Phone',
          images: [],
          location: null,
          category: null,
        },
      },
    ]);
    mockDb.favorite.count.mockResolvedValue(2);

    const result = await authedCaller().myFavorites({ page: 1, limit: 20 });

    expect(result.favorites).toHaveLength(2);
    expect(result.total).toBe(2);
    expect(result.page).toBe(1);
    expect(result.totalPages).toBe(1);
  });

  it('paginates correctly', async () => {
    mockDb.favorite.findMany.mockResolvedValue([]);
    mockDb.favorite.count.mockResolvedValue(50);

    const result = await authedCaller().myFavorites({ page: 3, limit: 10 });

    expect(result.totalPages).toBe(5);
    expect(result.page).toBe(3);
    expect(mockDb.favorite.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 20,
        take: 10,
      }),
    );
  });

  it('filters by user ID', async () => {
    mockDb.favorite.findMany.mockResolvedValue([]);
    mockDb.favorite.count.mockResolvedValue(0);

    await authedCaller('user-42').myFavorites({ page: 1, limit: 20 });

    expect(mockDb.favorite.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId: 'user-42' }),
      }),
    );
  });
});

// ──────────────────────────────────────────────────────────────
// isFavorited
// ──────────────────────────────────────────────────────────────
describe('isFavorited', () => {
  it('returns true when listing is favorited', async () => {
    mockDb.favorite.findUnique.mockResolvedValue({ id: 'fav-1' });

    const result = await authedCaller().isFavorited({
      listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result.favorited).toBe(true);
  });

  it('returns false when listing is not favorited', async () => {
    mockDb.favorite.findUnique.mockResolvedValue(null);

    const result = await authedCaller().isFavorited({
      listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(result.favorited).toBe(false);
  });

  it('checks correct user-listing combination', async () => {
    mockDb.favorite.findUnique.mockResolvedValue(null);

    await authedCaller('user-5').isFavorited({
      listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
    });

    expect(mockDb.favorite.findUnique).toHaveBeenCalledWith({
      where: {
        userId_listingId: {
          userId: 'user-5',
          listingId: 'clxxxxxxxxxxxxxxxxxxxxxxxxx',
        },
      },
    });
  });
});

// ──────────────────────────────────────────────────────────────
// Favorites over the real /api/trpc route
// ──────────────────────────────────────────────────────────────
describe('favorites over /api/trpc', () => {
  const activeId = 'clistingactive00000000001';
  const draftId = 'clistingdraft000000000001';
  const rejectedId = 'clistingrejected000000001';
  const ownDraftId = 'clistingowndraft000000001';
  const sellerEmail = 'seller-private-inbox@example.test';

  function storedListing(id: string, userId: string, status: string) {
    return {
      id,
      userId,
      status,
      title: `Listing ${id}`,
      price: 250,
      currency: 'EUR',
      contactEmail: sellerEmail,
      aiSuggestedPrice: 4321.5,
      images: [],
      location: null,
      category: null,
    };
  }

  const listings = [
    storedListing(activeId, 'seller-1', 'ACTIVE'),
    storedListing(draftId, 'seller-1', 'DRAFT'),
    storedListing(rejectedId, 'seller-1', 'REJECTED'),
    storedListing(ownDraftId, 'buyer-1', 'DRAFT'),
  ];

  // Saved before this listing was unpublished or rejected, or through the old open toggle.
  const favorites = listings.map((listing, index) => ({
    id: `fav-${index}`,
    userId: 'buyer-1',
    listingId: listing.id,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    listing,
  }));

  beforeEach(() => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));
    mockDb.listing.findFirst.mockImplementation(rowsMatching(listings));
    mockDb.favorite.findUnique.mockResolvedValue(null);
    mockDb.favorite.create.mockResolvedValue({ id: 'fav-new' });
    mockDb.favorite.findMany.mockImplementation(allRowsMatching(favorites));
    mockDb.favorite.count.mockImplementation(countMatching(favorites));
  });

  it.each([
    { status: 'draft', listingId: draftId },
    { status: 'rejected', listingId: rejectedId },
  ])("does not let a user save someone else's $status listing", async ({ listingId }) => {
    const { status } = await mutateOverHttp('favorite.toggle', { listingId });

    expect(status).toBe(404);
    expect(mockDb.favorite.create).not.toHaveBeenCalled();
  });

  it.each([
    { listing: 'a public listing', listingId: activeId },
    { listing: 'their own draft', listingId: ownDraftId },
  ])('lets a user save $listing', async ({ listingId }) => {
    const { status, data } = await mutateOverHttp('favorite.toggle', { listingId });

    expect(status).toBe(200);
    expect(data).toEqual({ favorited: true });
    expect(mockDb.favorite.create).toHaveBeenCalledWith({
      data: { userId: 'buyer-1', listingId },
    });
  });

  it('still lets a user remove a saved listing that is no longer public', async () => {
    mockDb.favorite.findUnique.mockResolvedValue(favorites[1]);

    const { status, data } = await mutateOverHttp('favorite.toggle', { listingId: draftId });

    expect(status).toBe(200);
    expect(data).toEqual({ favorited: false });
    expect(mockDb.favorite.delete).toHaveBeenCalledWith({ where: { id: favorites[1].id } });
  });

  it("lists only saved listings the user may see, without sellers' private fields", async () => {
    const { status, body, data } = await queryOverHttp('favorite.myFavorites', {
      page: 1,
      limit: 20,
    });

    expect(status).toBe(200);
    expect(data.favorites.map(({ listingId }: { listingId: string }) => listingId)).toEqual([
      activeId,
      ownDraftId,
    ]);
    expect(data.total).toBe(2);
    expect(data.favorites[0].listing).toMatchObject({ id: activeId, title: `Listing ${activeId}` });
    for (const secret of ['contactEmail', sellerEmail, 'aiSuggestedPrice', '4321.5']) {
      expect(body).not.toContain(secret);
    }
    expect(body).not.toContain(`Listing ${draftId}`);
    expect(body).not.toContain(`Listing ${rejectedId}`);
  });
});
