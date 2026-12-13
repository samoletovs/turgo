import type { SellingAgent } from '@prisma/client';

/**
 * The selling-agent fields that buyers and visitors may see.
 *
 * Everything else belongs to the seller: the minimum price, discount limit,
 * strategy settings, price schedule, deadline and offer statistics. Sealed-bid
 * selling silently rejects offers below the minimum, which works only while
 * buyers cannot read it.
 */
export type PublicSellingAgent = Pick<
  SellingAgent,
  'id' | 'status' | 'autoRespond' | 'autoNegotiate' | 'currentPrice'
>;

/** Copy only the public fields, so a field added to the model later stays private. */
export function toPublicSellingAgent(agent: PublicSellingAgent): PublicSellingAgent {
  return {
    id: agent.id,
    status: agent.status,
    autoRespond: agent.autoRespond,
    autoNegotiate: agent.autoNegotiate,
    currentPrice: agent.currentPrice,
  };
}
