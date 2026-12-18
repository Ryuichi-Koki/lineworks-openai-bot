import { createHash, randomUUID } from "node:crypto";
import { answeredAt, deadlineOf, FOLLOWUP_MS, LEGACY_WINDOW_MS } from "../tax/consultationDeadline.ts";
import type { ReplyDraft } from "@/lib/openai/generateReplyDraft";

export type ApprovalStatus =
  | "pending"
  | "revision_requested"
  | "revising"
  | "sending"
  | "sent"
  | "rejected";

export type ApprovalRecord = ReplyDraft & {
  id: string;
  sourceEventId: string;
  lineUserId: string;
  customerMessage: string;
  lineRetryKey: string;
  status: ApprovalStatus;
  createdAt: string;
  updatedAt: string;
  reviewerUserId?: string;
  revision?: number;
  usageEventId?: string;
  responseType?: "clarification" | "final_answer";
};

export type RevisionSession = {
  approvalId: string;
  reviewerUserId: string;
  channelId: string;
  createdAt: string;
};

export type ConsultationStatus =
  | "waiting_reply"
  | "drafting"
  | "awaiting_send"
  | "sending"
  | "sent";

export type ConsultationRecord = {
  id: string;
  lineUserId: string;
  staffContext: string;
  status: ConsultationStatus;
  lastAnsweredAt?: string;
  followupUntil?: number;
  closedAt?: string;
  lastInboundId?: string;
  lineRetryKey: string;
  replyText?: string;
  reviewerUserId?: string;
  createdAt: string;
  updatedAt: string;
  replyBeforeDraft?: {
    status: "waiting_reply" | "sent";
    lineRetryKey: string;
    replyText?: string;
    reviewerUserId?: string;
    replyProtocol?: "versioned";
  };
  replyProtocol?: "versioned";
};

export type ConsultationReplySession = {
  consultationId: string;
  reviewerUserId: string;
  channelId: string;
  stage: "drafting" | "confirming";
  createdAt: string;
  replyKey?: string;
  confirmationKey?: string;
};

export type ConversationMessage = {
  role: "customer" | "assistant";
  text: string;
  createdAt: string;
};

export type ClientProfile = {
  clientName?: string;
  entityType?: "法人" | "個人";
  fiscalYearEndMonth?: number;
  consumptionTaxStatus?: "課税" | "免税" | "不明";
  consumptionTaxMethod?: "本則" | "簡易" | "不明";
  invoiceRegistrationStatus?: "登録" | "未登録" | "不明";
  blueReturnStatus?: "青色" | "白色" | "不明";
  capitalYen?: number;
  industry?: string;
  officerInformation?: string;
  payrollOfficeStatus?: string;
  withholdingSpecialDueDateStatus?: string;
  filedNotifications?: string[];
  pastConsultationSummary?: string;
  assignedTaxProfessional?: string;
  assignedStaff?: string;
  updatedAt?: string;
};

export type AuditEventType =
  | "draft_generated"
  | "draft_revised"
  | "reply_sent"
  | "reply_rejected"
  | "processing_failed";

export type AuditRecord = {
  approvalId: string;
  eventType: AuditEventType;
  recordedAt: string;
  redactedQuestion?: string;
  answer?: string;
  answerLevel?: string;
  confidence?: string;
  model?: string;
  promptVersion?: string;
  sources?: Array<{
    title: string;
    url: string;
    legalReference: string | null;
    retrievedAt: string | null;
    quote: string;
  }>;
  assumptions?: string[];
  referencedClientFields?: string[];
  reviewerUserIdHash?: string;
  errorName?: string;
};

type RedisResponse<T> = { result?: T; error?: string };

const KEY_PREFIX = "apexbrain:line-approval:";
const REVISION_SESSION_KEY_PREFIX = "apexbrain:revision-session:";
const CONVERSATION_KEY_PREFIX = "apexbrain:line-conversation:";
const CLIENT_KEY_PREFIX = "apexbrain:line-client:";
const AUDIT_KEY_PREFIX = "apexbrain:audit:";
const CONSULTATION_KEY_PREFIX = "apexbrain:consultation:";
const CONSULTATION_SESSION_KEY_PREFIX = "apexbrain:consultation-session:";
const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 14;
const REVISION_SESSION_TTL_SECONDS = 60 * 30;
const DEFAULT_CONVERSATION_TTL_SECONDS = 60 * 60 * 24 * 30;
const DEFAULT_CONVERSATION_MAX_MESSAGES = 20;
const AUDIT_TTL_SECONDS = 60 * 60 * 24 * 365 * 7;
const CONSULTATION_SESSION_TTL_SECONDS = 60 * 60;

declare global {
  var __lineApprovalMemoryStore: Map<string, ApprovalRecord> | undefined;
  var __lineRevisionSessionMemoryStore: Map<string, RevisionSession> | undefined;
  var __lineConversationMemoryStore: Map<string, ConversationMessage[]> | undefined;
  var __lineClientMemoryStore: Map<string, ClientProfile> | undefined;
  var __lineAuditMemoryStore: Map<string, AuditRecord[]> | undefined;
  var __lineConsultationMemoryStore: Map<string, ConsultationRecord> | undefined;
  var __lineConsultationSessionMemoryStore:
    | Map<string, ConsultationReplySession>
    | undefined;
}

const memoryStore = globalThis.__lineApprovalMemoryStore ?? new Map<string, ApprovalRecord>();
globalThis.__lineApprovalMemoryStore = memoryStore;
const revisionSessionMemoryStore =
  globalThis.__lineRevisionSessionMemoryStore ?? new Map<string, RevisionSession>();
globalThis.__lineRevisionSessionMemoryStore = revisionSessionMemoryStore;
const conversationMemoryStore =
  globalThis.__lineConversationMemoryStore ?? new Map<string, ConversationMessage[]>();
globalThis.__lineConversationMemoryStore = conversationMemoryStore;
const clientMemoryStore =
  globalThis.__lineClientMemoryStore ?? new Map<string, ClientProfile>();
globalThis.__lineClientMemoryStore = clientMemoryStore;
const auditMemoryStore =
  globalThis.__lineAuditMemoryStore ?? new Map<string, AuditRecord[]>();
globalThis.__lineAuditMemoryStore = auditMemoryStore;
const consultationMemoryStore =
  globalThis.__lineConsultationMemoryStore ?? new Map<string, ConsultationRecord>();
globalThis.__lineConsultationMemoryStore = consultationMemoryStore;
const consultationSessionMemoryStore =
  globalThis.__lineConsultationSessionMemoryStore ??
  new Map<string, ConsultationReplySession>();
globalThis.__lineConsultationSessionMemoryStore = consultationSessionMemoryStore;

function conversationKey(lineUserId: string): string {
  const userHash = createHash("sha256").update(lineUserId).digest("hex").slice(0, 32);
  return `${CONVERSATION_KEY_PREFIX}${userHash}`;
}

function clientKey(lineUserId: string): string {
  const userHash = createHash("sha256").update(lineUserId).digest("hex").slice(0, 32);
  return `${CLIENT_KEY_PREFIX}${userHash}`;
}

function reviewerHash(reviewerUserId: string | undefined): string | undefined {
  return reviewerUserId
    ? createHash("sha256").update(reviewerUserId).digest("hex").slice(0, 16)
    : undefined;
}

function positiveInteger(value: string | undefined, fallback: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

function conversationMaxMessages(): number {
  return positiveInteger(
    process.env.CONVERSATION_HISTORY_MAX_MESSAGES,
    DEFAULT_CONVERSATION_MAX_MESSAGES,
    50,
  );
}

function conversationTtlSeconds(): number {
  return positiveInteger(
    process.env.CONVERSATION_HISTORY_TTL_SECONDS,
    DEFAULT_CONVERSATION_TTL_SECONDS,
    60 * 60 * 24 * 90,
  );
}

function revisionSessionKey(channelId: string, reviewerUserId: string): string {
  return `${REVISION_SESSION_KEY_PREFIX}${channelId}:${reviewerUserId}`;
}

function consultationSessionKey(channelId: string, reviewerUserId: string): string {
  return `${CONSULTATION_SESSION_KEY_PREFIX}${channelId}:${reviewerUserId}`;
}

function getRedisConfig(): { url: string; token: string } | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (Boolean(url) !== Boolean(token)) {
    throw new Error("Both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required");
  }
  if (!url || !token) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("Upstash Redis is required in production");
    }
    return null;
  }
  return { url: url.replace(/\/$/, ""), token };
}

async function redisCommand<T>(command: unknown[]): Promise<T> {
  const config = getRedisConfig();
  if (!config) {
    throw new Error("Redis is not configured");
  }

  const response = await fetch(config.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const body = (await response.json()) as RedisResponse<T>;
  if (!response.ok || body.error) {
    throw new Error(`Upstash Redis command failed: ${body.error || response.status}`);
  }
  return body.result as T;
}

export async function createApproval(record: ApprovalRecord): Promise<boolean> {
  if (!getRedisConfig()) {
    if (memoryStore.has(record.id)) {
      return false;
    }
    memoryStore.set(record.id, record);
    return true;
  }

  const result = await redisCommand<string | null>([
    "SET",
    `${KEY_PREFIX}${record.id}`,
    JSON.stringify(record),
    "EX",
    String(Number(process.env.APPROVAL_TTL_SECONDS) || DEFAULT_TTL_SECONDS),
    "NX",
  ]);
  return result === "OK";
}

export async function getApproval(id: string): Promise<ApprovalRecord | null> {
  if (!getRedisConfig()) {
    return memoryStore.get(id) ?? null;
  }

  const value = await redisCommand<string | null>(["GET", `${KEY_PREFIX}${id}`]);
  return value ? (JSON.parse(value) as ApprovalRecord) : null;
}

export async function getConversationHistory(lineUserId: string): Promise<ConversationMessage[]> {
  const key = conversationKey(lineUserId);
  if (!getRedisConfig()) {
    return (conversationMemoryStore.get(key) ?? []).slice(-conversationMaxMessages());
  }

  const values = await redisCommand<string[]>(["LRANGE", key, "0", "-1"]);
  return values.flatMap((value) => {
    try {
      const message = JSON.parse(value) as Partial<ConversationMessage>;
      return (message.role === "customer" || message.role === "assistant") &&
        typeof message.text === "string" &&
        typeof message.createdAt === "string"
        ? [message as ConversationMessage]
        : [];
    } catch {
      return [];
    }
  });
}

export async function appendConversationMessage(
  lineUserId: string,
  message: ConversationMessage,
): Promise<void> {
  const key = conversationKey(lineUserId);
  const maxMessages = conversationMaxMessages();
  if (!getRedisConfig()) {
    const messages = [...(conversationMemoryStore.get(key) ?? []), message].slice(-maxMessages);
    conversationMemoryStore.set(key, messages);
    return;
  }

  const script = [
    "redis.call('RPUSH', KEYS[1], ARGV[1])",
    "redis.call('LTRIM', KEYS[1], -tonumber(ARGV[2]), -1)",
    "redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))",
    "return 1",
  ].join("\n");
  await redisCommand<number>([
    "EVAL",
    script,
    "1",
    key,
    JSON.stringify(message),
    String(maxMessages),
    String(conversationTtlSeconds()),
  ]);
}

export async function getClientProfile(lineUserId: string): Promise<ClientProfile | null> {
  const key = clientKey(lineUserId);
  if (!getRedisConfig()) return clientMemoryStore.get(key) ?? null;
  const value = await redisCommand<string | null>(["GET", key]);
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as ClientProfile;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function appendAuditRecord(
  record: AuditRecord & { reviewerUserId?: string },
): Promise<void> {
  const key = `${AUDIT_KEY_PREFIX}${record.approvalId}`;
  const { reviewerUserId, ...safeRecord } = record;
  const stored: AuditRecord = {
    ...safeRecord,
    reviewerUserIdHash: reviewerHash(reviewerUserId),
  };
  if (!getRedisConfig()) {
    const records = [...(auditMemoryStore.get(key) ?? []), stored].slice(-100);
    auditMemoryStore.set(key, records);
    return;
  }
  const script = [
    "redis.call('RPUSH', KEYS[1], ARGV[1])",
    "redis.call('LTRIM', KEYS[1], -100, -1)",
    "redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2]))",
    "return 1",
  ].join("\n");
  await redisCommand<number>([
    "EVAL",
    script,
    "1",
    key,
    JSON.stringify(stored),
    String(AUDIT_TTL_SECONDS),
  ]);
}

export async function getAuditRecords(approvalId: string): Promise<AuditRecord[]> {
  const key = `${AUDIT_KEY_PREFIX}${approvalId}`;
  if (!getRedisConfig()) return auditMemoryStore.get(key) ?? [];
  const values = await redisCommand<string[]>(["LRANGE", key, "0", "-1"]);
  return values.flatMap((value) => {
    try {
      return [JSON.parse(value) as AuditRecord];
    } catch {
      return [];
    }
  });
}

export async function transitionApproval(
  id: string,
  expectedStatus: ApprovalStatus,
  nextStatus: ApprovalStatus,
  reviewerUserId: string,
): Promise<ApprovalRecord | null> {
  const updatedAt = new Date().toISOString();

  if (!getRedisConfig()) {
    const current = memoryStore.get(id);
    if (!current || current.status !== expectedStatus) {
      return null;
    }
    const updated = { ...current, status: nextStatus, reviewerUserId, updatedAt };
    memoryStore.set(id, updated);
    return updated;
  }

  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if item.status ~= ARGV[1] then return nil end",
    "item.status = ARGV[2]",
    "item.reviewerUserId = ARGV[3]",
    "item.updatedAt = ARGV[4]",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL",
    script,
    "1",
    `${KEY_PREFIX}${id}`,
    expectedStatus,
    nextStatus,
    reviewerUserId,
    updatedAt,
  ]);
  return value ? (JSON.parse(value) as ApprovalRecord) : null;
}

export async function updateApprovalDraft(
  id: string,
  expectedStatus: ApprovalStatus,
  draft: ReplyDraft,
  reviewerUserId: string,
): Promise<ApprovalRecord | null> {
  const updatedAt = new Date().toISOString();

  if (!getRedisConfig()) {
    const current = memoryStore.get(id);
    if (!current || current.status !== expectedStatus) return null;
    const updated: ApprovalRecord = {
      ...current,
      ...draft,
      revision: (current.revision ?? 0) + 1,
      status: "pending",
      reviewerUserId,
      updatedAt,
    };
    memoryStore.set(id, updated);
    return updated;
  }

  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if item.status ~= ARGV[1] then return nil end",
    "local draft = cjson.decode(ARGV[2])",
    "item.category = draft.category",
    "item.urgency = draft.urgency",
    "item.answerLevel = draft.answerLevel",
    "item.confidence = draft.confidence",
    "item.inferredIntent = draft.inferredIntent",
    "item.assumptions = draft.assumptions",
    "item.draftReply = draft.draftReply",
    "item.checkItems = draft.checkItems",
    "item.sources = draft.sources",
    "item.sourceVerification = draft.sourceVerification",
    "item.requiresTaxProfessionalReview = draft.requiresTaxProfessionalReview",
    "item.handoffSummary = draft.handoffSummary",
    "item.clientContextFieldsUsed = draft.clientContextFieldsUsed",
    "item.model = draft.model",
    "item.promptVersion = draft.promptVersion",
    "item.generatedAt = draft.generatedAt",
    "item.revision = (item.revision or 0) + 1",
    "item.status = 'pending'",
    "item.reviewerUserId = ARGV[3]",
    "item.updatedAt = ARGV[4]",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL",
    script,
    "1",
    `${KEY_PREFIX}${id}`,
    expectedStatus,
    JSON.stringify(draft),
    reviewerUserId,
    updatedAt,
  ]);
  return value ? (JSON.parse(value) as ApprovalRecord) : null;
}

export async function createRevisionSession(session: RevisionSession): Promise<boolean> {
  const key = revisionSessionKey(session.channelId, session.reviewerUserId);
  if (!getRedisConfig()) {
    if (revisionSessionMemoryStore.has(key)) return false;
    revisionSessionMemoryStore.set(key, session);
    return true;
  }
  const result = await redisCommand<string | null>([
    "SET",
    key,
    JSON.stringify(session),
    "EX",
    String(REVISION_SESSION_TTL_SECONDS),
    "NX",
  ]);
  return result === "OK";
}

export async function getRevisionSession(
  channelId: string,
  reviewerUserId: string,
): Promise<RevisionSession | null> {
  const key = revisionSessionKey(channelId, reviewerUserId);
  if (!getRedisConfig()) return revisionSessionMemoryStore.get(key) ?? null;
  const value = await redisCommand<string | null>(["GET", key]);
  return value ? (JSON.parse(value) as RevisionSession) : null;
}

export async function deleteRevisionSession(
  channelId: string,
  reviewerUserId: string,
  approvalId: string,
): Promise<boolean> {
  const key = revisionSessionKey(channelId, reviewerUserId);
  if (!getRedisConfig()) {
    const current = revisionSessionMemoryStore.get(key);
    if (!current || current.approvalId !== approvalId) return false;
    return revisionSessionMemoryStore.delete(key);
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return 0 end",
    "local item = cjson.decode(raw)",
    "if item.approvalId ~= ARGV[1] then return 0 end",
    "return redis.call('DEL', KEYS[1])",
  ].join("\n");
  return (await redisCommand<number>(["EVAL", script, "1", key, approvalId])) === 1;
}

export async function createConsultation(record: ConsultationRecord): Promise<boolean> {
  if (!getRedisConfig()) {
    if (consultationMemoryStore.has(record.id)) return false;
    consultationMemoryStore.set(record.id, record);
    return true;
  }
  const result = await redisCommand<string | null>([
    "SET",
    `${CONSULTATION_KEY_PREFIX}${record.id}`,
    JSON.stringify(record),
    "EX",
    String(Math.max(DEFAULT_TTL_SECONDS, Number(process.env.APPROVAL_TTL_SECONDS) || 0)),
    "NX",
  ]);
  return result === "OK";
}

export async function getConsultation(id: string): Promise<ConsultationRecord | null> {
  if (!getRedisConfig()) return consultationMemoryStore.get(id) ?? null;
  const value = await redisCommand<string | null>([
    "GET",
    `${CONSULTATION_KEY_PREFIX}${id}`,
  ]);
  return value ? (JSON.parse(value) as ConsultationRecord) : null;
}

export async function deleteConsultation(id: string): Promise<boolean> {
  if (!getRedisConfig()) return consultationMemoryStore.delete(id);
  return (
    (await redisCommand<number>(["DEL", `${CONSULTATION_KEY_PREFIX}${id}`])) === 1
  );
}

export async function transitionConsultation(
  id: string,
  expectedStatus: ConsultationStatus,
  nextStatus: ConsultationStatus,
  reviewerUserId: string,
  replyText?: string,
  expectedLineRetryKey?: string,
): Promise<ConsultationRecord | null> {
  const updatedAt = new Date().toISOString();
  if (!getRedisConfig()) {
    const current = consultationMemoryStore.get(id);
    if (!current || current.status !== expectedStatus) return null;
    if (
      expectedLineRetryKey !== undefined &&
      (current.lineRetryKey !== expectedLineRetryKey || current.reviewerUserId !== reviewerUserId)
    ) return null;
    const updated: ConsultationRecord = {
      ...current,
      status: nextStatus,
      reviewerUserId,
      updatedAt,
      ...(replyText === undefined ? {} : { replyText }),
    };
    consultationMemoryStore.set(id, updated);
    return updated;
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if item.status ~= ARGV[1] then return nil end",
    "if ARGV[6] ~= '' and (item.lineRetryKey ~= ARGV[6] or item.reviewerUserId ~= ARGV[3]) then return nil end",
    "item.status = ARGV[2]",
    "item.reviewerUserId = ARGV[3]",
    "item.updatedAt = ARGV[4]",
    "if ARGV[5] ~= '' then item.replyText = ARGV[5] end",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL",
    script,
    "1",
    `${CONSULTATION_KEY_PREFIX}${id}`,
    expectedStatus,
    nextStatus,
    reviewerUserId,
    updatedAt,
    replyText ?? "",
    expectedLineRetryKey ?? "",
  ]);
  return value ? (JSON.parse(value) as ConsultationRecord) : null;
}

export async function beginConsultationReply(
  id: string,
  expectedStatus: "waiting_reply" | "sent",
  reviewerUserId: string,
): Promise<ConsultationRecord | null> {
  const lineRetryKey = randomUUID();
  const updatedAt = new Date().toISOString();
  if (!getRedisConfig()) {
    const current = consultationMemoryStore.get(id);
    if (!current || current.closedAt || current.status !== expectedStatus) return null;
    const updated: ConsultationRecord = {
      ...current,
      lastAnsweredAt: current.lastAnsweredAt ?? (expectedStatus === "sent" ? current.updatedAt : undefined),
      replyBeforeDraft: {
        status: expectedStatus,
        lineRetryKey: current.lineRetryKey,
        replyText: current.replyText,
        reviewerUserId: current.reviewerUserId,
        replyProtocol: current.replyProtocol,
      },
      status: "drafting",
      replyProtocol: "versioned",
      lineRetryKey,
      reviewerUserId,
      updatedAt,
    };
    delete updated.replyText;
    consultationMemoryStore.set(id, updated);
    return updated;
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if item.status ~= ARGV[1] then return nil end",
    "if item.closedAt then return nil end",
    "if item.status == 'sent' then item.lastAnsweredAt = item.lastAnsweredAt or item.updatedAt end",
    "item.replyBeforeDraft = {status=item.status, lineRetryKey=item.lineRetryKey, replyText=item.replyText, reviewerUserId=item.reviewerUserId, replyProtocol=item.replyProtocol}",
    "item.status = 'drafting'",
    "item.replyProtocol = 'versioned'",
    "item.replyText = nil",
    "item.lineRetryKey = ARGV[2]",
    "item.reviewerUserId = ARGV[3]",
    "item.updatedAt = ARGV[4]",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL", script, "1", `${CONSULTATION_KEY_PREFIX}${id}`,
    expectedStatus, lineRetryKey, reviewerUserId, updatedAt,
  ]);
  return value ? (JSON.parse(value) as ConsultationRecord) : null;
}

export async function cancelConsultationReply(
  id: string,
  reviewerUserId: string,
  lineRetryKey: string,
): Promise<ConsultationRecord | null> {
  const updatedAt = new Date().toISOString();
  if (!getRedisConfig()) {
    const current = consultationMemoryStore.get(id);
    if (
      !current || !["drafting", "awaiting_send"].includes(current.status) ||
      current.lineRetryKey !== lineRetryKey || current.reviewerUserId !== reviewerUserId
    ) return null;
    const previous = current.replyBeforeDraft;
    const updated: ConsultationRecord = {
      ...current,
      status: previous?.status ?? "waiting_reply",
      lineRetryKey: previous?.lineRetryKey ?? current.lineRetryKey,
      updatedAt,
    };
    if (previous?.replyText !== undefined) updated.replyText = previous.replyText;
    else delete updated.replyText;
    if (previous?.reviewerUserId !== undefined) updated.reviewerUserId = previous.reviewerUserId;
    else delete updated.reviewerUserId;
    if (previous?.replyProtocol !== undefined) updated.replyProtocol = previous.replyProtocol;
    else delete updated.replyProtocol;
    delete updated.replyBeforeDraft;
    consultationMemoryStore.set(id, updated);
    return updated;
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if (item.status ~= 'drafting' and item.status ~= 'awaiting_send') or item.lineRetryKey ~= ARGV[1] or item.reviewerUserId ~= ARGV[2] then return nil end",
    "local previous = item.replyBeforeDraft",
    "item.status = previous and previous.status or 'waiting_reply'",
    "if previous then item.lineRetryKey = previous.lineRetryKey end",
    "item.replyText = previous and previous.replyText or nil",
    "item.reviewerUserId = previous and previous.reviewerUserId or nil",
    "item.replyProtocol = previous and previous.replyProtocol or nil",
    "item.replyBeforeDraft = nil",
    "item.updatedAt = ARGV[3]",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL", script, "1", `${CONSULTATION_KEY_PREFIX}${id}`,
    lineRetryKey, reviewerUserId, updatedAt,
  ]);
  return value ? (JSON.parse(value) as ConsultationRecord) : null;
}

/** Save the send outcome, conversation and audit together, once per reply key. */
export async function completeConsultationReply(
  id: string,
  reviewerUserId: string,
  lineRetryKey: string,
  sentReply: string,
): Promise<ConsultationRecord | null> {
  const current = await getConsultation(id);
  if (
    !current || current.lineRetryKey !== lineRetryKey || current.reviewerUserId !== reviewerUserId ||
    !["sending", "sent"].includes(current.status)
  ) return null;
  if (current.status === "sent") return current;
  // Use exactly the same instant that was rendered in the LINE message.
  const now = current.updatedAt;
  const expires = Date.parse(now) + FOLLOWUP_MS;
  const notice = noticeKey("end", id, now);
  const audit: AuditRecord = {
    approvalId: id,
    eventType: "reply_sent",
    recordedAt: now,
    answer: sentReply,
    reviewerUserIdHash: reviewerHash(reviewerUserId),
  };
  const message: ConversationMessage = { role: "assistant", text: sentReply, createdAt: now };
  if (!getRedisConfig()) {
    const latest = consultationMemoryStore.get(id);
    if (!latest || latest.status !== "sending" || latest.lineRetryKey !== lineRetryKey) return null;
    const updated: ConsultationRecord = { ...latest, status: "sent", updatedAt: now, lastAnsweredAt: now, followupUntil: expires, replyProtocol: "versioned" };
    delete updated.replyBeforeDraft;
    consultationMemoryStore.set(id, updated);
    memoryNotices.set(notice, expires);
    await appendConversationMessage(updated.lineUserId, message);
    await appendAuditRecord({ ...audit, reviewerUserId });
    return updated;
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return nil end",
    "local item = cjson.decode(raw)",
    "if item.lineRetryKey ~= ARGV[1] or item.reviewerUserId ~= ARGV[2] then return nil end",
    "if item.status == 'sent' then return raw end",
    "if item.status ~= 'sending' then return nil end",
    "redis.call('RPUSH', KEYS[2], ARGV[4])",
    "redis.call('LTRIM', KEYS[2], -tonumber(ARGV[6]), -1)",
    "redis.call('EXPIRE', KEYS[2], tonumber(ARGV[7]))",
    "redis.call('RPUSH', KEYS[3], ARGV[5])",
    "redis.call('LTRIM', KEYS[3], -100, -1)",
    "redis.call('EXPIRE', KEYS[3], tonumber(ARGV[8]))",
    "item.status = 'sent'",
    "item.lastAnsweredAt = ARGV[3]",
    "item.followupUntil = tonumber(ARGV[9])",
    "item.replyProtocol = 'versioned'",
    "item.replyBeforeDraft = nil",
    "item.updatedAt = ARGV[3]",
    "local encoded = cjson.encode(item)",
    "redis.call('SET', KEYS[1], encoded, 'KEEPTTL')",
    "if redis.call('TTL', KEYS[1]) < 345600 then redis.call('EXPIRE', KEYS[1], 345600) end",
    "redis.call('ZADD', KEYS[4], ARGV[9], ARGV[10])",
    "return encoded",
  ].join("\n");
  const value = await redisCommand<string | null>([
    "EVAL", script, "4", `${CONSULTATION_KEY_PREFIX}${id}`,
    conversationKey(current.lineUserId), `${AUDIT_KEY_PREFIX}${id}`, noticeQueue,
    lineRetryKey, reviewerUserId, now, JSON.stringify(message), JSON.stringify(audit),
    String(conversationMaxMessages()), String(conversationTtlSeconds()), String(AUDIT_TTL_SECONDS),
    String(expires), notice,
  ]);
  return value ? (JSON.parse(value) as ConsultationRecord) : null;
}

// Members identify a reply, not just a case. The worker always rechecks
// the most recent answer before pushing. Scores are due times or retry leases.
const noticeQueue = "apexbrain:consultation-notices";
const noticeResult = "apexbrain:consultation-notice-result:";
const memoryNotices = new Map<string, number>();
const noticeKey = (kind: "guide" | "end", id: string, answer: string) => [kind, id, answer].join("|");

// Explicit, one-time migration for selected existing recipients only. No
// answer, conversation, billing or customer deadline is changed by this.
export async function scheduleExistingDeadline(record: ConsultationRecord) {
  const answer = answeredAt(record);
  const deadline = deadlineOf(record);
  if (!answer || !deadline || deadline <= Date.now() || record.closedAt ||
      record.status !== "sent" || record.followupUntil != null) throw new Error("Not an open legacy answer");
  const guide = noticeKey("guide", record.id, answer);
  const end = noticeKey("end", record.id, answer);
  if (!getRedisConfig()) {
    memoryNotices.set(guide, Date.now());
    memoryNotices.set(end, deadline);
    return;
  }
  await redisCommand(["EVAL", `
    local rec = cjson.decode(redis.call('GET',KEYS[1]))
    if rec.status ~= 'sent' or rec.closedAt or rec.followupUntil or rec.lineUserId ~= ARGV[1]
      or (rec.lastAnsweredAt or rec.updatedAt) ~= ARGV[2] then return redis.error_reply('Stale answer') end
    if redis.call('EXISTS',KEYS[3]) == 1 then return 0 end
    return redis.call('ZADD',KEYS[2],'NX',ARGV[3],ARGV[4],ARGV[5],ARGV[6])`,
    "3", CONSULTATION_KEY_PREFIX + record.id, noticeQueue, noticeResult + guide,
    record.lineUserId, answer, String(Date.now()), guide, String(deadline), end]);
}

export async function claimNotices(now: number) {
  const lease = now + 300_000;
  if (!getRedisConfig()) {
    const keys = [...memoryNotices].filter(([, due]) => due <= now).map(([key]) => key);
    for (const key of keys) memoryNotices.set(key, lease);
    return keys;
  }
  return redisCommand<string[]>(["EVAL", `
    local due = redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,30)
    for _,key in ipairs(due) do redis.call('ZADD',KEYS[1],ARGV[2],key) end
    return due`, "1", noticeQueue, String(now), String(lease)]);
}

export async function finishNotice(key: string, result: "sent" | "skipped") {
  if (!getRedisConfig()) {
    memoryNotices.delete(key);
    return;
  }
  await redisCommand(["EVAL", `
    redis.call('SET',KEYS[2],ARGV[2],'EX',ARGV[3])
    return redis.call('ZREM',KEYS[1],ARGV[1])`, "2", noticeQueue, noticeResult + key,
    key, result + "|" + new Date().toISOString(), String(DEFAULT_TTL_SECONDS)]);
}

// Compare against both the last answer and the latest customer message. An old
// button must never close a consultation after another message arrived.
export async function closeConsultation(id: string, answerKey: string, inboundId: string): Promise<boolean> {
  const now = new Date().toISOString();
  if (!getRedisConfig()) {
    const row = consultationMemoryStore.get(id);
    if (!row || row.closedAt || row.status !== "sent" || row.lineRetryKey !== answerKey ||
        (row.lastInboundId ?? "") !== inboundId) return false;
    consultationMemoryStore.set(id, { ...row, closedAt: now });
    const answered = answeredAt(row)!;
    if (deadlineOf(row)! > Date.now()) memoryNotices.set(noticeKey("end", id, answered), Date.now());
    return true;
  }
  const script = `
    local raw = redis.call('GET',KEYS[1])
    if not raw then return 0 end
    local row = cjson.decode(raw)
    if row.closedAt or row.status ~= 'sent' or row.lineRetryKey ~= ARGV[1]
       or (row.lastInboundId or '') ~= ARGV[2] then return 0 end
    row.closedAt = ARGV[3]
    redis.call('SET',KEYS[1],cjson.encode(row),'KEEPTTL')
    local answered = row.lastAnsweredAt or row.updatedAt
    if (row.followupUntil and row.followupUntil > tonumber(ARGV[5])) or (not row.followupUntil and answered > ARGV[4]) then
      redis.call('ZADD',KEYS[2],ARGV[5],'end|' .. row.id .. '|' .. answered)
    end
    return 1`;
  return await redisCommand<number>(["EVAL", script, "2", CONSULTATION_KEY_PREFIX + id, noticeQueue,
    answerKey, inboundId, now, new Date(Date.parse(now) - LEGACY_WINDOW_MS).toISOString(), String(Date.parse(now))]) === 1;
}

export type ConsultationInbound = {
  id: string;
  consultationId: string;
  text: string;
  createdAt: string;
  nextPart: number;
  historical?: boolean;
};

const inboundQueue = "apexbrain:consultation-inbound-queue";
const inboundPrefix = "apexbrain:consultation-inbound:";
const memoryInbound = new Map<string, ConsultationInbound | null>();

// Persist before contacting WORKS. The queue only contains redacted text and
// opaque IDs. A delivered marker prevents re-enqueuing a retried webhook.
export async function enqueueInbound(record: ConsultationRecord, job: ConsultationInbound) {
  const message: ConversationMessage = { role: "customer", text: job.text, createdAt: job.createdAt };
  if (!getRedisConfig()) {
    if (memoryInbound.has(job.id)) return false;
    const row = consultationMemoryStore.get(record.id);
    if (!row || row.lineUserId !== record.lineUserId) throw new Error("Invalid consultation");
    memoryInbound.set(job.id, job);
    consultationMemoryStore.set(row.id, { ...row, lastInboundId: job.id });
    await appendConversationMessage(record.lineUserId, message);
    return true;
  }
  const script = `
    if redis.call('EXISTS',KEYS[1]) == 1 then return 0 end
    local row = cjson.decode(redis.call('GET',KEYS[3]))
    if row.lineUserId ~= ARGV[5] then return redis.error_reply('Invalid consultation') end
    row.lastInboundId = ARGV[2]
    redis.call('SET',KEYS[3],cjson.encode(row),'KEEPTTL')
    redis.call('RPUSH',KEYS[4],ARGV[6])
    redis.call('LTRIM',KEYS[4],-tonumber(ARGV[7]),-1)
    redis.call('EXPIRE',KEYS[4],tonumber(ARGV[8]))
    redis.call('ZADD',KEYS[2],ARGV[3],ARGV[2])
    redis.call('SET',KEYS[1],ARGV[1],'EX',ARGV[4])
    return 1`;
  return await redisCommand<number>(["EVAL", script, "4", inboundPrefix + job.id, inboundQueue,
    CONSULTATION_KEY_PREFIX + record.id, conversationKey(record.lineUserId),
    JSON.stringify(job), job.id, String(Date.now() + 300_000), String(DEFAULT_TTL_SECONDS),
    record.lineUserId, JSON.stringify(message), String(conversationMaxMessages()), String(conversationTtlSeconds())]) === 1;
}

// Recovery is staff-only. It must not touch the original messages, answers,
// usage counters or the 72-hour clock.
export async function queueHistoricalInbound(job: ConsultationInbound) {
  if (!job.historical || !getRedisConfig()) throw new Error("Expected a stored historical message");
  return await redisCommand<number>(["EVAL", `
    if redis.call('EXISTS',KEYS[1]) == 1 then return 0 end
    redis.call('ZADD',KEYS[2],ARGV[1],ARGV[2])
    redis.call('SET',KEYS[1],ARGV[3],'EX',ARGV[4])
    return 1`, "2", inboundPrefix + job.id, inboundQueue, String(Date.now()), job.id,
    JSON.stringify(job), String(DEFAULT_TTL_SECONDS)]) === 1;
}

export async function saveInboundProgress(job: ConsultationInbound, done: boolean) {
  if (!getRedisConfig()) {
    memoryInbound.set(job.id, done ? null : job);
    return;
  }
  if (!done) {
    await redisCommand(["SET", inboundPrefix + job.id, JSON.stringify(job), "XX", "KEEPTTL"]);
    return;
  }
  await redisCommand(["EVAL", `
    redis.call('SET',KEYS[1],'done','EX',ARGV[2])
    return redis.call('ZREM',KEYS[2],ARGV[1])`, "2", inboundPrefix + job.id, inboundQueue, job.id, String(DEFAULT_TTL_SECONDS)]);
}

export async function claimInboundRetries(): Promise<ConsultationInbound[]> {
  if (!getRedisConfig()) return [...memoryInbound.values()].filter((job): job is ConsultationInbound => Boolean(job));
  const now = Date.now();
  const values = await redisCommand<string[]>(["EVAL", `
    local result = {}
    for _,id in ipairs(redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,10)) do
      local raw = redis.call('GET',ARGV[3] .. id)
      if raw and raw ~= 'done' then
        redis.call('ZADD',KEYS[1],ARGV[2],id)
        table.insert(result,raw)
      else
        redis.call('ZREM',KEYS[1],id)
      end
    end
    return result`, "1", inboundQueue, String(now), String(now + 300_000), inboundPrefix]);
  return values.map(value => JSON.parse(value) as ConsultationInbound);
}

export async function createConsultationReplySession(
  session: ConsultationReplySession,
): Promise<boolean> {
  const key = consultationSessionKey(session.channelId, session.reviewerUserId);
  if (!getRedisConfig()) {
    if (consultationSessionMemoryStore.has(key)) return false;
    consultationSessionMemoryStore.set(key, session);
    return true;
  }
  const result = await redisCommand<string | null>([
    "SET",
    key,
    JSON.stringify(session),
    "EX",
    String(CONSULTATION_SESSION_TTL_SECONDS),
    "NX",
  ]);
  return result === "OK";
}

export async function getConsultationReplySession(
  channelId: string,
  reviewerUserId: string,
): Promise<ConsultationReplySession | null> {
  const key = consultationSessionKey(channelId, reviewerUserId);
  if (!getRedisConfig()) return consultationSessionMemoryStore.get(key) ?? null;
  const value = await redisCommand<string | null>(["GET", key]);
  return value ? (JSON.parse(value) as ConsultationReplySession) : null;
}

export async function updateConsultationReplySession(
  session: ConsultationReplySession,
): Promise<void> {
  const key = consultationSessionKey(session.channelId, session.reviewerUserId);
  if (!getRedisConfig()) {
    consultationSessionMemoryStore.set(key, session);
    return;
  }
  await redisCommand<string>([
    "SET",
    key,
    JSON.stringify(session),
    "EX",
    String(CONSULTATION_SESSION_TTL_SECONDS),
  ]);
}

export async function deleteConsultationReplySession(
  channelId: string,
  reviewerUserId: string,
  consultationId: string,
  expectedReplyKey?: string,
): Promise<boolean> {
  const key = consultationSessionKey(channelId, reviewerUserId);
  if (!getRedisConfig()) {
    const current = consultationSessionMemoryStore.get(key);
    if (!current || current.consultationId !== consultationId) return false;
    if (expectedReplyKey !== undefined && current.replyKey !== expectedReplyKey) return false;
    return consultationSessionMemoryStore.delete(key);
  }
  const script = [
    "local raw = redis.call('GET', KEYS[1])",
    "if not raw then return 0 end",
    "local item = cjson.decode(raw)",
    "if item.consultationId ~= ARGV[1] then return 0 end",
    "if ARGV[2] ~= '' and item.replyKey ~= ARGV[2] then return 0 end",
    "return redis.call('DEL', KEYS[1])",
  ].join("\n");
  return (
    (await redisCommand<number>([
      "EVAL",
      script,
      "1",
      key,
      consultationId,
      expectedReplyKey ?? "",
    ])) === 1
  );
}
