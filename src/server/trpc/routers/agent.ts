import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import type { ListingStatus, Prisma } from '@prisma/client';
import {
  type TRPCContext,
  createTRPCRouter,
  protectedProcedure,
  createRateLimitedProcedure,
} from '@/server/trpc';
import {
  createSellingAgentSchema,
  createBuyingAgentSchema,
  updateAgentStatusSchema,
} from '@/lib/validators';
import { RATE_LIMITS } from '@/lib/constants';
import {
  isPublicListingStatus,
  publicListingFields,
  visibleListingWhere,
} from '@/server/services/listing-view';

/**
 * The caller's selling agents, whose listing they get in full. Before `createSelling`
 * checked ownership, an agent could be attached to another seller's listing; that agent
 * is not the caller's to view.
 */
function ownSellingAgentWhere(userId: string): Prisma.SellingAgentWhereInput {
  return { userId, listing: { userId } };
}

function visibleBuyingMatches<T extends { listing: { userId: string; status: ListingStatus } }>(
  matches: T[],
  userId: string,
) {
  return matches
    .filter(({ listing }) => listing.userId === userId || isPublicListingStatus(listing.status))
    .map(({ listing, ...match }) => {
      const { userId: _userId, ...publicListing } = listing;
      return { ...match, listing: publicListing };
    });
}

/**
 * The caller's selling agent for an offer on the caller's own listing. Same NOT_FOUND
 * for a missing offer and for someone else's, so offer IDs reveal nothing.
 */
async function findOwnOfferAgentId(
  db: TRPCContext['db'],
  userId: string,
  offerId: string,
): Promise<string> {
  const offer = await db.offer.findUnique({
    where: { id: offerId },
    select: { sellingAgentId: true, listingId: true },
  });
  const agent = offer?.sellingAgentId
    ? await db.sellingAgent.findFirst({
        where: { id: offer.sellingAgentId, userId, listingId: offer.listingId },
        select: { id: true, listing: { select: { userId: true } } },
      })
    : null;
  if (!agent || agent.listing.userId !== userId) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Offer not found' });
  }
  return agent.id;
}

export const agentRouter = createTRPCRouter({
  /** Create a selling agent */
  createSelling: createRateLimitedProcedure(RATE_LIMITS.AGENT_CREATE)
    .input(createSellingAgentSchema)
    .mutation(async ({ ctx, input }) => {
      // Check plan limits
      const activeCount = await ctx.db.sellingAgent.count({
        where: { userId: ctx.session.user.id!, status: 'ACTIVE' },
      });

      const user = await ctx.db.user.findUnique({
        where: { id: ctx.session.user.id! },
        include: { subscription: { include: { plan: true } } },
      });

      const maxAgents = user?.subscription?.plan?.maxSellingAgents ?? 1;
      if (activeCount >= maxAgents) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `You can have at most ${maxAgents} active selling agents. Upgrade your plan for more.`,
        });
      }

      // An agent may only be attached to the caller's own listing.
      const listing = input.listingId
        ? await ctx.db.listing.findFirst({
            where: { id: input.listingId, userId: ctx.session.user.id! },
            select: { id: true },
          })
        : null;
      if (!listing) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Listing not found' });
      }

      const agent = await ctx.db.sellingAgent.create({
        data: {
          userId: ctx.session.user.id!,
          listingId: listing.id,
          urgency: input.urgency,
          startingPrice: input.startingPrice,
          minimumPrice: input.minimumPrice,
          currentPrice: input.startingPrice,
          maxDiscountPercent: input.maxDiscountPercent,
          autoRespond: input.autoRespond,
          autoNegotiate: input.autoNegotiate,
          autoBoost: input.autoBoost,
          sellingStrategyId: input.sellingStrategyId,
          strategyConfig: (input.strategyConfig as Prisma.InputJsonValue) ?? undefined,
          status: 'ACTIVE',
        },
      });

      // Mark listing as agent-managed
      await ctx.db.listing.update({
        where: { id: listing.id },
        data: { managedByAgent: true },
      });

      // Log initial action
      await ctx.db.agentAction.create({
        data: {
          sellingAgentId: agent.id,
          agentType: 'SELLING',
          actionType: 'LISTING_CREATED',
          description: `Selling agent started with price €${input.startingPrice}`,
          metadata: {
            startingPrice: input.startingPrice,
            minimumPrice: input.minimumPrice,
            urgency: input.urgency,
          },
        },
      });

      return agent;
    }),

  /** Create a buying agent */
  createBuying: createRateLimitedProcedure(RATE_LIMITS.AGENT_CREATE)
    .input(createBuyingAgentSchema)
    .mutation(async ({ ctx, input }) => {
      const activeCount = await ctx.db.buyingAgent.count({
        where: { userId: ctx.session.user.id!, status: 'ACTIVE' },
      });

      const user = await ctx.db.user.findUnique({
        where: { id: ctx.session.user.id! },
        include: { subscription: { include: { plan: true } } },
      });

      const maxAgents = user?.subscription?.plan?.maxBuyingAgents ?? 3;
      if (activeCount >= maxAgents) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `You can have at most ${maxAgents} active buying agents. Upgrade your plan for more.`,
        });
      }

      const agent = await ctx.db.buyingAgent.create({
        data: {
          userId: ctx.session.user.id!,
          searchCriteria: input.searchCriteria as unknown as Prisma.InputJsonValue,
          maxBudget: input.maxBudget,
          targetPrice: input.targetPrice,
          autoNegotiate: input.autoNegotiate,
          maxAutoOfferPrice: input.maxAutoOfferPrice,
          notifyPush: input.notifyPush,
          notifyEmail: input.notifyEmail,
          buyingStrategyId: input.buyingStrategyId,
          strategyConfig: (input.strategyConfig as Prisma.InputJsonValue) ?? undefined,
          status: 'ACTIVE',
        },
      });

      // Log initial action
      await ctx.db.agentAction.create({
        data: {
          buyingAgentId: agent.id,
          agentType: 'BUYING',
          actionType: 'LISTING_CREATED',
          description: `Buying agent started — budget €${input.maxBudget}${input.targetPrice ? `, target €${input.targetPrice}` : ''}`,
          metadata: {
            maxBudget: input.maxBudget,
            targetPrice: input.targetPrice,
            autoNegotiate: input.autoNegotiate,
            searchCriteria: input.searchCriteria,
          },
        },
      });

      return agent;
    }),

  /** Update agent status (pause, resume, cancel) */
  updateStatus: protectedProcedure
    .input(updateAgentStatusSchema)
    .mutation(async ({ ctx, input }) => {
      const statusLabels: Record<string, string> = {
        ACTIVE: 'resumed',
        PAUSED: 'paused',
        CANCELLED: 'cancelled',
        COMPLETED: 'completed',
      };

      // Try selling agent first
      const sellingAgent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.agentId, userId: ctx.session.user.id! },
      });

      if (sellingAgent) {
        const updated = await ctx.db.sellingAgent.update({
          where: { id: input.agentId },
          data: {
            status: input.status,
            ...(input.status === 'COMPLETED' ? { completedAt: new Date() } : {}),
          },
        });

        await ctx.db.agentAction.create({
          data: {
            sellingAgentId: input.agentId,
            agentType: 'SELLING',
            actionType: 'STATUS_CHANGE',
            description: `Selling agent ${statusLabels[input.status] ?? input.status}`,
            metadata: {
              previousStatus: sellingAgent.status,
              newStatus: input.status,
            },
          },
        });

        return updated;
      }

      // Try buying agent
      const buyingAgent = await ctx.db.buyingAgent.findFirst({
        where: { id: input.agentId, userId: ctx.session.user.id! },
      });

      if (!buyingAgent) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Agent not found',
        });
      }

      const updated = await ctx.db.buyingAgent.update({
        where: { id: input.agentId },
        data: { status: input.status },
      });

      await ctx.db.agentAction.create({
        data: {
          buyingAgentId: input.agentId,
          agentType: 'BUYING',
          actionType: 'STATUS_CHANGE',
          description: `Buying agent ${statusLabels[input.status] ?? input.status}`,
          metadata: {
            previousStatus: buyingAgent.status,
            newStatus: input.status,
          },
        },
      });

      return updated;
    }),

  /** Get all my agents */
  myAgents: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id!;
    const [sellingAgents, buyingAgents] = await Promise.all([
      ctx.db.sellingAgent.findMany({
        where: ownSellingAgentWhere(userId),
        include: {
          listing: {
            include: { images: { where: { isPrimary: true }, take: 1 } },
          },
          actions: { orderBy: { createdAt: 'desc' }, take: 5 },
        },
        orderBy: { createdAt: 'desc' },
      }),
      ctx.db.buyingAgent.findMany({
        where: { userId },
        include: {
          matches: {
            where: { listing: visibleListingWhere(userId) },
            orderBy: { dealScore: 'desc' },
            take: 5,
            // Matches come from public search, so send only the public listing fields.
            include: {
              listing: { select: { ...publicListingFields, userId: true, images: { take: 1 } } },
            },
          },
          actions: { orderBy: { createdAt: 'desc' }, take: 5 },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    return {
      sellingAgents,
      buyingAgents: buyingAgents.map((agent) => ({
        ...agent,
        matches: visibleBuyingMatches(agent.matches, userId),
      })),
    };
  }),

  /** Get agent detail by ID */
  getById: protectedProcedure
    .input(z.object({ id: z.string().cuid() }))
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id!;
      // Try selling agent first
      const sellingAgent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.id, ...ownSellingAgentWhere(userId) },
        include: {
          listing: {
            include: {
              images: { orderBy: { sortOrder: 'asc' } },
              priceHistory: { orderBy: { changedAt: 'desc' } },
            },
          },
          actions: { orderBy: { createdAt: 'desc' } },
        },
      });

      if (sellingAgent) {
        return { type: 'selling' as const, agent: sellingAgent };
      }

      // Try buying agent
      const buyingAgent = await ctx.db.buyingAgent.findFirst({
        where: { id: input.id, userId },
        include: {
          matches: {
            where: { listing: visibleListingWhere(userId) },
            orderBy: { dealScore: 'desc' },
            include: {
              // Matches come from public search, so send only the public listing fields.
              listing: {
                select: { ...publicListingFields, userId: true, images: { take: 1 }, location: true },
              },
            },
          },
          actions: { orderBy: { createdAt: 'desc' } },
        },
      });

      if (buyingAgent) {
        return {
          type: 'buying' as const,
          agent: { ...buyingAgent, matches: visibleBuyingMatches(buyingAgent.matches, userId) },
        };
      }

      throw new Error('Agent not found');
    }),

  /** Get agent action timeline */
  getActions: protectedProcedure
    .input(
      z.object({
        agentId: z.string().cuid(),
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const userId = ctx.session.user.id!;
      const [sellingAgent, buyingAgent] = await Promise.all([
        ctx.db.sellingAgent.findFirst({
          where: { id: input.agentId, userId },
          select: { id: true },
        }),
        ctx.db.buyingAgent.findFirst({
          where: { id: input.agentId, userId },
          select: { id: true },
        }),
      ]);
      // Same answer for someone else's agent and a missing one, so IDs reveal nothing.
      if (!sellingAgent && !buyingAgent) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Agent not found' });
      }

      const actions = await ctx.db.agentAction.findMany({
        where: {
          OR: [{ sellingAgentId: input.agentId }, { buyingAgentId: input.agentId }],
        },
        orderBy: { createdAt: 'desc' },
        take: input.limit + 1,
        ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      });

      let nextCursor: string | undefined;
      if (actions.length > input.limit) {
        const nextItem = actions.pop();
        nextCursor = nextItem!.id;
      }

      return { actions, nextCursor };
    }),

  /** Dashboard stats overview */
  dashboardStats: protectedProcedure.query(async ({ ctx }) => {
    const userId = ctx.session.user.id!;

    const [sellingCount, buyingCount, recentActions, totalMatches] = await Promise.all([
      ctx.db.sellingAgent.count({
        where: { userId, status: 'ACTIVE' },
      }),
      ctx.db.buyingAgent.count({
        where: { userId, status: 'ACTIVE' },
      }),
      ctx.db.agentAction.count({
        where: {
          OR: [{ sellingAgent: { userId } }, { buyingAgent: { userId } }],
          createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
        },
      }),
      ctx.db.agentMatch.count({
        where: { buyingAgent: { userId } },
      }),
    ]);

    return {
      activeSellingAgents: sellingCount,
      activeBuyingAgents: buyingCount,
      actionsLast24h: recentActions,
      totalMatches,
    };
  }),

  /** Submit an offer via strategy-based negotiation */
  submitOffer: protectedProcedure
    .input(
      z.object({
        sellingAgentId: z.string().cuid(),
        listingId: z.string().cuid(),
        offerPrice: z.number().positive(),
        message: z.string().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const buyerId = ctx.session.user.id!;
      const agent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.sellingAgentId, listingId: input.listingId },
        select: { userId: true, listing: { select: { userId: true, status: true } } },
      });
      // Same answer for a missing agent, another listing's agent and a listing that is not
      // public, so the offer cannot land in another seller's offer list.
      if (
        !agent ||
        agent.userId !== agent.listing.userId ||
        !isPublicListingStatus(agent.listing.status)
      ) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Listing not found' });
      }
      if (agent.listing.userId === buyerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'You cannot make an offer on your own listing',
        });
      }
      if (agent.listing.status !== 'ACTIVE') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This listing is no longer accepting offers',
        });
      }

      const { processIncomingOffer } = await import('@/server/services/agent-selling');

      return processIncomingOffer({
        sellingAgentId: input.sellingAgentId,
        listingId: input.listingId,
        buyerId,
        offerPrice: input.offerPrice,
        message: input.message,
      });
    }),

  /** List pending offers for a seller's agent */
  listOffers: protectedProcedure
    .input(
      z.object({
        agentId: z.string().cuid(),
        status: z
          .enum(['PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED', 'SUPERSEDED'])
          .optional(),
      }),
    )
    .query(async ({ ctx, input }) => {
      const agent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.agentId, userId: ctx.session.user.id! },
        select: { id: true },
      });
      if (!agent) throw new TRPCError({ code: 'NOT_FOUND', message: 'Agent not found' });

      const { getSellerOffers } = await import('@/server/services/agent-selling');

      return getSellerOffers(agent.id);
    }),

  /** Accept a pending offer */
  acceptOffer: protectedProcedure
    .input(z.object({ offerId: z.string().cuid() }))
    .mutation(async ({ ctx, input }) => {
      const sellingAgentId = await findOwnOfferAgentId(ctx.db, ctx.session.user.id!, input.offerId);
      const { acceptOffer } = await import('@/server/services/agent-selling');

      return acceptOffer(input.offerId, sellingAgentId);
    }),

  /** Decline a pending offer */
  declineOffer: protectedProcedure
    .input(z.object({ offerId: z.string().cuid() }))
    .mutation(async ({ ctx, input }) => {
      const sellingAgentId = await findOwnOfferAgentId(ctx.db, ctx.session.user.id!, input.offerId);
      const { declineOffer } = await import('@/server/services/agent-selling');

      return declineOffer(input.offerId, sellingAgentId);
    }),

  /** Get strategy metadata (available strategies + plan requirements) */
  getStrategyMetas: protectedProcedure.query(async () => {
    const { getSellingStrategyMetas, getBuyingStrategyMetas } =
      await import('@/server/services/strategies/registry');

    return {
      selling: getSellingStrategyMetas(),
      buying: getBuyingStrategyMetas(),
    };
  }),

  /** Get daily summary for a selling agent */
  getDailySummary: protectedProcedure
    .input(z.object({ agentId: z.string().cuid() }))
    .query(async ({ ctx, input }) => {
      const agent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.agentId, userId: ctx.session.user.id! },
      });
      if (!agent) throw new Error('Agent not found');

      const { generateDailySummary } = await import('@/server/services/agent-selling');
      return generateDailySummary(input.agentId);
    }),

  /** Get boost recommendation */
  getBoostRecommendation: protectedProcedure
    .input(z.object({ agentId: z.string().cuid() }))
    .query(async ({ ctx, input }) => {
      const agent = await ctx.db.sellingAgent.findFirst({
        where: { id: input.agentId, userId: ctx.session.user.id! },
        include: {
          listing: {
            select: { viewCount: true, boosts: true },
          },
        },
      });
      if (!agent) throw new Error('Agent not found');

      const { shouldBoost } = await import('@/server/services/agent-selling');

      const daysActive = (Date.now() - agent.createdAt.getTime()) / (1000 * 60 * 60 * 24);

      return shouldBoost({
        totalViews: agent.listing.viewCount ?? 0,
        totalInquiries: 0, // Would be computed from messages
        daysActive,
        urgency: agent.urgency,
        currentlyBoosted: agent.listing.boosts?.some((b) => b.endAt > new Date()) ?? false,
        previousBoosts: agent.listing.boosts?.length ?? 0,
      });
    }),
});
