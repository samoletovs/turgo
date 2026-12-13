import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { createTRPCRouter, publicProcedure, protectedProcedure } from '@/server/trpc';
import { searchSchema } from '@/lib/validators';
import { searchPublicListings, suggestPublicListings } from '@/server/services/search-read';

export const searchRouter = createTRPCRouter({
  /** Reconcile Azure Search, then hydrate/filter authoritative public database records. */
  search: publicProcedure.input(searchSchema).query(async ({ ctx, input }) => {
    return searchPublicListings(ctx.db, input);
  }),

  /** Search suggestions/autocomplete */
  suggest: publicProcedure
    .input(z.object({ query: z.string().min(2).max(100) }))
    .query(async ({ ctx, input }) => {
      return suggestPublicListings(ctx.db, input.query);
    }),

  /** Save a search for notifications */
  saveSearch: protectedProcedure
    .input(
      z.object({
        name: z.string().min(1).max(100),
        filters: z.record(z.string(), z.unknown()),
        notifyEmail: z.boolean().default(true),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Check plan limits
      const count = await ctx.db.savedSearch.count({
        where: { userId: ctx.session.user.id! },
      });

      // Default limit for free users
      if (count >= 20) {
        throw new Error('Saved search limit reached. Upgrade your plan for more.');
      }

      return ctx.db.savedSearch.create({
        data: {
          userId: ctx.session.user.id!,
          name: input.name,
          filters: input.filters as Prisma.InputJsonValue,
          notifyEmail: input.notifyEmail,
        },
      });
    }),

  /** Delete a saved search */
  deleteSavedSearch: protectedProcedure
    .input(z.object({ id: z.string().cuid() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.savedSearch.delete({
        where: { id: input.id, userId: ctx.session.user.id! },
      });
    }),

  /** Update saved search notification preference */
  updateSavedSearch: protectedProcedure
    .input(
      z.object({
        id: z.string().cuid(),
        name: z.string().min(1).max(100).optional(),
        notifyEmail: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, ...data } = input;
      return ctx.db.savedSearch.update({
        where: { id, userId: ctx.session.user.id! },
        data,
      });
    }),

  /** Get my saved searches */
  mySavedSearches: protectedProcedure.query(async ({ ctx }) => {
    return ctx.db.savedSearch.findMany({
      where: { userId: ctx.session.user.id! },
      orderBy: { createdAt: 'desc' },
    });
  }),
});
