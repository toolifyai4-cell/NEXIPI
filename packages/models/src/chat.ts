import { EventEmitter, type EventMap, type EventName } from '@nexipi/core';
import { createLogger, type Logger } from '@nexipi/core';
import { EngineError, EngineErrorCode, type EngineErrorOptions } from '@nexipi/core';
import {
  type ConversationId,
  type MessageId,
  type Message,
  type MessageRole,
  type MessageStatus,
  type Conversation,
  type ConversationState,
  createConversation,
  createMessage,
  isMessageTerminal,
  isMessageActive,
} from '@nexipi/shared';
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelId,
  ProviderId,
  GenerationParameters,
  ModelMessage,
  ModelToolCall,
  ModelToolDefinition,
  ModelCapabilities,
  FinishReason,
} from './types.js';
import type { ProviderRegistry } from './registry.js';
import { createProviderRegistry } from './registry.js';
import {
  type StreamEvent,
  createStreamStartEvent,
  createStreamCompleteEvent,
  createStreamErrorEvent,
  createStreamCancelEvent,
} from '@nexipi/shared';
import type { PersistenceAdapter } from './persistence-adapter.js';
import { PersistenceError } from '@nexipi/persistence';
import type { ToolRegistry } from './tools/registry.js';
import type { ToolExecutionService, ToolCall, ToolExecutionTurn } from './tools/service.js';
import { createToolError, ToolErrorCode } from './tools/errors.js';
import type { ToolExecutionContext, ToolExecutionResult } from './tools/types.js';

export interface ChatServiceEvents extends EventMap {
  'conversation:created': { conversation: Conversation; timestamp: number };
  'conversation:updated': { conversation: Conversation; timestamp: number };
  'conversation:deleted': { conversationId: ConversationId; timestamp: number };
  'message:created': { message: Message; timestamp: number };
  'message:updated': { message: Message; timestamp: number };
  'message:deleted': { messageId: MessageId; conversationId: ConversationId; timestamp: number };
  'stream:event': { event: StreamEvent; timestamp: number };
  'chat:error': {
    error: EngineError;
    conversationId?: ConversationId;
    messageId?: MessageId;
    timestamp: number;
  };
  'persistence:error': {
    error: PersistenceError;
    operation: string;
    conversationId?: ConversationId;
    messageId?: MessageId;
    timestamp: number;
  };
}

export interface ChatServiceOptions {
  providerRegistry?: ProviderRegistry;
  defaultModel?: ModelId;
  defaultProvider?: ProviderId;
  logger?: Logger;
  maxHistoryLength?: number;
  /** Concurrency policy for multiple requests in the same conversation */
  concurrencyPolicy?: 'queue' | 'cancel-previous' | 'allow-all';
  /** Workspace ID for persistence (default: 'default') */
  workspaceId?: string;
  /** Persistence adapter for durable storage. If not provided, operates in-memory only. */
  persistenceAdapter?: PersistenceAdapter;
  /** Tool registry for available tool definitions. If not provided, tools are disabled. */
  toolRegistry?: ToolRegistry;
  /** Tool execution service for executing tool calls. If not provided, tool calls are not executed. */
  toolExecutionService?: ToolExecutionService;
}

type ConcurrencyPolicy = 'queue' | 'cancel-previous' | 'allow-all';

interface ActiveStream {
  controller: AbortController;
  conversationId: ConversationId;
  messageId: MessageId;
  promise: Promise<void>;
  requestId: string;
  /** Tracks if this stream was intentionally cancelled (by user or disposal) */
  intentionallyCancelled: boolean;
}

interface PendingRequest {
  conversationId: ConversationId;
  userContent: string;
  options: {
    model?: ModelId;
    provider?: ProviderId;
    parameters?: GenerationParameters;
    systemPrompt?: string;
  };
  resolve: (messageId: MessageId) => void;
  reject: (error: Error) => void;
}

interface ActiveRequestInfo {
  conversationId: ConversationId;
  messageId: MessageId;
}

export class ChatService {
  private readonly conversations: Map<ConversationId, Conversation> = new Map();
  private readonly messages: Map<ConversationId, Map<MessageId, Message>> = new Map();
  private readonly eventEmitter: EventEmitter<ChatServiceEvents>;
  private readonly logger: Logger;
  private readonly providerRegistry: ProviderRegistry;
  private readonly defaultModel: ModelId | undefined;
  private readonly defaultProvider: ProviderId | undefined;
  private readonly maxHistoryLength: number;
  private readonly concurrencyPolicy: ConcurrencyPolicy;
  private readonly activeStreams: Map<MessageId, ActiveStream> = new Map();
  private readonly requestQueue: Map<ConversationId, PendingRequest[]> = new Map();
  /** Tracks all active requests by requestId for request-scoped validation */
  private readonly activeRequests: Map<string, ActiveRequestInfo> = new Map();
  /** Tracks the primary request per conversation (for queue/cancel-previous policies) */
  private readonly primaryRequestId: Map<ConversationId, string> = new Map();
  private readonly persistenceAdapter: PersistenceAdapter | undefined;
  private readonly workspaceId: string;
  private readonly toolRegistry: ToolRegistry | undefined;
  private readonly toolExecutionService: ToolExecutionService | undefined;
  private _isDisposed = false;

  constructor(options: ChatServiceOptions = {}) {
    this.providerRegistry = options.providerRegistry ?? createProviderRegistry();
    this.defaultModel = options.defaultModel;
    this.defaultProvider = options.defaultProvider;
    this.logger =
      options.logger ??
      createLogger({
        name: 'chat-service',
        version: '0.0.1',
        logLevel: 'info',
        maxConcurrentTasks: 10,
        taskTimeoutMs: 30000,
        shutdownTimeoutMs: 10000,
        enableTelemetry: false,
      });
    this.maxHistoryLength = options.maxHistoryLength ?? 100;
    this.concurrencyPolicy = options.concurrencyPolicy ?? 'cancel-previous';
    this.workspaceId = options.workspaceId ?? 'default';
    this.persistenceAdapter = options.persistenceAdapter;
    this.toolRegistry = options.toolRegistry;
    this.toolExecutionService = options.toolExecutionService;
    this.eventEmitter = new EventEmitter<ChatServiceEvents>({
      onListenerError: (error, eventName) => {
        this.logger.error(`Listener error for event ${eventName}`, { error: error.message });
      },
    });
  }

  getEventEmitter(): EventEmitter<ChatServiceEvents> {
    return this.eventEmitter;
  }

  getLogger(): Logger {
    return this.logger;
  }

  getProviderRegistry(): ProviderRegistry {
    return this.providerRegistry;
  }

  /** Get the current concurrency policy */
  getConcurrencyPolicy(): ConcurrencyPolicy {
    return this.concurrencyPolicy;
  }

  /** Get the workspace ID */
  getWorkspaceId(): string {
    return this.workspaceId;
  }

  /** Check if persistence is enabled */
  hasPersistence(): boolean {
    return this.persistenceAdapter !== undefined;
  }

  /** Get the persistence adapter (if available) */
  getPersistenceAdapter(): PersistenceAdapter | undefined {
    return this.persistenceAdapter;
  }

  /** Get the tool registry (if available) */
  getToolRegistry(): ToolRegistry | undefined {
    return this.toolRegistry;
  }

  /** Get the tool execution service (if available) */
  getToolExecutionService(): ToolExecutionService | undefined {
    return this.toolExecutionService;
  }

  /** Check if the service has been disposed */
  isDisposed(): boolean {
    return this._isDisposed;
  }

  private generateRequestId(): string {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }

  private getRequestQueue(conversationId: ConversationId): PendingRequest[] {
    let queue = this.requestQueue.get(conversationId);
    if (!queue) {
      queue = [];
      this.requestQueue.set(conversationId, queue);
    }
    return queue;
  }

  private clearRequestQueue(conversationId: ConversationId): void {
    const queue = this.requestQueue.get(conversationId);
    if (queue) {
      for (const req of queue) {
        req.reject(
          new EngineError(EngineErrorCode.INTERNAL_ERROR, 'Request cancelled due to new request')
        );
      }
      this.requestQueue.delete(conversationId);
    }
  }

  private async persistConversation(
    conversation: Conversation,
    createdAt?: number,
    updatedAt?: number
  ): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.createConversation(conversation, createdAt, updatedAt);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to persist conversation',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: createConversation', {
        error: persistenceError.message,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'createConversation',
        conversationId: conversation.id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistConversationUpdate(
    id: ConversationId,
    title?: string,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.updateConversation(id, title, metadata);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to update conversation',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: updateConversation', {
        error: persistenceError.message,
        conversationId: id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'updateConversation',
        conversationId: id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistConversationDelete(id: ConversationId): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.deleteConversation(id);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to delete conversation',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: deleteConversation', {
        error: persistenceError.message,
        conversationId: id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'deleteConversation',
        conversationId: id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistMessage(message: Message, seq?: number): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.createMessage(message, seq);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to persist message',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: createMessage', {
        error: persistenceError.message,
        conversationId: message.conversationId,
        messageId: message.id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'createMessage',
        conversationId: message.conversationId,
        messageId: message.id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistMessageUpdate(
    id: MessageId,
    content?: string,
    status?: MessageStatus,
    metadata?: Record<string, unknown>
  ): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.updateMessage(id, content, status, metadata);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to update message',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: updateMessage', {
        error: persistenceError.message,
        messageId: id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'updateMessage',
        messageId: id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistMessageDelete(id: MessageId): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.deleteMessage(id);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to delete message',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: deleteMessage', {
        error: persistenceError.message,
        messageId: id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'deleteMessage',
        messageId: id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async persistMessagesByConversationDelete(conversationId: ConversationId): Promise<void> {
    if (!this.persistenceAdapter) return;
    try {
      await this.persistenceAdapter.deleteMessagesByConversationId(conversationId);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to delete messages by conversation',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: deleteMessagesByConversationId', {
        error: persistenceError.message,
        conversationId,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'deleteMessagesByConversationId',
        conversationId,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async loadConversationFromPersistence(id: ConversationId): Promise<Conversation | null> {
    if (!this.persistenceAdapter) return null;
    try {
      return await this.persistenceAdapter.getConversation(id);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to load conversation',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: getConversation', {
        error: persistenceError.message,
        conversationId: id,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'getConversation',
        conversationId: id,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async loadConversationsFromPersistence(): Promise<Conversation[]> {
    if (!this.persistenceAdapter) return [];
    try {
      return await this.persistenceAdapter.listConversations();
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to list conversations',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: listConversations', {
        error: persistenceError.message,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'listConversations',
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  private async loadMessagesFromPersistence(conversationId: ConversationId): Promise<Message[]> {
    if (!this.persistenceAdapter) return [];
    try {
      return await this.persistenceAdapter.getMessagesByConversationId(conversationId);
    } catch (error) {
      const persistenceError =
        error instanceof PersistenceError
          ? error
          : new PersistenceError(
              'Failed to load messages',
              error instanceof Error ? error : undefined
            );
      this.logger.error('Persistence error: getMessagesByConversationId', {
        error: persistenceError.message,
        conversationId,
      });
      this.eventEmitter.emit('persistence:error', {
        error: persistenceError,
        operation: 'getMessagesByConversationId',
        conversationId,
        timestamp: Date.now(),
      });
      throw persistenceError;
    }
  }

  async initialize(): Promise<void> {
    if (this.persistenceAdapter) {
      await this.persistenceAdapter.initialize();
      // Load all conversations from persistence into memory
      const conversations = await this.loadConversationsFromPersistence();
      for (const conversation of conversations) {
        this.conversations.set(conversation.id, conversation);
        const messages = await this.loadMessagesFromPersistence(conversation.id);
        const messageMap = new Map<MessageId, Message>();
        for (const message of messages) {
          messageMap.set(message.id, message);
        }
        this.messages.set(conversation.id, messageMap);
      }
      this.logger.info('ChatService initialized with persistence', {
        workspaceId: this.workspaceId,
        conversationCount: conversations.length,
      });
    }
  }

  createConversation(title: string = 'New Conversation'): Conversation {
    const conversationId =
      `${Date.now()}-${Math.random().toString(36).substr(2, 9)}` as ConversationId;
    const now = Date.now();
    const conversation = createConversation(conversationId, title);
    this.conversations.set(conversationId, conversation);
    this.messages.set(conversationId, new Map());
    this.logger.info('Conversation created', { conversationId, title });
    this.eventEmitter.emit('conversation:created', { conversation, timestamp: Date.now() });

    // Persist asynchronously (fire and forget) - don't block creation
    if (this.persistenceAdapter) {
      this.persistConversation(conversation, now, now).catch(() => {
        // Error already logged in persistConversation
      });
    }

    return conversation;
  }

  getConversation(conversationId: ConversationId): Conversation | undefined {
    // First check in-memory cache
    const cached = this.conversations.get(conversationId);
    if (cached) return cached;

    // If not in cache and persistence is enabled, try loading from persistence
    if (this.persistenceAdapter) {
      // This is a synchronous method, so we can't await here.
      // The async version should be used for persistence-backed retrieval.
      return undefined;
    }
    return undefined;
  }

  async getConversationAsync(conversationId: ConversationId): Promise<Conversation | undefined> {
    const cached = this.conversations.get(conversationId);
    if (cached) return cached;

    if (this.persistenceAdapter) {
      const conversation = await this.loadConversationFromPersistence(conversationId);
      if (conversation) {
        this.conversations.set(conversationId, conversation);
        const messages = await this.loadMessagesFromPersistence(conversationId);
        const messageMap = new Map<MessageId, Message>();
        for (const message of messages) {
          messageMap.set(message.id, message);
        }
        this.messages.set(conversationId, messageMap);
      }
      return conversation ?? undefined;
    }
    return undefined;
  }

  listConversations(): readonly Conversation[] {
    return Array.from(this.conversations.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async listConversationsAsync(): Promise<readonly Conversation[]> {
    if (this.persistenceAdapter) {
      const conversations = await this.loadConversationsFromPersistence();
      // Update in-memory cache
      for (const conversation of conversations) {
        this.conversations.set(conversation.id, conversation);
      }
      return conversations.sort((a, b) => b.updatedAt - a.updatedAt);
    }
    return this.listConversations();
  }

  updateConversationTitle(conversationId: ConversationId, title: string): Conversation | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      return undefined;
    }
    const now = Date.now();
    const updated: Conversation = {
      ...conversation,
      title,
      updatedAt: now,
    };
    this.conversations.set(conversationId, updated);
    this.logger.debug('Conversation title updated', { conversationId, title });
    this.eventEmitter.emit('conversation:updated', {
      conversation: updated,
      timestamp: Date.now(),
    });

    // Persist asynchronously
    if (this.persistenceAdapter) {
      this.persistConversationUpdate(conversationId, title).catch(() => {
        // Error already logged
      });
    }

    return updated;
  }

  deleteConversation(conversationId: ConversationId): boolean {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      return false;
    }

    this.cancelActiveStream(conversationId);
    this.primaryRequestId.delete(conversationId);
    this.clearRequestQueue(conversationId);

    this.conversations.delete(conversationId);
    this.messages.delete(conversationId);
    this.logger.info('Conversation deleted', { conversationId });
    this.eventEmitter.emit('conversation:deleted', { conversationId, timestamp: Date.now() });

    // Persist asynchronously
    if (this.persistenceAdapter) {
      this.persistConversationDelete(conversationId).catch(() => {
        // Error already logged
      });
      this.persistMessagesByConversationDelete(conversationId).catch(() => {
        // Error already logged
      });
    }

    return true;
  }

  getMessages(conversationId: ConversationId): readonly Message[] {
    const convMessages = this.messages.get(conversationId);
    if (!convMessages) {
      return [];
    }
    return Array.from(convMessages.values()).sort((a, b) => a.timestamp - b.timestamp);
  }

  async getMessagesAsync(conversationId: ConversationId): Promise<readonly Message[]> {
    const convMessages = this.messages.get(conversationId);
    if (convMessages && convMessages.size > 0) {
      return Array.from(convMessages.values()).sort((a, b) => a.timestamp - b.timestamp);
    }

    if (this.persistenceAdapter) {
      const messages = await this.loadMessagesFromPersistence(conversationId);
      const messageMap = new Map<MessageId, Message>();
      for (const message of messages) {
        messageMap.set(message.id, message);
      }
      this.messages.set(conversationId, messageMap);
      return messages.sort((a, b) => a.timestamp - b.timestamp);
    }
    return [];
  }

  getMessage(conversationId: ConversationId, messageId: MessageId): Message | undefined {
    return this.messages.get(conversationId)?.get(messageId);
  }

  async getMessageAsync(
    conversationId: ConversationId,
    messageId: MessageId
  ): Promise<Message | undefined> {
    const cached = this.messages.get(conversationId)?.get(messageId);
    if (cached) return cached;

    if (this.persistenceAdapter) {
      const message = await this.persistenceAdapter.getMessage(messageId);
      if (message) {
        let convMessages = this.messages.get(conversationId);
        if (!convMessages) {
          convMessages = new Map();
          this.messages.set(conversationId, convMessages);
        }
        convMessages.set(messageId, message);
      }
      return message ?? undefined;
    }
    return undefined;
  }

  addMessage(
    conversationId: ConversationId,
    role: MessageRole,
    content: string,
    status: MessageStatus = 'pending',
    metadata?: Record<string, unknown>
  ): Message | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      this.logger.warn('Cannot add message: conversation not found', { conversationId });
      return undefined;
    }

    const message = createMessage(conversationId, role, content, status, metadata);
    const convMessages = this.messages.get(conversationId)!;
    convMessages.set(message.id, message);

    this.updateConversationTimestamp(conversationId);

    this.logger.debug('Message added', { conversationId, messageId: message.id, role, status });
    this.eventEmitter.emit('message:created', { message, timestamp: Date.now() });

    // Persist asynchronously
    if (this.persistenceAdapter) {
      // Determine sequence number based on current message count
      const seq = convMessages.size;
      this.persistMessage(message, seq).catch(() => {
        // Error already logged
      });
    }

    return message;
  }

  updateMessage(
    conversationId: ConversationId,
    messageId: MessageId,
    updates: Partial<Pick<Message, 'content' | 'status' | 'metadata'>>
  ): Message | undefined {
    const convMessages = this.messages.get(conversationId);
    if (!convMessages) {
      return undefined;
    }

    const message = convMessages.get(messageId);
    if (!message) {
      return undefined;
    }

    const updated: Message = {
      ...message,
      ...updates,
      metadata: {
        ...message.metadata,
        ...updates.metadata,
      },
    };

    convMessages.set(messageId, updated);
    this.updateConversationTimestamp(conversationId);

    this.logger.debug('Message updated', { conversationId, messageId, status: updated.status });
    this.eventEmitter.emit('message:updated', { message: updated, timestamp: Date.now() });

    // Persist asynchronously
    if (this.persistenceAdapter) {
      this.persistMessageUpdate(messageId, updated.content, updated.status, updated.metadata).catch(
        () => {
          // Error already logged
        }
      );
    }

    return updated;
  }

  deleteMessage(conversationId: ConversationId, messageId: MessageId): boolean {
    const convMessages = this.messages.get(conversationId);
    if (!convMessages) {
      return false;
    }

    const deleted = convMessages.delete(messageId);
    if (deleted) {
      this.updateConversationTimestamp(conversationId);
      this.logger.debug('Message deleted', { conversationId, messageId });
      this.eventEmitter.emit('message:deleted', {
        messageId,
        conversationId,
        timestamp: Date.now(),
      });

      // Persist asynchronously
      if (this.persistenceAdapter) {
        this.persistMessageDelete(messageId).catch(() => {
          // Error already logged
        });
      }
    }
    return deleted;
  }

  getConversationState(conversationId: ConversationId): ConversationState | undefined {
    const conversation = this.conversations.get(conversationId);
    if (!conversation) {
      return undefined;
    }

    const messages = this.getMessages(conversationId);
    const activeMessage = messages.find(m => isMessageActive(m));
    const errorMessage = messages.find(m => m.status === 'failed');

    return {
      conversation,
      messages,
      activeMessageId: activeMessage?.id ?? null,
      isLoading: activeMessage !== undefined,
      error: errorMessage?.content ?? null,
    };
  }

  async getConversationStateAsync(
    conversationId: ConversationId
  ): Promise<ConversationState | undefined> {
    const conversation = await this.getConversationAsync(conversationId);
    if (!conversation) {
      return undefined;
    }

    const messages = await this.getMessagesAsync(conversationId);
    const activeMessage = messages.find(m => isMessageActive(m));
    const errorMessage = messages.find(m => m.status === 'failed');

    return {
      conversation,
      messages,
      activeMessageId: activeMessage?.id ?? null,
      isLoading: activeMessage !== undefined,
      error: errorMessage?.content ?? null,
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  async sendMessage(
    conversationId: ConversationId,
    content: string,
    options: {
      model?: ModelId;
      provider?: ProviderId;
      parameters?: GenerationParameters;
      systemPrompt?: string;
    } = {}
  ): Promise<MessageId> {
    if (this._isDisposed) {
      throw new EngineError(EngineErrorCode.INTERNAL_ERROR, 'ChatService has been disposed');
    }

    // Ensure conversation exists (load from persistence if needed)
    let conversation = this.conversations.get(conversationId);
    if (!conversation && this.persistenceAdapter) {
      conversation = await this.getConversationAsync(conversationId);
    }
    if (!conversation) {
      throw new EngineError(
        EngineErrorCode.INVALID_CONFIGURATION,
        `Conversation ${conversationId} not found`
      );
    }

    const requestId = this.generateRequestId();
    const primaryRequestId = this.primaryRequestId.get(conversationId);

    // Handle concurrency based on policy
    if (primaryRequestId) {
      switch (this.concurrencyPolicy) {
        case 'cancel-previous': {
          // Cancel the currently active stream for this conversation
          this.cancelActiveStream(conversationId);
          this.clearRequestQueue(conversationId);
          this.logger.info('Cancelled previous request due to new request', {
            conversationId,
            previousRequestId: primaryRequestId,
            newRequestId: requestId,
          });
          break;
        }
        case 'queue': {
          // Queue the new request
          return new Promise<MessageId>((resolve, reject) => {
            const queue = this.getRequestQueue(conversationId);
            queue.push({
              conversationId,
              userContent: content,
              options,
              resolve,
              reject,
            });
          });
        }
        case 'allow-all': {
          // Allow all requests to run concurrently - no blocking
          break;
        }
      }
    }

    // Register this request as active
    this.activeRequests.set(requestId, { conversationId, messageId: '' as MessageId });
    // For queue/cancel-previous, this becomes the primary request
    if (this.concurrencyPolicy !== 'allow-all') {
      this.primaryRequestId.set(conversationId, requestId);
    }

    const userMessage = this.addMessage(conversationId, 'user', content, 'completed');
    if (!userMessage) {
      this.activeRequests.delete(requestId);
      if (this.primaryRequestId.get(conversationId) === requestId) {
        this.primaryRequestId.delete(conversationId);
      }
      throw new EngineError(EngineErrorCode.INTERNAL_ERROR, 'Failed to create user message');
    }

    const assistantMessage = this.addMessage(conversationId, 'assistant', '', 'pending');
    if (!assistantMessage) {
      this.activeRequests.delete(requestId);
      if (this.primaryRequestId.get(conversationId) === requestId) {
        this.primaryRequestId.delete(conversationId);
      }
      throw new EngineError(EngineErrorCode.INTERNAL_ERROR, 'Failed to create assistant message');
    }

    // Update the active request info with the actual messageId
    this.activeRequests.set(requestId, { conversationId, messageId: assistantMessage.id });

    this.updateMessage(conversationId, assistantMessage.id, { status: 'streaming' });

    const controller = new AbortController();
    const streamPromise = this.executeStream(
      conversationId,
      assistantMessage.id,
      controller.signal,
      options,
      requestId
    );

    const activeStream: ActiveStream = {
      controller,
      conversationId,
      messageId: assistantMessage.id,
      promise: streamPromise,
      requestId,
      intentionallyCancelled: false,
    };
    this.activeStreams.set(assistantMessage.id, activeStream);

    streamPromise
      .then(() => {
        if (!this._isDisposed) {
          this.activeStreams.delete(assistantMessage.id);
          this.activeRequests.delete(requestId);
          if (this.primaryRequestId.get(conversationId) === requestId) {
            this.primaryRequestId.delete(conversationId);
            this.processNextRequest(conversationId);
          }
        }
      })
      .catch(error => {
        // Check if this stream was intentionally cancelled
        const stream = this.activeStreams.get(assistantMessage.id);
        const intentionallyCancelled = stream?.intentionallyCancelled ?? false;

        if (!this._isDisposed && !intentionallyCancelled) {
          this.activeStreams.delete(assistantMessage.id);
          this.activeRequests.delete(requestId);
          if (this.primaryRequestId.get(conversationId) === requestId) {
            this.primaryRequestId.delete(conversationId);
            this.processNextRequest(conversationId);
          }
          if (!controller.signal.aborted) {
            this.logger.error('Stream execution failed', {
              conversationId,
              messageId: assistantMessage.id,
              requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        } else {
          // Service is disposed or intentionally cancelled - ensure message is marked as cancelled
          this.updateMessage(conversationId, assistantMessage.id, { status: 'cancelled' });
        }
      });

    return assistantMessage.id;
  }

  private processNextRequest(conversationId: ConversationId): void {
    const queue = this.requestQueue.get(conversationId);
    if (queue && queue.length > 0) {
      const nextRequest = queue.shift()!;
      // Fire and forget - the sendMessage will handle the promise
      this.sendMessage(conversationId, nextRequest.userContent, nextRequest.options)
        .then(nextRequest.resolve)
        .catch(nextRequest.reject);
    }
  }

  private async executeStream(
    conversationId: ConversationId,
    messageId: MessageId,
    signal: AbortSignal,
    options: {
      model?: ModelId;
      provider?: ProviderId;
      parameters?: GenerationParameters;
      systemPrompt?: string;
    },
    requestId: string
  ): Promise<void> {
    const providerId = options.provider ?? this.defaultProvider;
    const modelId = options.model ?? this.defaultModel;

    if (!providerId) {
      this.handleStreamError(conversationId, messageId, {
        code: 'NO_PROVIDER',
        message: 'No model provider configured',
        retryable: false,
      });
      return;
    }

    if (!modelId) {
      this.handleStreamError(conversationId, messageId, {
        code: 'NO_MODEL',
        message: 'No model selected',
        retryable: false,
      });
      return;
    }

    const provider = this.providerRegistry.get(providerId);
    if (!provider) {
      this.handleStreamError(conversationId, messageId, {
        code: 'PROVIDER_NOT_FOUND',
        message: `Provider ${providerId} not found`,
        retryable: false,
      });
      return;
    }

    const modelMetadata = provider.getModel(modelId);
    if (!modelMetadata) {
      this.handleStreamError(conversationId, messageId, {
        code: 'MODEL_NOT_FOUND',
        message: `Model ${modelId} not found in provider ${providerId}`,
        retryable: false,
      });
      return;
    }

    // Check if tools are available and model supports tool calling
    const toolDefinitions = this.getAvailableToolDefinitions(modelMetadata);
    const hasTools = toolDefinitions.length > 0;

    this.logger.info('Starting chat turn', {
      conversationId,
      messageId,
      requestId,
      providerId,
      modelId,
      hasTools,
      toolCount: toolDefinitions.length,
      supportsToolCalling: modelMetadata.capabilities.toolCalling,
    });

    this.eventEmitter.emit('stream:event', {
      event: createStreamStartEvent(conversationId, messageId, modelId),
      timestamp: Date.now(),
    });

    try {
      // Execute the tool calling loop
      await this.executeToolCallingLoop(
        provider,
        modelMetadata,
        conversationId,
        messageId,
        signal,
        requestId,
        options,
        toolDefinitions
      );
    } catch (error) {
      // Validate that this request is still active (not cancelled/superseded)
      if (!this.activeRequests.has(requestId)) {
        this.logger.debug('Ignoring error from cancelled/superseded request', {
          conversationId,
          requestId,
        });
        return;
      }

      // Check for abort errors FIRST - these always result in cancelled status
      const isAbortError =
        signal.aborted ||
        error instanceof DOMException ||
        (error !== null &&
          typeof error === 'object' &&
          'name' in error &&
          (error.name === 'AbortError' || error.name === 'CancellationError')) ||
        (error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'ABORT_ERR');

      if (isAbortError) {
        this.logger.info('Stream cancelled', { conversationId, messageId, requestId });
        this.eventEmitter.emit('stream:event', {
          event: createStreamCancelEvent(conversationId, messageId),
          timestamp: Date.now(),
        });
        this.updateMessage(conversationId, messageId, { status: 'cancelled' });
        return;
      }

      // Check current message status - if already cancelled, don't overwrite
      const currentMessage = this.getMessage(conversationId, messageId);
      if (currentMessage?.status === 'cancelled') {
        this.logger.debug('Message already cancelled, ignoring error', {
          conversationId,
          messageId,
          requestId,
        });
        return;
      }

      // Check if this stream was intentionally cancelled (by user or disposal)
      const stream = this.activeStreams.get(messageId);
      const intentionallyCancelled = stream?.intentionallyCancelled ?? false;

      // If intentionally cancelled, treat as cancellation regardless of error type
      if (intentionallyCancelled) {
        this.logger.info('Stream cancelled intentionally', {
          conversationId,
          messageId,
          requestId,
        });
        this.eventEmitter.emit('stream:event', {
          event: createStreamCancelEvent(conversationId, messageId),
          timestamp: Date.now(),
        });
        this.updateMessage(conversationId, messageId, { status: 'cancelled' });
        return;
      }

      // Genuine provider error - mark as failed
      this.logger.error('Stream execution error', {
        conversationId,
        messageId,
        requestId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.handleStreamError(conversationId, messageId, {
        code: 'EXECUTION_FAILED',
        message: error instanceof Error ? error.message : String(error),
        retryable: true,
      });
    }
  }

  private getAvailableToolDefinitions(modelMetadata: {
    capabilities: ModelCapabilities;
  }): readonly ModelToolDefinition[] {
    if (!this.toolRegistry || !modelMetadata.capabilities.toolCalling) {
      return [];
    }
    return this.toolRegistry.listDescriptions();
  }

  private buildModelRequest(
    conversationId: ConversationId,
    modelId: ModelId,
    systemPrompt: string | undefined,
    toolDefinitions: readonly ModelToolDefinition[],
    parameters?: GenerationParameters
  ): ModelRequest {
    const messages = this.buildModelMessages(conversationId, systemPrompt);
    const request: ModelRequest = {
      model: modelId,
      messages,
      parameters,
    };
    if (toolDefinitions.length > 0) {
      return { ...request, tools: toolDefinitions };
    }
    return request;
  }

  private async executeToolCallingLoop(
    provider: ModelProvider,
    modelMetadata: { capabilities: ModelCapabilities; modelId: ModelId },
    conversationId: ConversationId,
    messageId: MessageId,
    signal: AbortSignal,
    requestId: string,
    options: {
      model?: ModelId;
      provider?: ProviderId;
      parameters?: GenerationParameters;
      systemPrompt?: string;
    },
    toolDefinitions: readonly ModelToolDefinition[]
  ): Promise<void> {
    const hasTools = toolDefinitions.length > 0 && modelMetadata.capabilities.toolCalling;
    const maxIterations = this.toolExecutionService?.getConfig().maxIterationsPerTurn ?? 10;
    const maxCallsPerTurn = this.toolExecutionService?.getConfig().maxCallsPerTurn ?? 25;
    let iteration = 0;
    let totalToolCalls = 0;
    let accumulatedContent = '';
    let currentRequest = this.buildModelRequest(
      conversationId,
      modelMetadata.modelId,
      options.systemPrompt,
      toolDefinitions,
      options.parameters
    );

    // Shared execution turn for the complete ChatService interaction.
    // Created lazily when the first tool calls need execution.
    // Disposed in the finally block to ensure the 120-second deadline spans all model/tool cycles.
    let sharedTurn: ToolExecutionTurn | undefined;

    try {
      while (iteration < maxIterations) {
        iteration++;

        // Check for cancellation before each iteration
        if (signal.aborted || this._isDisposed || !this.activeRequests.has(requestId)) {
          this.logger.info('Tool calling loop cancelled', {
            conversationId,
            messageId,
            requestId,
            iteration,
          });
          this.updateMessage(conversationId, messageId, { status: 'cancelled' });
          return;
        }

        this.logger.debug('Model request iteration', {
          conversationId,
          messageId,
          requestId,
          iteration,
          hasTools,
        });

        // Execute model request
        let response: ModelResponse;
        try {
          response = await this.executeModelRequest(
            provider,
            currentRequest,
            conversationId,
            messageId,
            signal,
            requestId,
            accumulatedContent
          );
        } catch (error) {
          if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
            throw error;
          }
          throw error;
        }

        // Process the response
        if (!response.choices || response.choices.length === 0) {
          this.logger.warn('Model response has no choices', {
            conversationId,
            messageId,
            requestId,
          });
          break;
        }
        const choice = response.choices[0]!;
        const finishReason = response.finishReason;

        // Check if response contains tool calls
        const toolCalls = (choice.message.toolCalls ?? []) as readonly ModelToolCall[];
        if (toolCalls.length > 0 && hasTools) {
          // Lazily create the shared execution turn on first tool execution
          if (!sharedTurn && this.toolExecutionService) {
            sharedTurn = this.toolExecutionService.createTurn({ id: `${requestId}-shared-turn` });
          }

          // Check total call limit before executing
          if (totalToolCalls + toolCalls.length > maxCallsPerTurn) {
            this.logger.warn('Total tool call limit would be exceeded', {
              conversationId,
              messageId,
              requestId,
              totalToolCalls,
              requestedCalls: toolCalls.length,
              maxCallsPerTurn,
            });
            // Execute only the calls that fit within the limit
            const allowedCalls = toolCalls.slice(0, maxCallsPerTurn - totalToolCalls);
            const truncatedCalls = toolCalls.slice(maxCallsPerTurn - totalToolCalls);

            // Store the assistant message with all tool calls (for history)
            this.updateMessage(conversationId, messageId, {
              content: accumulatedContent + String(choice.message.content ?? ''),
              status: 'streaming',
              metadata: {
                usage: response.usage,
                finishReason,
                toolCalls,
              },
            });

            // Execute allowed calls
            if (allowedCalls.length > 0) {
              const toolResults = await this.executeToolCalls(
                conversationId,
                messageId,
                allowedCalls,
                signal,
                requestId,
                sharedTurn
              );
              this.appendToolResults(conversationId, toolResults);
              totalToolCalls += allowedCalls.length;
            }

            // Add failure results for truncated calls
            for (const truncatedCall of truncatedCalls) {
              const failureResult = {
                kind: 'failure' as const,
                error: createToolError(
                  ToolErrorCode.TOOL_RESOURCE_LIMIT,
                  `Total tool call limit (${maxCallsPerTurn}) exceeded`,
                  {
                    toolName: truncatedCall.name,
                    retryable: false,
                  }
                ),
                truncated: false,
                executionMs: 0,
              };
              this.appendToolResults(conversationId, [
                { toolCall: truncatedCall, result: failureResult },
              ]);
            }

            // Stop further iterations since we've hit the limit
            this.handleStreamError(conversationId, messageId, {
              code: 'TOOL_RESOURCE_LIMIT',
              message: `Total tool call limit (${maxCallsPerTurn}) exceeded`,
              retryable: false,
            });
            break;
          }

          // Store the assistant message with tool calls
          this.updateMessage(conversationId, messageId, {
            content: accumulatedContent + String(choice.message.content ?? ''),
            status: 'streaming',
            metadata: {
              usage: response.usage,
              finishReason,
              toolCalls,
            },
          });

          // Execute tool calls - pass shared turn for reuse across model responses
          const toolResults = await this.executeToolCalls(
            conversationId,
            messageId,
            toolCalls,
            signal,
            requestId,
            sharedTurn
          );

          // Append tool results to conversation
          this.appendToolResults(conversationId, toolResults);
          totalToolCalls += toolCalls.length;

          // Check if we've hit the total call limit
          if (totalToolCalls >= maxCallsPerTurn) {
            this.logger.warn('Total tool call limit reached', {
              conversationId,
              messageId,
              requestId,
              totalToolCalls,
              maxCallsPerTurn,
            });
            // Stop further iterations since we've hit the limit
            this.handleStreamError(conversationId, messageId, {
              code: 'TOOL_RESOURCE_LIMIT',
              message: `Total tool call limit (${maxCallsPerTurn}) reached`,
              retryable: false,
            });
            break;
          }

          // Build new request with tool results for next iteration
          currentRequest = this.buildModelRequest(
            conversationId,
            modelMetadata.modelId,
            options.systemPrompt,
            toolDefinitions,
            options.parameters
          );
          accumulatedContent = ''; // Reset accumulated content for next response
          continue;
        }

        // No tool calls - final response
        const finalContent = accumulatedContent + String(choice.message.content ?? '');
        const isComplete = finishReason === 'stop' || finishReason === 'length' || !hasTools;

        this.updateMessage(conversationId, messageId, {
          content: finalContent,
          status: isComplete ? 'completed' : 'streaming',
          metadata: {
            usage: response.usage,
            finishReason,
          },
        });

        const completeEvent = createStreamCompleteEvent(
          conversationId,
          messageId,
          finishReason,
          response.usage
        );
        this.eventEmitter.emit('stream:event', { event: completeEvent, timestamp: Date.now() });
        break;
      }

      // Check if we hit the iteration limit
      if (iteration >= maxIterations) {
        this.logger.warn('Maximum tool calling iterations reached', {
          conversationId,
          messageId,
          requestId,
          maxIterations,
        });
        this.handleStreamError(conversationId, messageId, {
          code: 'TOOL_RESOURCE_LIMIT',
          message: `Maximum tool calling iterations (${maxIterations}) exceeded`,
          retryable: false,
        });
      }
    } finally {
      // Dispose the shared execution turn to ensure deadline timers are cleared
      // and resources are released. This covers all exit paths: success, error,
      // cancellation, resource limits, and iteration limits.
      if (sharedTurn) {
        sharedTurn.dispose();
      }
    }
  }

  private async executeModelRequest(
    provider: ModelProvider,
    request: ModelRequest,
    conversationId: ConversationId,
    messageId: MessageId,
    signal: AbortSignal,
    requestId: string,
    accumulatedContent: string
  ): Promise<ModelResponse> {
    const supportsStreaming = typeof provider.executeStream === 'function';

    if (supportsStreaming && !request.tools) {
      // Use streaming for requests without tools
      return this.executeStreamingProvider(
        provider,
        request,
        conversationId,
        messageId,
        signal,
        requestId,
        accumulatedContent
      );
    } else if (typeof provider.execute === 'function') {
      // Use non-streaming for requests with tools or when streaming not available
      return this.executeNonStreamingProvider(
        provider,
        request,
        conversationId,
        messageId,
        signal,
        requestId
      );
    } else {
      throw new Error('Provider does not implement execute or executeStream');
    }
  }

  private async executeStreamingProvider(
    provider: ModelProvider,
    request: ModelRequest,
    conversationId: ConversationId,
    messageId: MessageId,
    signal: AbortSignal,
    requestId: string,
    accumulatedContent: string
  ): Promise<ModelResponse> {
    if (!provider.executeStream) {
      throw new Error('Provider does not support streaming');
    }

    let hasCompleted = false;
    let streamAccumulatedContent = accumulatedContent;
    let finalResponse: ModelResponse | null = null;

    for await (const event of provider.executeStream(request, signal)) {
      // Validate request is still active before processing
      if (!this.activeRequests.has(requestId)) {
        this.logger.debug('Ignoring event from cancelled/superseded request', {
          conversationId,
          requestId,
          eventType: event.type,
        });
        throw new DOMException('Aborted', 'AbortError');
      }

      // If service is disposed, stop processing events
      if (this._isDisposed) {
        this.logger.debug('Ignoring event - service disposed', {
          conversationId,
          requestId,
          eventType: event.type,
        });
        throw new DOMException('Aborted', 'AbortError');
      }

      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      if (event.type === 'stream:delta') {
        streamAccumulatedContent += event.delta;
        this.updateMessage(conversationId, messageId, {
          content: streamAccumulatedContent,
          status: 'streaming',
        });

        this.eventEmitter.emit('stream:event', { event, timestamp: Date.now() });
      } else if (event.type === 'stream:complete') {
        if (hasCompleted) {
          this.logger.warn('Duplicate stream:complete event ignored', {
            conversationId,
            messageId,
          });
          continue;
        }
        // Don't overwrite cancelled status with completion
        const currentMessage = this.getMessage(conversationId, messageId);
        if (currentMessage?.status === 'cancelled') {
          this.logger.debug('Ignoring late stream:complete - message already cancelled', {
            conversationId,
            messageId,
          });
          break;
        }
        hasCompleted = true;

        // Build ModelResponse from streaming completion
        finalResponse = {
          id: `response-${Date.now()}`,
          model: request.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: streamAccumulatedContent,
              },
              finishReason: event.finishReason as FinishReason,
            },
          ],
          usage: event.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          finishReason: event.finishReason as FinishReason,
        };

        this.eventEmitter.emit('stream:event', { event, timestamp: Date.now() });
        break;
      } else if (event.type === 'stream:error') {
        if (hasCompleted) {
          this.logger.warn('Stream error after completion ignored', { conversationId, messageId });
          continue;
        }
        // Don't overwrite cancelled status with error
        const currentMessage = this.getMessage(conversationId, messageId);
        if (currentMessage?.status === 'cancelled') {
          this.logger.debug('Ignoring late stream:error - message already cancelled', {
            conversationId,
            messageId,
          });
          break;
        }
        hasCompleted = true;
        this.handleStreamError(conversationId, messageId, event.error);
        throw new Error(event.error.message);
      }
    }

    // Handle case where generator completes without explicit completion event
    if (!hasCompleted) {
      const currentMessage = this.getMessage(conversationId, messageId);
      const alreadyCancelled = currentMessage?.status === 'cancelled';

      // Check if this stream was intentionally cancelled
      const stream = this.activeStreams.get(messageId);
      const intentionallyCancelled = stream?.intentionallyCancelled ?? false;

      if (signal.aborted || intentionallyCancelled) {
        this.logger.info('Stream cancelled (generator completed after abort)', {
          conversationId,
          messageId,
          requestId,
        });
        if (!alreadyCancelled) {
          this.eventEmitter.emit('stream:event', {
            event: createStreamCancelEvent(conversationId, messageId),
            timestamp: Date.now(),
          });
          this.updateMessage(conversationId, messageId, { status: 'cancelled' });
        }
        throw new DOMException('Aborted', 'AbortError');
      } else {
        // Build a response from accumulated content
        finalResponse = {
          id: `response-${Date.now()}`,
          model: request.model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: streamAccumulatedContent,
              },
              finishReason: 'stop',
            },
          ],
          usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
          finishReason: 'stop',
        };
      }
    }

    if (!finalResponse) {
      throw new Error('No response received from streaming provider');
    }

    return finalResponse;
  }

  private async executeNonStreamingProvider(
    provider: ModelProvider,
    request: ModelRequest,
    conversationId: ConversationId,
    messageId: MessageId,
    signal: AbortSignal,
    requestId: string
  ): Promise<ModelResponse> {
    this.updateMessage(conversationId, messageId, { status: 'streaming' });

    const resultPromise = provider.execute(request, signal);
    const timeoutPromise = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new DOMException('Timeout', 'AbortError')), 30000)
    );

    try {
      const result = await Promise.race([resultPromise, timeoutPromise]);

      // Validate request is still active before processing result
      if (!this.activeRequests.has(requestId)) {
        this.logger.debug('Ignoring result from cancelled/superseded request', {
          conversationId,
          requestId,
        });
        throw new DOMException('Aborted', 'AbortError');
      }

      if (signal.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      // Don't overwrite cancelled status with completion
      const currentMessage = this.getMessage(conversationId, messageId);
      if (currentMessage?.status === 'cancelled') {
        this.logger.debug('Ignoring late non-streaming completion - message already cancelled', {
          conversationId,
          messageId,
        });
        throw new DOMException('Aborted', 'AbortError');
      }

      return result;
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        throw error;
      }
      // Don't overwrite cancelled status with error
      const currentMessage = this.getMessage(conversationId, messageId);
      if (currentMessage?.status === 'cancelled') {
        this.logger.debug('Ignoring late non-streaming error - message already cancelled', {
          conversationId,
          messageId,
        });
        throw new DOMException('Aborted', 'AbortError');
      }
      throw error;
    }
  }

  private async executeToolCalls(
    conversationId: ConversationId,
    messageId: MessageId,
    toolCalls: readonly ModelToolCall[],
    signal: AbortSignal,
    requestId: string,
    sharedTurn?: ToolExecutionTurn
  ): Promise<ReadonlyArray<{ toolCall: ModelToolCall; result: ToolExecutionResult }>> {
    if (!this.toolExecutionService) {
      this.logger.warn('Tool execution service not available, skipping tool execution');
      return toolCalls.map(toolCall => ({
        toolCall,
        result: {
          kind: 'failure' as const,
          error: createToolError(
            ToolErrorCode.TOOL_EXECUTION_FAILED,
            'Tool execution service not configured',
            {
              toolName: toolCall.name,
              retryable: false,
            }
          ),
          truncated: false,
          executionMs: 0,
        },
      }));
    }

    // Validate tool calls
    const validCalls: ToolCall[] = [];
    const results: Array<{ toolCall: ModelToolCall; result: ToolExecutionResult }> = [];
    const seenToolCallIds = new Set<string>();

    for (const toolCall of toolCalls) {
      // Validate tool call structure
      if (!toolCall.id || !toolCall.name) {
        results.push({
          toolCall,
          result: {
            kind: 'failure',
            error: createToolError(
              ToolErrorCode.TOOL_INVALID_ARGUMENTS,
              `Invalid tool call: missing id or name`,
              {
                toolName: toolCall.name ?? 'unknown',
                retryable: false,
              }
            ),
            truncated: false,
            executionMs: 0,
          },
        });
        continue;
      }

      // Check for duplicate tool call IDs
      if (seenToolCallIds.has(toolCall.id)) {
        results.push({
          toolCall,
          result: {
            kind: 'failure',
            error: createToolError(
              ToolErrorCode.TOOL_INVALID_ARGUMENTS,
              `Duplicate tool call ID: ${toolCall.id}`,
              {
                toolName: toolCall.name,
                retryable: false,
              }
            ),
            truncated: false,
            executionMs: 0,
          },
        });
        continue;
      }
      seenToolCallIds.add(toolCall.id);

      // Check if tool exists
      if (!this.toolRegistry?.has(toolCall.name)) {
        results.push({
          toolCall,
          result: {
            kind: 'failure',
            error: createToolError(
              ToolErrorCode.TOOL_NOT_FOUND,
              `Tool '${toolCall.name}' is not registered`,
              {
                toolName: toolCall.name,
                retryable: false,
              }
            ),
            truncated: false,
            executionMs: 0,
          },
        });
        continue;
      }

      validCalls.push({
        toolName: toolCall.name,
        input: toolCall.arguments,
      });
    }

    // Execute valid calls through ToolExecutionService
    if (validCalls.length > 0) {
      // Use shared turn if provided, otherwise create a new one (fallback for edge cases)
      const turn =
        sharedTurn ??
        this.toolExecutionService.createTurn({ id: `${requestId}-turn-${Date.now()}` });
      const shouldDisposeTurn = !sharedTurn; // Only dispose if we created it

      // Create execution context
      const context: ToolExecutionContext = {
        signal,
        workspaceId: this.workspaceId,
        workspaceFolder: undefined,
        logger: this.logger,
      };

      // Respect maxCallsPerBatch by splitting into batches
      const maxCallsPerBatch = this.toolExecutionService.getConfig().maxCallsPerBatch;
      const executionResults: ToolExecutionResult[] = [];

      try {
        for (let i = 0; i < validCalls.length; i += maxCallsPerBatch) {
          const batch = validCalls.slice(i, i + maxCallsPerBatch);
          try {
            const batchResults = await turn.submitBatch(batch, context);
            executionResults.push(...batchResults);
          } catch (error) {
            // Batch-level error (e.g., resource limit exceeded)
            for (const call of batch) {
              executionResults.push({
                kind: 'failure',
                error: createToolError(
                  ToolErrorCode.TOOL_EXECUTION_FAILED,
                  `Tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
                  {
                    toolName: call.toolName,
                    retryable: false,
                  }
                ),
                truncated: false,
                executionMs: 0,
              });
            }
          }

          // Check for cancellation between batches
          if (signal.aborted || this._isDisposed || !this.activeRequests.has(requestId)) {
            break;
          }
        }
      } finally {
        // Ensure the turn is disposed if we created it locally
        if (shouldDisposeTurn) {
          turn.dispose();
        }
      }

      // Map results back to tool calls
      let validIndex = 0;
      for (const toolCall of toolCalls) {
        const existingResult = results.find(r => r.toolCall.id === toolCall.id);
        if (existingResult) {
          continue; // Already has a validation error result
        }

        if (validIndex < executionResults.length) {
          results.push({
            toolCall,
            result: executionResults[validIndex]!,
          });
          validIndex++;
        } else {
          results.push({
            toolCall,
            result: {
              kind: 'failure',
              error: createToolError(
                ToolErrorCode.TOOL_EXECUTION_FAILED,
                `Tool '${toolCall.name}' execution returned no result`,
                {
                  toolName: toolCall.name,
                  retryable: false,
                }
              ),
              truncated: false,
              executionMs: 0,
            },
          });
        }
      }
    }

    // Ensure all tool calls have results (in order)
    const orderedResults = toolCalls.map(
      toolCall =>
        results.find(r => r.toolCall.id === toolCall.id) ?? {
          toolCall,
          result: {
            kind: 'failure' as const,
            error: createToolError(
              ToolErrorCode.TOOL_EXECUTION_FAILED,
              `Tool '${toolCall.name}' execution returned no result`,
              {
                toolName: toolCall.name,
                retryable: false,
              }
            ),
            truncated: false,
            executionMs: 0,
          },
        }
    );

    return orderedResults;
  }

  private appendToolResults(
    conversationId: ConversationId,
    toolResults: ReadonlyArray<{ toolCall: ModelToolCall; result: ToolExecutionResult }>
  ): void {
    for (const { toolCall, result } of toolResults) {
      let content: string;
      if (result.kind === 'success') {
        content = JSON.stringify(result.output);
      } else {
        content = JSON.stringify({
          error: {
            code: result.error.code,
            message: result.error.message,
          },
        });
      }

      const toolMessage = this.addMessage(conversationId, 'tool', content, 'completed', {
        toolCallId: toolCall.id,
        toolName: toolCall.name,
        executionMs: result.executionMs,
        truncated: result.truncated,
      });

      if (toolMessage) {
        this.logger.debug('Tool result appended', {
          conversationId,
          messageId: toolMessage.id,
          toolCallId: toolCall.id,
          toolName: toolCall.name,
          success: result.kind === 'success',
        });
      }
    }
  }

  private handleStreamError(
    conversationId: ConversationId,
    messageId: MessageId,
    error: {
      code: string;
      message: string;
      retryable: boolean;
      providerErrorCode?: string | undefined;
    }
  ): void {
    const errorEvent = createStreamErrorEvent(conversationId, messageId, error);

    this.updateMessage(conversationId, messageId, {
      status: 'failed',
      metadata: {
        error: errorEvent.error,
      },
    });

    this.eventEmitter.emit('stream:event', { event: errorEvent, timestamp: Date.now() });
    this.eventEmitter.emit('chat:error', {
      error: new EngineError(EngineErrorCode.INTERNAL_ERROR, error.message, {
        context: { ...errorEvent.error, conversationId, messageId },
      } as EngineErrorOptions),
      conversationId,
      messageId,
      timestamp: Date.now(),
    });
  }

  private buildModelMessages(
    conversationId: ConversationId,
    systemPrompt?: string
  ): readonly ModelMessage[] {
    const messages = this.getMessages(conversationId);
    const modelMessages: ModelMessage[] = [];

    if (systemPrompt) {
      modelMessages.push({ role: 'system', content: systemPrompt });
    }

    const recentMessages = messages.slice(-this.maxHistoryLength);
    for (const msg of recentMessages) {
      if (msg.role === 'user' || msg.role === 'assistant') {
        if (isMessageTerminal(msg) || msg.status === 'streaming') {
          const messageMetadata = msg.metadata ?? {};
          const modelMessage: ModelMessage = { role: msg.role, content: msg.content };
          // Include tool calls if present on assistant message
          if (msg.role === 'assistant' && messageMetadata['toolCalls']) {
            modelMessage.toolCalls = messageMetadata['toolCalls'] as ModelToolCall[];
          }
          modelMessages.push(modelMessage);
        }
      } else if (msg.role === 'tool') {
        // Tool result messages are always included (they are terminal by nature)
        const messageMetadata = msg.metadata ?? {};
        if (messageMetadata['toolCallId']) {
          modelMessages.push({
            role: 'tool',
            content: msg.content,
            toolCallId: messageMetadata['toolCallId'] as string,
          });
        }
      }
    }

    return modelMessages;
  }

  cancelActiveStream(conversationId: ConversationId): void {
    for (const [messageId, stream] of this.activeStreams.entries()) {
      if (stream.conversationId === conversationId) {
        stream.intentionallyCancelled = true;
        stream.controller.abort();
        this.activeStreams.delete(messageId);
        this.activeRequests.delete(stream.requestId);
        this.logger.info('Active stream cancelled', {
          conversationId,
          messageId,
          requestId: stream.requestId,
        });
        // Update message status to cancelled
        this.updateMessage(conversationId, messageId, { status: 'cancelled' });
        // Emit stream:cancel event
        this.eventEmitter.emit('stream:event', {
          event: createStreamCancelEvent(conversationId, messageId),
          timestamp: Date.now(),
        });
      }
    }
    // Clear any queued requests for this conversation
    this.clearRequestQueue(conversationId);
  }

  cancelMessage(messageId: MessageId): boolean {
    const stream = this.activeStreams.get(messageId);
    if (stream) {
      stream.intentionallyCancelled = true;
      stream.controller.abort();
      this.activeStreams.delete(messageId);
      this.activeRequests.delete(stream.requestId);
      this.logger.info('Message stream cancelled', { messageId, requestId: stream.requestId });
      // Emit stream:cancel event
      this.eventEmitter.emit('stream:event', {
        event: createStreamCancelEvent(stream.conversationId, messageId),
        timestamp: Date.now(),
      });
      this.updateMessage(stream.conversationId, messageId, { status: 'cancelled' });
      // If this was the primary request, process next in queue
      if (this.primaryRequestId.get(stream.conversationId) === stream.requestId) {
        this.primaryRequestId.delete(stream.conversationId);
        this.processNextRequest(stream.conversationId);
      }
      return true;
    }
    return false;
  }

  retryMessage(
    conversationId: ConversationId,
    messageId: MessageId
  ): Promise<MessageId | undefined> {
    const message = this.getMessage(conversationId, messageId);
    if (!message || message.role !== 'assistant') {
      return Promise.resolve(undefined);
    }

    if (message.status !== 'failed' && message.status !== 'cancelled') {
      return Promise.resolve(undefined);
    }

    this.updateMessage(conversationId, messageId, { status: 'pending', content: '' });

    const userMessages = this.getMessages(conversationId).filter(m => m.role === 'user');
    const lastUserMessage = userMessages[userMessages.length - 1];

    if (!lastUserMessage) {
      return Promise.resolve(undefined);
    }

    return this.sendMessage(conversationId, lastUserMessage.content);
  }

  on<T extends EventName>(
    eventName: T,
    listener: (payload: ChatServiceEvents[T]) => void | Promise<void>
  ) {
    return this.eventEmitter.on(eventName, listener);
  }

  off<T extends EventName>(
    eventName: T,
    listener: (payload: ChatServiceEvents[T]) => void | Promise<void>
  ) {
    return this.eventEmitter.off(eventName, listener);
  }

  private updateConversationTimestamp(conversationId: ConversationId): void {
    const conversation = this.conversations.get(conversationId);
    if (conversation) {
      const updated: Conversation = {
        ...conversation,
        updatedAt: Date.now(),
      };
      this.conversations.set(conversationId, updated);
    }
  }

  async dispose(): Promise<void> {
    this._isDisposed = true;
    const abortPromises: Array<Promise<void>> = [];
    const streamInfos: Array<{
      conversationId: ConversationId;
      messageId: MessageId;
      requestId: string;
      intentionallyCancelled: boolean;
    }> = [];
    // First, mark all streams as cancelled and update message status
    for (const stream of this.activeStreams.values()) {
      stream.intentionallyCancelled = true;
      // Update message status BEFORE aborting, so catch handlers see 'cancelled' status
      this.updateMessage(stream.conversationId, stream.messageId, { status: 'cancelled' });
      this.logger.info('Stream cancelled due to disposal', {
        conversationId: stream.conversationId,
        messageId: stream.messageId,
        requestId: stream.requestId,
      });
      streamInfos.push({
        conversationId: stream.conversationId,
        messageId: stream.messageId,
        requestId: stream.requestId,
        intentionallyCancelled: true,
      });
    }
    // Now abort all streams - this will trigger generators to throw
    for (const stream of this.activeStreams.values()) {
      stream.controller.abort();
      abortPromises.push(stream.promise.catch(() => {}));
    }
    // Reject all queued requests
    for (const queue of this.requestQueue.values()) {
      for (const req of queue) {
        req.reject(new EngineError(EngineErrorCode.INTERNAL_ERROR, 'ChatService disposed'));
      }
    }
    this.requestQueue.clear();
    this.eventEmitter.removeAllListeners();
    this.logger.info('ChatService disposed');
    // Wait for all cancelled streams to settle, but never block disposal indefinitely.
    // Streams that respond to abort settle within milliseconds; the timeout only bounds
    // disposal for streams that ignore cancellation. A timeout is not treated as proof
    // that an operation has settled.
    const timeoutMs = 1000;
    const timeoutPromise = new Promise<void>(resolve => setTimeout(resolve, timeoutMs));
    // Wait for all streams to settle, but with a timeout.
    // If timeout expires, we still wait for all streams to settle in the background
    // but don't block disposal indefinitely.
    // Wait for all streams to settle (their promises resolve/reject after cancellation),
    // but never block disposal indefinitely. A timeout is not treated as proof that an
    // operation has settled; it only bounds how long disposal waits.
    await Promise.race([Promise.all(abortPromises), timeoutPromise]);

    // Safely clear tracking for intentionally cancelled streams now that disposal has
    // requested cancellation and the streams have been given a chance to settle.
    for (const info of streamInfos) {
      this.activeStreams.delete(info.messageId);
      this.activeRequests.delete(info.requestId);
      this.primaryRequestId.delete(info.conversationId);
    }
  }
}

export function createChatService(options?: ChatServiceOptions): ChatService {
  return new ChatService(options);
}
