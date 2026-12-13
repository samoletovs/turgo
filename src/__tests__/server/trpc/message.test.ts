import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from 'next-auth';
import { type TRPCContext, createCallerFactory } from '@/server/trpc';
import { appRouter } from '@/server/trpc/router';
import { mockDb } from '@/__tests__/setup';
import { auth } from '@/lib/auth';
import { GET as trpcGet, POST as trpcPost } from '@/app/api/trpc/[trpc]/route';
import { translateMessageOnDemand } from '@/server/services/translation';

vi.mock('@/lib/auth', () => ({ auth: vi.fn() }));

const mockAuth = vi.mocked(auth);

// Mock socket
vi.mock('@/server/socket', () => ({
  emitMessage: vi.fn(),
  emitReadReceipt: vi.fn(),
  emitMessageReaction: vi.fn(),
}));

// Mock messaging service
vi.mock('@/server/services/messaging', () => ({
  processAutoRespond: vi.fn().mockResolvedValue(undefined),
  processAutoNegotiate: vi.fn().mockResolvedValue(undefined),
  approveAgentMessage: vi.fn().mockResolvedValue(undefined),
  rejectAgentMessage: vi.fn().mockResolvedValue(undefined),
}));

// Mock translation service
vi.mock('@/server/services/translation', () => ({
  translateAndStoreMessage: vi.fn().mockResolvedValue(undefined),
  translateMessageOnDemand: vi.fn().mockResolvedValue('Translated text'),
  detectLanguage: vi.fn().mockReturnValue('en'),
}));

// Mock notification service
vi.mock('@/server/services/notification', () => ({
  notifyNewMessage: vi.fn().mockResolvedValue(undefined),
  notifyNegotiationEvent: vi.fn().mockResolvedValue(undefined),
}));

// ─── Helpers ────────────────────────────────────────────────
const createCaller = createCallerFactory(appRouter);
const validCuid = 'clxxxxxxxxxxxxxxxxxxxxxxxxx';
const validCuid2 = 'clyyyyyyyyyyyyyyyyyyyyyyyy';
const validCuid3 = 'clzzzzzzzzzzzzzzzzzzzzzzz';

function authedCtx(userId = 'user-1'): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: {
      user: {
        id: userId,
        name: 'Test',
        email: 't@t.com',
        role: 'USER',
        locale: 'en',
      },
      expires: new Date(Date.now() + 86400_000).toISOString(),
    },
    headers: new Headers(),
  };
}

function anonCtx(): TRPCContext {
  return {
    db: mockDb as unknown as TRPCContext['db'],
    session: null,
    headers: new Headers(),
  };
}

// ─── Reset mocks ────────────────────────────────────────────
beforeEach(() => {
  vi.clearAllMocks();
});

// ──────────────────────────────────────────────
// message.send
// ──────────────────────────────────────────────
describe('message.send', () => {
  const validInput = {
    receiverId: validCuid2,
    listingId: validCuid,
    content: 'Hello, is this still available?',
  };

  it('creates a message in an existing conversation', async () => {
    const fakeMessage = {
      id: 'msg-1',
      conversationId: 'conv-1',
      senderId: 'user-1',
      receiverId: validCuid2,
      content: validInput.content,
      messageType: 'TEXT',
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.listing.findUnique
      .mockResolvedValueOnce({ userId: validCuid2 }) // For conversation lookup
      .mockResolvedValueOnce({ title: 'Cool Item' }); // For notification
    mockDb.conversation.findFirst.mockResolvedValue({ id: 'conv-1' });
    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid2 });

    const caller = createCaller(authedCtx());
    const result = await caller.message.send(validInput);

    expect(result.id).toBe('msg-1');
    expect(result.content).toBe(validInput.content);
    expect(mockDb.message.create).toHaveBeenCalledOnce();
    expect(mockDb.conversation.update).toHaveBeenCalledOnce();
    // Without a conversationId, only the sender's own buyer conversation with the listing owner is reused
    expect(mockDb.conversation.findFirst).toHaveBeenCalledWith({
      where: { listingId: validCuid, buyerId: 'user-1', sellerId: validCuid2 },
    });
    expect(mockDb.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ conversationId: 'conv-1', receiverId: validCuid2 }),
      }),
    );
  });

  it('creates a new conversation when none exists', async () => {
    const fakeConv = { id: 'conv-new' };
    const fakeMessage = {
      id: 'msg-2',
      conversationId: 'conv-new',
      senderId: 'user-1',
      receiverId: validCuid2,
      content: validInput.content,
      messageType: 'TEXT',
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.listing.findUnique
      .mockResolvedValueOnce({ userId: validCuid2 })
      .mockResolvedValueOnce({ title: 'Cool Item' });
    mockDb.conversation.findFirst.mockResolvedValue(null);
    mockDb.conversation.create.mockResolvedValue(fakeConv);
    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid2 });

    const caller = createCaller(authedCtx());
    const result = await caller.message.send(validInput);

    expect(result.id).toBe('msg-2');
    expect(mockDb.conversation.create).toHaveBeenCalledOnce();
    expect(mockDb.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ buyerId: 'user-1', sellerId: validCuid2 }),
      }),
    );
    expect(mockDb.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ receiverId: validCuid2 }) }),
    );
  });

  it('uses provided conversationId when available', async () => {
    const fakeMessage = {
      id: 'msg-3',
      conversationId: validCuid,
      senderId: 'user-1',
      receiverId: validCuid2,
      content: 'Follow-up message',
      messageType: 'TEXT',
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid2 });
    mockDb.listing.findUnique.mockResolvedValue({ title: 'Item' });

    const caller = createCaller(authedCtx());
    const result = await caller.message.send({
      ...validInput,
      conversationId: validCuid,
      content: 'Follow-up message',
    });

    expect(result.conversationId).toBe(validCuid);
    // Should NOT look up or create a conversation
    expect(mockDb.conversation.findFirst).not.toHaveBeenCalled();
    expect(mockDb.conversation.create).not.toHaveBeenCalled();
  });

  it('allows the seller to send to the buyer in the conversation', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: validCuid3,
      sellerId: validCuid2,
      listingId: validCuid,
    });
    mockDb.message.create.mockResolvedValue({
      id: 'msg-seller-to-buyer',
      conversationId: validCuid,
      senderId: validCuid2,
      receiverId: validCuid3,
      content: validInput.content,
      messageType: 'TEXT',
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: validCuid2, name: 'Seller', avatar: null },
    });
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid3 });
    mockDb.listing.findUnique.mockResolvedValue({ title: 'Cool Item' });

    const caller = createCaller(authedCtx(validCuid2));
    const result = await caller.message.send({
      ...validInput,
      conversationId: validCuid,
      receiverId: validCuid3,
    });

    expect(result.receiverId).toBe(validCuid3);
    expect(mockDb.message.create).toHaveBeenCalledOnce();
  });

  it('rejects a nonparticipant before creating or emitting a message', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });

    const caller = createCaller(authedCtx('outsider'));
    await expect(
      caller.message.send({ ...validInput, conversationId: validCuid3 }),
    ).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects a mismatched receiver before creating or emitting a message', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });

    const caller = createCaller(authedCtx());
    await expect(
      caller.message.send({
        ...validInput,
        conversationId: validCuid3,
        receiverId: validCuid3,
      }),
    ).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects a mismatched listing before creating or emitting a message', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });

    const caller = createCaller(authedCtx());
    await expect(
      caller.message.send({
        ...validInput,
        conversationId: validCuid3,
        listingId: validCuid3,
      }),
    ).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('routes a new-conversation send to the listing owner, ignoring a forged receiverId', async () => {
    mockDb.listing.findUnique
      .mockResolvedValueOnce({ userId: validCuid2 })
      .mockResolvedValueOnce({ title: 'Cool Item' });
    mockDb.conversation.findFirst.mockResolvedValue(null);
    mockDb.conversation.create.mockResolvedValue({ id: 'conv-owner' });
    mockDb.message.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
      id: 'msg-owner',
      ...data,
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    }));
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid2 });

    const caller = createCaller(authedCtx());
    await caller.message.send({ ...validInput, receiverId: validCuid3 });

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.conversation.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ sellerId: validCuid2 }) }),
    );
    expect(mockDb.conversation.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ sellerId: validCuid2 }) }),
    );
    expect(mockDb.message.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ receiverId: validCuid2 }) }),
    );
    expect(emitMessage).toHaveBeenCalledWith(expect.objectContaining({ receiverId: validCuid2 }));
    expect(mockDb.user.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: validCuid2 } }),
    );
  });

  it('rejects a send with no client receiverId before creating or emitting a message', async () => {
    mockDb.listing.findUnique.mockResolvedValue({ userId: validCuid2 });

    const caller = createCaller(authedCtx());
    const { receiverId: _omitted, ...withoutReceiver } = validInput;
    await expect(
      // @ts-expect-error receiverId is required by the input schema
      caller.message.send(withoutReceiver),
    ).rejects.toThrow();

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.conversation.create).not.toHaveBeenCalled();
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects a seller addressing themself in their own conversation', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: validCuid3,
      sellerId: validCuid2,
      listingId: validCuid,
    });

    const caller = createCaller(authedCtx(validCuid2));
    await expect(
      caller.message.send({ ...validInput, conversationId: validCuid, receiverId: validCuid2 }),
    ).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects sending to the listing owner before creating or emitting a message', async () => {
    mockDb.listing.findUnique.mockResolvedValue({ userId: validCuid3 });

    const caller = createCaller(authedCtx(validCuid3));
    await expect(
      caller.message.send({ ...validInput, receiverId: validCuid3 }),
    ).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.conversation.findFirst).not.toHaveBeenCalled();
    expect(mockDb.conversation.create).not.toHaveBeenCalled();
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('throws when listing not found and no conversationId', async () => {
    mockDb.listing.findUnique.mockResolvedValue(null);

    const caller = createCaller(authedCtx());
    await expect(caller.message.send(validInput)).rejects.toThrow('Listing not found');
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.send(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('rejects empty content', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.message.send({ ...validInput, content: '' })).rejects.toThrow();
  });

  it('rejects content over 2000 chars', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      caller.message.send({ ...validInput, content: 'x'.repeat(2001) }),
    ).rejects.toThrow();
  });

  it('accepts exactly 2000 chars', async () => {
    const fakeMessage = {
      id: 'msg-long',
      conversationId: validCuid,
      senderId: 'user-1',
      receiverId: validCuid2,
      content: 'x'.repeat(2000),
      messageType: 'TEXT',
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });
    mockDb.user.findUnique.mockResolvedValue({ id: validCuid2 });
    mockDb.listing.findUnique.mockResolvedValue({ title: 'Item' });

    const caller = createCaller(authedCtx());
    const result = await caller.message.send({
      ...validInput,
      conversationId: validCuid,
      content: 'x'.repeat(2000),
    });
    expect(result.id).toBe('msg-long');
  });
});

// ──────────────────────────────────────────────
// message.sendOffer
// ──────────────────────────────────────────────
describe('message.sendOffer', () => {
  const validInput = {
    conversationId: validCuid,
    receiverId: validCuid2,
    listingId: validCuid,
    offerPrice: 150,
  };

  it('creates an offer message', async () => {
    const fakeMessage = {
      id: 'offer-1',
      conversationId: validCuid,
      senderId: 'user-1',
      receiverId: validCuid2,
      content: "I'd like to offer €150 for this item.",
      messageType: 'OFFER',
      metadata: { offerPrice: 150 },
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });
    mockDb.listing.findUnique.mockResolvedValue({ title: 'Widget' });

    const caller = createCaller(authedCtx());
    const result = await caller.message.sendOffer(validInput);

    expect(result.messageType).toBe('OFFER');
    expect(result.metadata).toEqual({ offerPrice: 150 });
    expect(mockDb.message.create).toHaveBeenCalledOnce();
  });

  it('uses custom message when provided', async () => {
    const customMsg = 'Would you take 150 for this?';
    const fakeMessage = {
      id: 'offer-2',
      conversationId: validCuid,
      senderId: 'user-1',
      receiverId: validCuid2,
      content: customMsg,
      messageType: 'OFFER',
      metadata: { offerPrice: 150 },
      originalLanguage: 'en',
      createdAt: new Date(),
      sender: { id: 'user-1', name: 'Test', avatar: null },
    };

    mockDb.message.create.mockResolvedValue(fakeMessage);
    mockDb.conversation.update.mockResolvedValue({});
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });
    mockDb.listing.findUnique.mockResolvedValue({ title: 'Widget' });

    const caller = createCaller(authedCtx());
    const result = await caller.message.sendOffer({
      ...validInput,
      message: customMsg,
    });

    expect(result.content).toBe(customMsg);
  });

  it('rejects a nonparticipant before creating or emitting an offer', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid,
    });

    const caller = createCaller(authedCtx('outsider'));
    await expect(caller.message.sendOffer(validInput)).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects an offer into a conversation for a different listing', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: validCuid2,
      listingId: validCuid3,
    });

    const caller = createCaller(authedCtx());
    await expect(caller.message.sendOffer(validInput)).rejects.toThrow('Unauthorized');

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('rejects an offer without a conversation before creating or emitting', async () => {
    const caller = createCaller(authedCtx());
    await expect(
      // @ts-expect-error conversationId is required by the input schema
      caller.message.sendOffer({
        receiverId: validInput.receiverId,
        listingId: validInput.listingId,
        offerPrice: validInput.offerPrice,
      }),
    ).rejects.toThrow();

    const { emitMessage } = await import('@/server/socket');
    expect(mockDb.conversation.findUnique).not.toHaveBeenCalled();
    expect(mockDb.message.create).not.toHaveBeenCalled();
    expect(emitMessage).not.toHaveBeenCalled();
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.sendOffer(validInput)).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('rejects non-positive offerPrice', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.message.sendOffer({ ...validInput, offerPrice: 0 })).rejects.toThrow();
  });

  it('rejects negative offerPrice', async () => {
    const caller = createCaller(authedCtx());
    await expect(caller.message.sendOffer({ ...validInput, offerPrice: -50 })).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────
// message.approveMessage
// ──────────────────────────────────────────────
describe('message.approveMessage', () => {
  it('approves a pending agent message', async () => {
    const caller = createCaller(authedCtx());
    const result = await caller.message.approveMessage({
      messageId: validCuid,
    });

    expect(result).toEqual({ success: true });

    const { approveAgentMessage } = await import('@/server/services/messaging');
    expect(approveAgentMessage).toHaveBeenCalledWith({
      messageId: validCuid,
      userId: 'user-1',
      editedContent: undefined,
    });
  });

  it('passes edited content through', async () => {
    const caller = createCaller(authedCtx());
    await caller.message.approveMessage({
      messageId: validCuid,
      editedContent: 'Revised response',
    });

    const { approveAgentMessage } = await import('@/server/services/messaging');
    expect(approveAgentMessage).toHaveBeenCalledWith({
      messageId: validCuid,
      userId: 'user-1',
      editedContent: 'Revised response',
    });
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.approveMessage({ messageId: validCuid })).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });

  it('propagates service error when message not found', async () => {
    const { approveAgentMessage } = await import('@/server/services/messaging');
    (approveAgentMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Message not found or does not require approval'),
    );

    const caller = createCaller(authedCtx());
    await expect(caller.message.approveMessage({ messageId: validCuid })).rejects.toThrow(
      'Message not found',
    );
  });
});

// ──────────────────────────────────────────────
// message.rejectMessage
// ──────────────────────────────────────────────
describe('message.rejectMessage', () => {
  it('rejects a pending agent message', async () => {
    const caller = createCaller(authedCtx());
    const result = await caller.message.rejectMessage({
      messageId: validCuid,
    });

    expect(result).toEqual({ success: true });

    const { rejectAgentMessage } = await import('@/server/services/messaging');
    expect(rejectAgentMessage).toHaveBeenCalledWith(validCuid, 'user-1');
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.rejectMessage({ messageId: validCuid })).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });

  it('propagates service error on unauthorized rejection', async () => {
    const { rejectAgentMessage } = await import('@/server/services/messaging');
    (rejectAgentMessage as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new Error('Message not found or unauthorized'),
    );

    const caller = createCaller(authedCtx());
    await expect(caller.message.rejectMessage({ messageId: validCuid })).rejects.toThrow(
      'unauthorized',
    );
  });
});

// ──────────────────────────────────────────────
// message.markAsRead
// ──────────────────────────────────────────────
describe('message.markAsRead', () => {
  it('marks messages as read and returns success', async () => {
    const readAt = new Date();
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: 'seller-1',
    });
    mockDb.message.findFirst.mockResolvedValue({ createdAt: readAt });
    mockDb.message.updateMany.mockResolvedValue({ count: 3 });

    const caller = createCaller(authedCtx());
    const result = await caller.message.markAsRead({
      conversationId: validCuid,
      lastMessageId: validCuid2,
    });

    expect(result).toEqual({ success: true });
    expect(mockDb.message.findFirst).toHaveBeenCalledWith({
      where: {
        id: validCuid2,
        conversationId: validCuid,
        receiverId: 'user-1',
      },
      select: { createdAt: true },
    });
    expect(mockDb.message.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          conversationId: validCuid,
          receiverId: 'user-1',
          isRead: false,
          createdAt: { lte: readAt },
        }),
        data: { isRead: true },
      }),
    );
    const { emitReadReceipt } = await import('@/server/socket');
    expect(emitReadReceipt).toHaveBeenCalledWith(validCuid, 'user-1', validCuid2);
  });

  it('throws when user is not a conversation participant', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'other-user-1',
      sellerId: 'other-user-2',
    });

    const caller = createCaller(authedCtx());
    await expect(
      caller.message.markAsRead({ conversationId: validCuid, lastMessageId: validCuid2 }),
    ).rejects.toThrow('Conversation not found');
  });

  it('throws when conversation does not exist', async () => {
    mockDb.conversation.findUnique.mockResolvedValue(null);

    const caller = createCaller(authedCtx());
    await expect(
      caller.message.markAsRead({ conversationId: validCuid, lastMessageId: validCuid2 }),
    ).rejects.toThrow('Conversation not found');
  });

  it('throws when the acknowledged message was not received by the caller', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: 'seller-1',
    });
    mockDb.message.findFirst.mockResolvedValue(null);

    const caller = createCaller(authedCtx());
    await expect(
      caller.message.markAsRead({ conversationId: validCuid, lastMessageId: validCuid2 }),
    ).rejects.toThrow('Message not found');
    expect(mockDb.message.updateMany).not.toHaveBeenCalled();
    const { emitReadReceipt } = await import('@/server/socket');
    expect(emitReadReceipt).not.toHaveBeenCalled();
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(
      caller.message.markAsRead({ conversationId: validCuid, lastMessageId: validCuid2 }),
    ).rejects.toThrow(/UNAUTHORIZED/);
  });

  it('allows seller to mark messages as read', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'buyer-1',
      sellerId: 'user-1',
    });
    mockDb.message.findFirst.mockResolvedValue({ createdAt: new Date() });
    mockDb.message.updateMany.mockResolvedValue({ count: 1 });

    const caller = createCaller(authedCtx('user-1'));
    const result = await caller.message.markAsRead({
      conversationId: validCuid,
      lastMessageId: validCuid2,
    });

    expect(result).toEqual({ success: true });
  });
});
describe('message.getMessages', () => {
  it('throws when user is not a conversation participant', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'other-user-1',
      sellerId: 'other-user-2',
    });

    const caller = createCaller(authedCtx());
    await expect(caller.message.getMessages({ conversationId: validCuid })).rejects.toThrow(
      'Conversation not found',
    );
  });

  it('returns messages and marks as read for participant', async () => {
    mockDb.conversation.findUnique.mockResolvedValue({
      buyerId: 'user-1',
      sellerId: 'seller-1',
    });
    mockDb.message.findMany.mockResolvedValue([
      {
        id: 'msg-1',
        content: 'Hello',
        senderId: 'seller-1',
        receiverId: 'user-1',
        createdAt: new Date(),
        sender: { id: 'seller-1', name: 'Seller', avatar: null },
      },
    ]);
    mockDb.message.updateMany.mockResolvedValue({
      count: 1,
    });

    const caller = createCaller(authedCtx());
    const result = await caller.message.getMessages({
      conversationId: validCuid,
    });

    expect(result.messages).toHaveLength(1);
    expect(mockDb.message.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          receiverId: 'user-1',
          isRead: false,
        }),
        data: { isRead: true },
      }),
    ) as unknown;
    const { emitReadReceipt } = await import('@/server/socket');
    expect(emitReadReceipt).toHaveBeenCalledWith(validCuid, 'user-1', 'msg-1');
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.getMessages({ conversationId: validCuid })).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });
});

// ──────────────────────────────────────────────
// message.react
// ──────────────────────────────────────────────
describe('message.react', () => {
  it('adds a reaction when user has not reacted yet', async () => {
    mockDb.message.findUnique.mockResolvedValue({
      id: validCuid2,
      conversationId: validCuid,
      metadata: null,
      conversation: { buyerId: 'user-1', sellerId: 'seller-1' },
    });
    mockDb.message.update.mockResolvedValue({
      id: validCuid2,
      conversationId: validCuid,
      metadata: { reactions: { '👍': ['user-1'] } },
    });

    const caller = createCaller(authedCtx());
    const result = await caller.message.react({ messageId: validCuid2, emoji: '👍' });

    expect(result).toEqual({
      id: validCuid2,
      conversationId: validCuid,
      reactions: { '👍': ['user-1'] },
    });
    expect(mockDb.message.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: validCuid2 },
        data: { metadata: { reactions: { '👍': ['user-1'] } } },
      }),
    );
    const { emitMessageReaction } = await import('@/server/socket');
    expect(emitMessageReaction).toHaveBeenCalledWith({
      conversationId: validCuid,
      messageId: validCuid2,
      reactions: { '👍': ['user-1'] },
    });
  });

  it('removes user from an existing reaction (toggle off)', async () => {
    mockDb.message.findUnique.mockResolvedValue({
      id: validCuid2,
      conversationId: validCuid,
      metadata: { reactions: { '👍': ['user-1', 'seller-1'], '❤️': ['seller-1'] } },
      conversation: { buyerId: 'user-1', sellerId: 'seller-1' },
    });
    mockDb.message.update.mockResolvedValue({
      id: validCuid2,
      conversationId: validCuid,
      metadata: { reactions: { '👍': ['seller-1'], '❤️': ['seller-1'] } },
    });

    const caller = createCaller(authedCtx());
    await caller.message.react({ messageId: validCuid2, emoji: '👍' });

    const updateArg = (mockDb.message.update as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    const updatedReactions = (updateArg?.data?.metadata as { reactions?: Record<string, string[]> })
      ?.reactions;

    expect(updatedReactions?.['👍']).toEqual(['seller-1']);
    expect(updatedReactions?.['👍']).not.toContain('user-1');
    expect(updatedReactions?.['❤️']).toEqual(['seller-1']);
  });

  it('throws when user is not a participant', async () => {
    mockDb.message.findUnique.mockResolvedValue({
      id: validCuid2,
      conversationId: validCuid,
      metadata: null,
      conversation: { buyerId: 'buyer-2', sellerId: 'seller-2' },
    });

    const caller = createCaller(authedCtx());
    await expect(caller.message.react({ messageId: validCuid2, emoji: '👍' })).rejects.toThrow(
      'Unauthorized',
    );
    expect(mockDb.message.update).not.toHaveBeenCalled();
  });

  it('throws when message is not found', async () => {
    mockDb.message.findUnique.mockResolvedValue(null);

    const caller = createCaller(authedCtx());
    await expect(caller.message.react({ messageId: validCuid2, emoji: '👍' })).rejects.toThrow(
      'Message not found',
    );
  });

  it('throws UNAUTHORIZED without session', async () => {
    const caller = createCaller(anonCtx());
    await expect(caller.message.react({ messageId: validCuid2, emoji: '👍' })).rejects.toThrow(
      /UNAUTHORIZED/,
    );
  });

  it('rejects non-emoji reactions', async () => {
    const caller = createCaller(authedCtx());
    // Deliberately invalid input: the point of this test is that the runtime
    // zod guard rejects it, so the compile-time error here is expected.
    // @ts-expect-error - 'abc' is not a MessageReactionEmoji
    await expect(caller.message.react({ messageId: validCuid2, emoji: 'abc' })).rejects.toThrow();
  });
});

// ──────────────────────────────────────────────
// Conversation and translation privacy over the real /api/trpc route
// ──────────────────────────────────────────────
function sessionFor(userId: string): Session {
  return {
    user: { id: userId, email: `${userId}@example.test`, role: 'USER', locale: 'en' },
    expires: '',
  };
}

async function readResponse(response: Response) {
  const body = await response.text();
  return { status: response.status, body, data: JSON.parse(body).result?.data?.json };
}

describe('message.getConversation over /api/trpc', () => {
  const sellingAgent = {
    id: 'csellingagent000000000001',
    autoRespond: true,
    autoNegotiate: true,
    currentPrice: 1100,
    minimumPrice: 734.5,
    status: 'ACTIVE',
  };

  const conversation = {
    id: validCuid,
    listingId: validCuid2,
    buyerId: 'buyer-1',
    sellerId: 'seller-1',
    lastMessageAt: new Date('2026-12-01T10:00:00Z'),
    createdAt: new Date('2026-12-01T09:00:00Z'),
    listing: {
      id: validCuid2,
      title: 'Road bike',
      slug: 'road-bike',
      price: 1100,
      currency: 'EUR',
      negotiable: true,
      managedByAgent: true,
      sellingAgent,
      images: [],
    },
    buyer: { id: 'buyer-1', name: 'Buyer', avatar: null },
    seller: { id: 'seller-1', name: 'Seller', avatar: null },
  };

  function getConversationOverHttp() {
    const input = encodeURIComponent(JSON.stringify({ json: { conversationId: validCuid } }));
    const request = new Request(`http://localhost/api/trpc/message.getConversation?input=${input}`);
    return trpcGet(request as Parameters<typeof trpcGet>[0]).then(readResponse);
  }

  beforeEach(() => {
    mockDb.conversation.findUnique.mockResolvedValue(conversation);
  });

  it("does not send the seller's minimum price to the buyer", async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));

    const { status, body, data } = await getConversationOverHttp();

    expect(status).toBe(200);
    expect(data.listing.sellingAgent).toEqual({
      id: sellingAgent.id,
      autoRespond: true,
      autoNegotiate: true,
      currentPrice: 1100,
      status: 'ACTIVE',
    });
    expect(body).not.toContain('minimumPrice');
    expect(body).not.toContain('734.5');
  });

  it('still sends the seller their minimum price', async () => {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));

    const { status, data } = await getConversationOverHttp();

    expect(status).toBe(200);
    expect(data.listing.sellingAgent).toEqual(sellingAgent);
  });
});

describe('message.translate over /api/trpc', () => {
  const sellerMessage = {
    senderId: 'seller-1',
    requiresApproval: false,
    approvedAt: null,
    conversation: { buyerId: 'buyer-1', sellerId: 'seller-1' },
  };
  // A buying agent's draft that the buyer has not approved yet.
  const buyerDraft = { ...sellerMessage, senderId: 'buyer-1', requiresApproval: true };

  function translateOverHttp() {
    const request = new Request('http://localhost/api/trpc/message.translate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ json: { messageId: validCuid3, targetLocale: 'lv' } }),
    });
    return trpcPost(request as Parameters<typeof trpcPost>[0]).then(readResponse);
  }

  it('does not translate a message for someone outside the conversation', async () => {
    mockAuth.mockResolvedValue(sessionFor('outsider-1'));
    mockDb.message.findUnique.mockResolvedValue(sellerMessage);

    const { status, body } = await translateOverHttp();

    expect(status).toBe(404);
    expect(body).not.toContain('Translated text');
    expect(translateMessageOnDemand).not.toHaveBeenCalled();
  });

  it("does not translate the other side's unapproved agent draft", async () => {
    mockAuth.mockResolvedValue(sessionFor('seller-1'));
    mockDb.message.findUnique.mockResolvedValue(buyerDraft);

    const { status, body } = await translateOverHttp();

    expect(status).toBe(404);
    expect(body).not.toContain('Translated text');
    expect(translateMessageOnDemand).not.toHaveBeenCalled();
  });

  it('translates a message for a participant', async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));
    mockDb.message.findUnique.mockResolvedValue(sellerMessage);

    const { status, data } = await translateOverHttp();

    expect(status).toBe(200);
    expect(data).toEqual({ translation: 'Translated text', locale: 'lv' });
    expect(translateMessageOnDemand).toHaveBeenCalledWith(validCuid3, 'lv');
  });

  it('lets the sender translate their own unapproved draft', async () => {
    mockAuth.mockResolvedValue(sessionFor('buyer-1'));
    mockDb.message.findUnique.mockResolvedValue(buyerDraft);

    const { status, data } = await translateOverHttp();

    expect(status).toBe(200);
    expect(data).toEqual({ translation: 'Translated text', locale: 'lv' });
  });
});
