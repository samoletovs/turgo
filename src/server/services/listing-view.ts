import type { ListingStatus, Prisma } from '@prisma/client';

/**
 * The listing columns that buyers and visitors may see: the same set as search
 * results in `search-read.ts`.
 *
 * Everything else belongs to the seller, notably `contactEmail`, which the UI shows
 * only in the seller's edit form, and `aiSuggestedPrice`. This is an allowlist, so a
 * column added to `Listing` later stays private by default.
 */
export const publicListingFields = {
  id: true,
  title: true,
  slug: true,
  description: true,
  price: true,
  currency: true,
  condition: true,
  status: true,
  negotiable: true,
  categoryId: true,
  locationId: true,
  latitude: true,
  longitude: true,
  managedByAgent: true,
  viewCount: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.ListingSelect;

/** The listing page also shows every visitor the seller's phone number and address. */
export const publicListingDetailFields = {
  ...publicListingFields,
  contactPhone: true,
  address: true,
} as const satisfies Prisma.ListingSelect;

/** Copy only the given columns of a listing that is already loaded. */
export function pickListingFields<T, K extends keyof T>(
  listing: T,
  fields: Readonly<Record<K, true>>,
): Pick<T, K> {
  const picked = {} as Pick<T, K>;
  for (const key of Object.keys(fields) as K[]) picked[key] = listing[key];
  return picked;
}

/** Statuses anyone may see. The listing page shows these and answers 404 for the rest. */
const PUBLIC_LISTING_STATUSES: ListingStatus[] = ['ACTIVE', 'SOLD'];

export function isPublicListingStatus(status: ListingStatus): boolean {
  return PUBLIC_LISTING_STATUSES.includes(status);
}

/** The listings a signed-in user may see: public ones, and their own in any status. */
export function visibleListingWhere(viewerId: string): Prisma.ListingWhereInput {
  return { OR: [{ status: { in: PUBLIC_LISTING_STATUSES } }, { userId: viewerId }] };
}
