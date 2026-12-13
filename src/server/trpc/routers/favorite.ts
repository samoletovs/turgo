import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, protectedProcedure } from '@/server/trpc';
import { publicListingFields, visibleListingWhere } from '@/server/services/listing-view';

export const favoriteRouter = createTRPCRouter({
  /** Toggle favorite on a listing */
  toggle: protectedProcedure
    .input(z.object({ listingId: z.string().cuid() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id!;
      const existing = await ctx.db.favorite.findUnique({
        where: {
          userId_listingId: {
            userId,
            listingId: input.listingId,
          },
        },
      });

      if (existing) {
        await ctx.db.favorite.delete({ where: { id: existing.id } });
        return { favorited: false };
      }

      // Only a listing the caller may see can be saved; the same answer as for a missing one.
      const listing = await ctx.db.listing.findFirst({
        where: { id: input.listingId, ...visibleListingWhere(userId) },
        select: { id: true },
      });
      if (!listing) throw new TRPCError({ code: 'NOT_FOUND', message: 'Listing not found' });

      await ctx.db.favorite.create({
        data: {
          userId,
          listingId: input.listingId,
        },
      });
      return { favorited: true };
    }),

  /** Get my favorites */
  myFavorites: protectedProcedure
    .input(
      z.object({
        page: z.number().int().min(1).default(1),
        limit: z.number().int().min(1).max(50).default(20),
      }),
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id!;
      // A saved listing that is no longer public stays hidden until it is published again.
      const where = { userId, listing: visibleListingWhere(userId) };
      const [favorites, total] = await Promise.all([
        ctx.db.favorite.findMany({
          where,
          orderBy: { createdAt: 'desc' },
          skip: (input.page - 1) * input.limit,
          take: input.limit,
          select: {
            id: true,
            userId: true,
            listingId: true,
            createdAt: true,
            listing: {
              select: {
                ...publicListingFields,
                images: { where: { isPrimary: true }, take: 1 },
                location: true,
                category: true,
              },
            },
          },
        }),
        ctx.db.favorite.count({ where }),
      ]);

      return { favorites, total, page: input.page, totalPages: Math.ceil(total / input.limit) };
    }),

  /** Check if a listing is favorited */
  isFavorited: protectedProcedure
    .input(z.object({ listingId: z.string().cuid() }))
    .query(async ({ ctx, input }) => {
      const fav = await ctx.db.favorite.findUnique({
        where: {
          userId_listingId: {
            userId: ctx.session.user.id!,
            listingId: input.listingId,
          },
        },
      });
      return { favorited: !!fav };
    }),
});
