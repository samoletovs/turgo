import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { projectRow, rowsMatching } from '@/__tests__/prisma-fake';
import { mutateOverHttp, queryOverHttp, sessionFor } from '@/__tests__/trpc-http';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);

// ──────────────────────────────────────────────
// The caller's own account over the real /api/trpc route
// ──────────────────────────────────────────────
describe('own account over /api/trpc', () => {
  // A distinctive value, so the raw response body can be searched for it.
  const passwordHash = 'stored-bcrypt-hash-of-the-password';

  const account = {
    id: 'user-1',
    email: 'user-1@example.test',
    name: 'Ada',
    phone: null,
    avatar: null,
    passwordHash,
    role: 'USER',
    locale: 'en',
    marketingOptIn: false,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    subscription: null,
    defaultLocation: null,
    _count: { listings: 1, sellingAgents: 0, buyingAgents: 0, favorites: 0 },
    listings: [
      { id: 'clistingown00000000000001', title: 'My bike', contactEmail: 'me@example.test' },
    ],
    favorites: [],
    savedSearches: [{ id: 'search-1', name: 'Bikes in Riga' }],
    sellingAgents: [],
    buyingAgents: [],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuth.mockResolvedValue(sessionFor('user-1'));
    mockDb.user.findUnique.mockImplementation(rowsMatching([account]));
    mockDb.user.update.mockImplementation(
      async (args: { data: object; omit?: Record<string, boolean> }) =>
        projectRow({ ...account, ...args.data }, args),
    );
  });

  function expectNoPasswordHash(body: string) {
    expect(body).not.toContain('passwordHash');
    expect(body).not.toContain(passwordHash);
  }

  it('does not send the password hash with the profile', async () => {
    const { status, body, data } = await queryOverHttp('user.me');

    expect(status).toBe(200);
    expectNoPasswordHash(body);
    expect(data).toMatchObject({ id: 'user-1', email: 'user-1@example.test', name: 'Ada' });
  });

  it('does not send the password hash after a profile update', async () => {
    const { status, body, data } = await mutateOverHttp('user.updateProfile', { name: 'Ada L' });

    expect(status).toBe(200);
    expectNoPasswordHash(body);
    expect(data).toMatchObject({ id: 'user-1', name: 'Ada L' });
  });

  it('exports everything else the user owns, without the password hash', async () => {
    const { status, body, data } = await mutateOverHttp('user.exportData');

    expect(status).toBe(200);
    expectNoPasswordHash(body);
    expect(data).toMatchObject({
      id: 'user-1',
      email: 'user-1@example.test',
      listings: account.listings,
      savedSearches: account.savedSearches,
      favorites: [],
      sellingAgents: [],
      buyingAgents: [],
    });
  });
});
