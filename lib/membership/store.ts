import postgres, { type Sql } from "postgres";
import type { PlanCode } from "./plans.ts";
import { freePeriod } from "./periods.ts";
import type {
  MembershipStatus,
  MembershipSync,
  TaxReviewDeliveryJob,
  TaxReviewPayment,
  TaxReviewRefundProjection,
  UsageReservation,
  UsageSummary,
  UsageType,
} from "./types.ts";

let client: Sql | null = null;

export function membershipBillingEnabled(): boolean {
  return process.env.MEMBERSHIP_BILLING_ENABLED?.toLowerCase() === "true";
}

function database(): Sql {
  if (client) return client;
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required when membership billing is enabled");
  }
  client = postgres(connectionString, {
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: process.env.DATABASE_SSL_MODE === "disable" ? false : "require",
    prepare: false,
  });
  return client;
}

function toIsoDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function toReservation(row: Record<string, unknown>): UsageReservation {
  return {
    allowed: Boolean(row.allowed),
    usageEventId: row.usage_event_id ? String(row.usage_event_id) : null,
    planCode: String(row.plan_code) as PlanCode,
    membershipStatus: String(row.membership_status) as MembershipStatus,
    usageLimit: Number(row.usage_limit),
    usedCount: Number(row.used_count),
    remainingCount: Number(row.remaining_count),
    periodStart: toIsoDate(row.period_start),
    periodEnd: toIsoDate(row.period_end),
  };
}

function toTaxReviewPayment(row: Record<string, unknown>): TaxReviewPayment {
  return {
    id: String(row.id),
    reviewRequestId: String(row.review_request_id),
    lineUserId: String(row.line_user_id),
    questionSummary: String(row.question_summary),
    priceCode: String(row.price_code) as TaxReviewPayment["priceCode"],
    amount: Number(row.amount),
    currency: "jpy",
    status: String(row.status) as TaxReviewPayment["status"],
    checkoutSessionId: row.stripe_checkout_session_id
      ? String(row.stripe_checkout_session_id)
      : null,
    checkoutUrl: row.checkout_url ? String(row.checkout_url) : null,
    checkoutExpiresAt: row.checkout_expires_at
      ? new Date(String(row.checkout_expires_at)).toISOString()
      : null,
  };
}

function optionalTimestamp(value: unknown): string | null {
  return value ? new Date(String(value)).toISOString() : null;
}

function toTaxReviewDeliveryJob(
  row: Record<string, unknown>,
): TaxReviewDeliveryJob {
  return {
    id: String(row.id),
    eventId: String(row.event_id),
    reviewRequestId: String(row.review_request_id),
    paymentId: row.payment_id ? String(row.payment_id) : null,
    usageEventId: row.usage_event_id ? String(row.usage_event_id) : null,
    lineUserId: String(row.line_user_id),
    questionSummary: String(row.question_summary),
    paymentStatus: row.payment_status
      ? (String(row.payment_status) as TaxReviewPayment["status"])
      : null,
    status: String(row.status) as TaxReviewDeliveryJob["status"],
    attemptCount: Number(row.attempt_count),
    staffSentAt: optionalTimestamp(row.staff_sent_at),
    customerSentAt: optionalTimestamp(row.customer_sent_at),
    conversationSavedAt: optionalTimestamp(row.conversation_saved_at),
  };
}

export async function ensureMembershipUser(
  lineUserId: string,
  displayName?: string | null,
): Promise<string | null> {
  const registration = await registerMembershipUser(lineUserId, displayName);
  return registration.displayName;
}

export async function registerMembershipUser(
  lineUserId: string,
  displayName?: string | null,
): Promise<{ displayName: string | null; isNew: boolean }> {
  const sql = database();
  const period = freePeriod();
  return sql.begin(async (transaction) => {
    const inserted = await transaction`
      insert into users (
        line_user_id, display_name, plan_code, membership_provider,
        membership_status, current_period_start, current_period_end
      ) values (
        ${lineUserId}, ${displayName ?? null}, 'free', 'line_membership',
        'free', ${period.start}, ${period.end}
      )
      on conflict (line_user_id) do nothing
      returning id
    `;
    if (!inserted[0]) {
      await transaction`
        update users set
          display_name = coalesce(${displayName ?? null}, display_name),
          updated_at = now()
        where line_user_id = ${lineUserId}
      `;
    }
    const rows = await transaction`
      select display_name from users where line_user_id = ${lineUserId}
    `;
    return {
      displayName: rows[0]?.display_name
        ? String(rows[0].display_name)
        : null,
      isNew: Boolean(inserted[0]),
    };
  });
}

export async function updateMembershipDisplayName(
  lineUserId: string,
  displayName: string,
): Promise<void> {
  const sql = database();
  await sql`
    update users set display_name = ${displayName.slice(0, 200)}, updated_at = now()
    where line_user_id = ${lineUserId}
  `;
}

export async function hasPolicyAcceptance(
  lineUserId: string,
  policyVersion: string,
): Promise<boolean> {
  const sql = database();
  const rows = await sql`
    select 1
    from policy_acceptances
    where line_user_id = ${lineUserId}
      and policy_version = ${policyVersion}
      and terms_accepted = true
      and privacy_accepted = true
      and foreign_transfer_accepted = true
    limit 1
  `;
  return Boolean(rows[0]);
}

export async function recordPolicyAcceptance(input: {
  lineUserId: string;
  policyVersion: string;
  idempotencyKey: string;
  source?: "line_postback" | "admin_import";
}): Promise<void> {
  const sql = database();
  await sql`
    insert into policy_acceptances (
      line_user_id,
      policy_version,
      terms_accepted,
      privacy_accepted,
      foreign_transfer_accepted,
      source,
      idempotency_key
    ) values (
      ${input.lineUserId},
      ${input.policyVersion},
      true,
      true,
      true,
      ${input.source ?? "line_postback"},
      ${input.idempotencyKey}
    )
    on conflict do nothing
  `;
}

export async function reserveUsage(input: {
  lineUserId: string;
  usageType: UsageType;
  idempotencyKey: string;
  conversationId?: string | null;
  reviewRequestId?: string | null;
}): Promise<UsageReservation> {
  const sql = database();
  const rows = await sql`
    select * from reserve_usage(
      ${input.lineUserId},
      ${input.usageType},
      ${input.idempotencyKey},
      ${input.conversationId ?? null},
      ${input.reviewRequestId ?? null}
    )
  `;
  if (!rows[0]) throw new Error("Usage reservation returned no result");
  return toReservation(rows[0]);
}

export async function consumeUsage(usageEventId: string): Promise<boolean> {
  const sql = database();
  const rows = await sql`select transition_usage(${usageEventId}, 'consumed') as changed`;
  return Boolean(rows[0]?.changed);
}

export async function cancelUsage(usageEventId: string): Promise<boolean> {
  const sql = database();
  const rows = await sql`select transition_usage(${usageEventId}, 'canceled') as changed`;
  return Boolean(rows[0]?.changed);
}

/**
 * 予約のまま取り残された ai_answer の利用イベントを取り消す。
 *
 * LINE Webhookは回答生成（OpenAIを最大4回）を同期実行するため、
 * 関数タイムアウト・デプロイ・クラッシュで 'reserved' が残りうる。
 * 集計側（reserve_usage / getUsageSummary）でも同じ時間で除外しているので、
 * このバッチが遅延・停止しても利用者が枠を失うことはない。
 * ここでは台帳の状態を実態へ合わせるために回収する。
 *
 * tax_review は配送キューの再試行（最大8回・指数バックオフ）で
 * 数時間 'reserved' のまま正当に残るため、対象にしない。
 */
export async function expireStaleUsageReservations(
  olderThanMinutes = 30,
): Promise<number> {
  const sql = database();
  const minutes = Math.max(30, Math.trunc(olderThanMinutes));
  const rows = await sql`
    update usage_events
    set status = 'canceled', canceled_at = now()
    where status = 'reserved'
      and usage_type = 'ai_answer'
      and created_at <= now() - (${minutes}::text || ' minutes')::interval
    returning id
  `;
  return rows.length;
}

export async function getUsageSummary(lineUserId: string): Promise<UsageSummary> {
  const sql = database();
  await ensureMembershipUser(lineUserId);
  const rows = await sql`
    select
      u.line_user_id, u.display_name, u.plan_code, u.membership_status,
      u.membership_provider, u.membership_plan_id,
      u.current_period_start, u.current_period_end, u.last_used_at,
      u.payment_failed_at,
      p.ai_limit, p.tax_review_limit,
      count(e.id) filter (
        where e.usage_type = 'ai_answer' and e.status = 'consumed'
      )::integer as ai_used,
      count(e.id) filter (
        where e.usage_type = 'tax_review' and e.status = 'consumed'
      )::integer as tax_review_used
      -- 予約のまま取り残された ai_answer は上限へ算入しない。
      -- 算入したままだと、関数タイムアウトのたびに月間枠が永久に1件減る。
      -- 判定は reserve_usage（migration 008）と同じ30分。
      ,count(e.id) filter (
        where e.usage_type = 'ai_answer'
          and (
            e.status = 'consumed'
            or (
              e.status = 'reserved'
              and e.created_at > now() - interval '30 minutes'
            )
          )
      )::integer as ai_active
      -- tax_review は配送キューの再試行で数時間 'reserved' が続きうるため対象外。
      ,count(e.id) filter (
        where e.usage_type = 'tax_review' and e.status in ('reserved','consumed')
      )::integer as tax_review_active
    from users u
    join plans p on p.plan_code = u.plan_code
    left join usage_events e on e.user_id = u.id
      and e.billing_period_start = u.current_period_start
      and e.billing_period_end = u.current_period_end
    where u.line_user_id = ${lineUserId}
    group by u.id, p.ai_limit, p.tax_review_limit
  `;
  const row = rows[0];
  if (!row) throw new Error("Membership user not found");
  const aiUsed = Number(row.ai_used);
  const reviewUsed = Number(row.tax_review_used);
  const aiActive = Number(row.ai_active);
  const reviewActive = Number(row.tax_review_active);
  return {
    lineUserId: String(row.line_user_id),
    displayName: row.display_name ? String(row.display_name) : null,
    planCode: String(row.plan_code) as PlanCode,
    membershipStatus: String(row.membership_status) as MembershipStatus,
    membershipProvider: String(row.membership_provider),
    membershipPlanId: row.membership_plan_id ? String(row.membership_plan_id) : null,
    periodStart: toIsoDate(row.current_period_start),
    periodEnd: toIsoDate(row.current_period_end),
    aiUsed,
    aiRemaining: Math.max(Number(row.ai_limit) - aiActive, 0),
    taxReviewUsed: reviewUsed,
    taxReviewRemaining: Math.max(Number(row.tax_review_limit) - reviewActive, 0),
    lastUsedAt: row.last_used_at ? new Date(String(row.last_used_at)).toISOString() : null,
    paymentFailed: Boolean(row.payment_failed_at),
  };
}

export async function beginWebhookEvent(input: {
  provider: "line" | "stripe";
  eventId: string;
  eventType: string;
  payloadHash: string;
}): Promise<boolean> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const inserted = await transaction`
      insert into webhook_events (
        provider, event_id, event_type, payload_hash, processing_status
      ) values (
        ${input.provider}, ${input.eventId}, ${input.eventType},
        ${input.payloadHash}, 'processing'
      )
      on conflict (provider, event_id) do nothing
      returning id
    `;
    if (inserted[0]) return true;
    const existing = await transaction`
      select processing_status, payload_hash, created_at
      from webhook_events
      where provider = ${input.provider} and event_id = ${input.eventId}
      for update
    `;
    if (existing[0]) {
      if (String(existing[0].payload_hash) !== input.payloadHash) {
        throw new Error("Webhook event ID was reused with a different payload");
      }
      const staleProcessing =
        existing[0].processing_status === "processing" &&
        Date.now() - new Date(String(existing[0].created_at)).getTime() >
          10 * 60 * 1000;
      if (existing[0].processing_status !== "failed" && !staleProcessing) return false;
      await transaction`
        update webhook_events set processing_status = 'processing',
          processing_result = null, processed_at = null
        where provider = ${input.provider} and event_id = ${input.eventId}
      `;
      return true;
    }
    return false;
  });
}

export async function finishWebhookEvent(
  provider: "line" | "stripe",
  eventId: string,
  status: "processed" | "failed" | "ignored",
  result: string,
): Promise<void> {
  const sql = database();
  await sql`
    update webhook_events set
      processing_status = ${status},
      processing_result = ${result.slice(0, 500)},
      processed_at = now()
    where provider = ${provider} and event_id = ${eventId}
  `;
}

export async function syncMembership(sync: MembershipSync): Promise<void> {
  const sql = database();
  await ensureMembershipUser(sync.lineUserId);
  await sql`
    update users set
      plan_code = ${sync.planCode},
      membership_provider = 'line_membership',
      membership_plan_id = ${sync.membershipPlanId},
      membership_status = ${sync.status},
      current_period_start = ${sync.periodStart},
      current_period_end = ${sync.periodEnd},
      payment_failed_at = null,
      updated_at = now()
    where line_user_id = ${sync.lineUserId}
      and not (
        membership_provider = 'stripe'
        and stripe_subscription_id is not null
        and membership_status in (
          'active', 'past_due', 'cancel_at_period_end', 'suspended'
        )
      )
  `;
}

export async function endMembership(lineUserId: string): Promise<void> {
  const sql = database();
  const period = freePeriod();
  await ensureMembershipUser(lineUserId);
  await sql`
    update users set
      plan_code = 'free',
      membership_status = 'free',
      membership_plan_id = null,
      current_period_start = ${period.start},
      current_period_end = ${period.end},
      updated_at = now()
    where line_user_id = ${lineUserId}
      and not (
        membership_provider = 'stripe'
        and stripe_subscription_id is not null
        and membership_status in (
          'active', 'past_due', 'cancel_at_period_end', 'suspended'
        )
      )
  `;
}

export async function createReviewDraft(input: {
  lineUserId: string;
  conversationId: string;
  summary: string;
}): Promise<string> {
  const sql = database();
  await ensureMembershipUser(input.lineUserId);
  const rows = await sql`
    insert into review_requests (user_id, conversation_id, question_summary, status)
    select id, ${input.conversationId}, ${input.summary.slice(0, 1200)}, 'draft'
    from users where line_user_id = ${input.lineUserId}
    returning id
  `;
  if (!rows[0]) throw new Error("Failed to create review request draft");
  return String(rows[0].id);
}

export async function submitReviewRequest(input: {
  lineUserId: string;
  reviewRequestId: string;
  idempotencyKey: string;
}): Promise<UsageReservation> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const requestRows = await transaction`
      select r.id, r.conversation_id, r.status
      from review_requests r
      join users u on u.id = r.user_id
      where r.id = ${input.reviewRequestId} and u.line_user_id = ${input.lineUserId}
      for update
    `;
    const request = requestRows[0];
    if (!request) throw new Error("Review request not found");
    if (request.status === "submitted" || request.status === "reserved") {
      const existing = await transaction`
        select
          true as allowed, e.id as usage_event_id, u.plan_code,
          u.membership_status, p.tax_review_limit as usage_limit,
          1 as used_count, greatest(p.tax_review_limit - 1, 0) as remaining_count,
          e.billing_period_start as period_start, e.billing_period_end as period_end
        from usage_events e
        join users u on u.id = e.user_id
        join plans p on p.plan_code = u.plan_code
        where e.review_request_id = ${input.reviewRequestId}
      `;
      if (!existing[0]) throw new Error("Submitted review request has no usage event");
      return toReservation(existing[0]);
    }
    const reservationRows = await transaction`
      select * from reserve_usage(
        ${input.lineUserId}, 'tax_review', ${input.idempotencyKey},
        ${String(request.conversation_id)}, ${input.reviewRequestId}
      )
    `;
    const reservation = toReservation(reservationRows[0]);
    if (!reservation.allowed || !reservation.usageEventId) return reservation;
    await transaction`
      update review_requests set status = 'reserved', updated_at = now()
      where id = ${input.reviewRequestId}
    `;
    return reservation;
  });
}

export async function completeReviewRequest(
  lineUserId: string,
  reviewRequestId: string,
  usageEventId: string,
): Promise<boolean> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      update review_requests r set status = 'submitted', submitted_at = now(), updated_at = now()
      from users u
      where r.id = ${reviewRequestId} and r.user_id = u.id
        and u.line_user_id = ${lineUserId} and r.status = 'reserved'
      returning r.id
    `;
    if (!rows[0]) return false;
    const changed = await transaction`
      select transition_usage(${usageEventId}, 'consumed') as changed
    `;
    return Boolean(changed[0]?.changed);
  });
}

export async function failReviewRequest(
  lineUserId: string,
  reviewRequestId: string,
  usageEventId: string,
): Promise<void> {
  const sql = database();
  await sql.begin(async (transaction) => {
    await transaction`
      update review_requests r set status = 'failed', updated_at = now()
      from users u
      where r.id = ${reviewRequestId} and r.user_id = u.id
        and u.line_user_id = ${lineUserId} and r.status = 'reserved'
    `;
    await transaction`select transition_usage(${usageEventId}, 'canceled')`;
  });
}

export async function cancelReviewRequest(
  lineUserId: string,
  reviewRequestId: string,
): Promise<boolean> {
  const sql = database();
  const rows = await sql`
    update review_requests r set status = 'canceled', canceled_at = now(), updated_at = now()
    from users u
    where r.id = ${reviewRequestId} and r.user_id = u.id
      and u.line_user_id = ${lineUserId}
      and r.status in ('draft','reserved')
    returning r.id
  `;
  return rows.length > 0;
}

export async function createOrGetTaxReviewPayment(input: {
  lineUserId: string;
  reviewRequestId: string;
  priceCode: TaxReviewPayment["priceCode"];
  amount: number;
}): Promise<TaxReviewPayment> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const requestRows = await transaction`
      select r.id, r.status, r.question_summary, u.id as user_id, u.line_user_id
      from review_requests r
      join users u on u.id = r.user_id
      where r.id = ${input.reviewRequestId}
        and u.line_user_id = ${input.lineUserId}
      for update
    `;
    const request = requestRows[0];
    if (!request) throw new Error("Review request not found");
    if (!["draft", "awaiting_payment"].includes(String(request.status))) {
      throw new Error("Review request is not available for payment");
    }

    await transaction`
      insert into tax_review_payments (
        review_request_id, user_id, price_code, amount, currency, status
      ) values (
        ${input.reviewRequestId}, ${String(request.user_id)},
        ${input.priceCode}, ${input.amount}, 'jpy', 'pending'
      )
      on conflict (review_request_id) do update set
        price_code = case
          when tax_review_payments.status = 'failed'
            or (
              tax_review_payments.status = 'pending'
              and (
                tax_review_payments.stripe_checkout_session_id is null
                or tax_review_payments.checkout_expires_at <= now()
              )
            )
            then excluded.price_code
          else tax_review_payments.price_code
        end,
        amount = case
          when tax_review_payments.status = 'failed'
            or (
              tax_review_payments.status = 'pending'
              and (
                tax_review_payments.stripe_checkout_session_id is null
                or tax_review_payments.checkout_expires_at <= now()
              )
            )
            then excluded.amount
          else tax_review_payments.amount
        end,
        status = case
          when tax_review_payments.status = 'failed' then 'pending'
          else tax_review_payments.status
        end,
        stripe_checkout_session_id = case
          when tax_review_payments.status = 'failed'
            or tax_review_payments.checkout_expires_at <= now() then null
          else tax_review_payments.stripe_checkout_session_id
        end,
        stripe_payment_intent_id = case
          when tax_review_payments.status = 'failed'
            or tax_review_payments.checkout_expires_at <= now() then null
          else tax_review_payments.stripe_payment_intent_id
        end,
        checkout_url = case
          when tax_review_payments.status = 'failed'
            or tax_review_payments.checkout_expires_at <= now() then null
          else tax_review_payments.checkout_url
        end,
        checkout_expires_at = case
          when tax_review_payments.status = 'failed'
            or tax_review_payments.checkout_expires_at <= now() then null
          else tax_review_payments.checkout_expires_at
        end,
        failed_at = case
          when tax_review_payments.status = 'failed' then null
          else tax_review_payments.failed_at
        end,
        updated_at = now()
    `;
    await transaction`
      update review_requests
      set status = 'awaiting_payment', updated_at = now()
      where id = ${input.reviewRequestId} and status = 'draft'
    `;
    const rows = await transaction`
      select p.*, u.line_user_id, r.question_summary
      from tax_review_payments p
      join users u on u.id = p.user_id
      join review_requests r on r.id = p.review_request_id
      where p.review_request_id = ${input.reviewRequestId}
    `;
    return toTaxReviewPayment(rows[0]);
  });
}

export async function attachTaxReviewCheckout(input: {
  paymentId: string;
  checkoutSessionId: string;
  checkoutUrl: string;
  checkoutExpiresAt: string;
}): Promise<void> {
  const sql = database();
  const rows = await sql`
    update tax_review_payments
    set stripe_checkout_session_id = ${input.checkoutSessionId},
      checkout_url = ${input.checkoutUrl},
      checkout_expires_at = ${input.checkoutExpiresAt},
      updated_at = now()
    where id = ${input.paymentId} and status = 'pending'
    returning id
  `;
  if (!rows[0]) throw new Error("Tax review payment is not pending");
}

export async function markTaxReviewPaymentPaid(input: {
  paymentId: string;
  lineUserId: string;
  reviewRequestId: string;
  checkoutSessionId: string;
  paymentIntentId: string | null;
  amount: number;
  currency: string;
}): Promise<TaxReviewPayment> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      select p.*, u.line_user_id, r.question_summary
      from tax_review_payments p
      join users u on u.id = p.user_id
      join review_requests r on r.id = p.review_request_id
      where p.id = ${input.paymentId}
      for update
    `;
    const payment = rows[0];
    if (!payment) throw new Error("Tax review payment not found");
    if (
      String(payment.line_user_id) !== input.lineUserId ||
      String(payment.review_request_id) !== input.reviewRequestId
    ) {
      throw new Error("Tax review payment identity does not match");
    }
    if (
      Number(payment.amount) !== input.amount ||
      String(payment.currency) !== input.currency.toLowerCase()
    ) {
      throw new Error("Stripe payment amount or currency does not match");
    }
    if (
      ["canceled", "partially_refunded", "refunded"].includes(
        String(payment.status),
      )
    ) {
      throw new Error(
        "Canceled or refunded tax review payment cannot be consumed",
      );
    }
    await transaction`
      update tax_review_payments
      set status = case when status = 'consumed' then status else 'paid' end,
        stripe_checkout_session_id = ${input.checkoutSessionId},
        stripe_payment_intent_id = coalesce(
          ${input.paymentIntentId},
          stripe_payment_intent_id
        ),
        paid_at = coalesce(paid_at, now()),
        updated_at = now()
      where id = ${input.paymentId}
    `;
    const updated = await transaction`
      select p.*, u.line_user_id, r.question_summary
      from tax_review_payments p
      join users u on u.id = p.user_id
      join review_requests r on r.id = p.review_request_id
      where p.id = ${input.paymentId}
    `;
    return toTaxReviewPayment(updated[0]);
  });
}

export async function completePaidTaxReview(paymentId: string): Promise<boolean> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      select p.id, p.status, p.review_request_id
      from tax_review_payments p
      where p.id = ${paymentId}
      for update
    `;
    const payment = rows[0];
    if (!payment) throw new Error("Tax review payment not found");
    if (String(payment.status) === "consumed") return false;
    if (String(payment.status) !== "paid") {
      throw new Error("Tax review payment is not paid");
    }
    await transaction`
      update review_requests
      set status = 'submitted', submitted_at = coalesce(submitted_at, now()),
        updated_at = now()
      where id = ${String(payment.review_request_id)}
        and status = 'awaiting_payment'
    `;
    await transaction`
      update tax_review_payments
      set status = 'consumed', consumed_at = now(), updated_at = now()
      where id = ${paymentId} and status = 'paid'
    `;
    return true;
  });
}

export async function markTaxReviewPaymentFailed(
  checkoutSessionId: string,
): Promise<TaxReviewPayment | null> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      update tax_review_payments p
      set status = 'failed', failed_at = now(), updated_at = now()
      from users u, review_requests r
      where p.stripe_checkout_session_id = ${checkoutSessionId}
        and p.status = 'pending'
        and u.id = p.user_id
        and r.id = p.review_request_id
      returning p.*, u.line_user_id, r.question_summary
    `;
    if (!rows[0]) return null;
    await transaction`
      update review_requests
      set status = 'draft', updated_at = now()
      where id = ${String(rows[0].review_request_id)}
        and status = 'awaiting_payment'
    `;
    return toTaxReviewPayment(rows[0]);
  });
}

export async function findCancelableTaxReviewCheckout(input: {
  lineUserId: string;
  reviewRequestId: string;
}): Promise<TaxReviewPayment | null> {
  const sql = database();
  const rows = await sql`
    select p.*, u.line_user_id, r.question_summary
    from tax_review_payments p
    join users u on u.id = p.user_id
    join review_requests r on r.id = p.review_request_id
    where p.review_request_id = ${input.reviewRequestId}
      and u.line_user_id = ${input.lineUserId}
      and p.status in ('pending', 'failed')
  `;
  return rows[0] ? toTaxReviewPayment(rows[0]) : null;
}

export async function cancelTaxReviewPayment(input: {
  lineUserId: string;
  reviewRequestId: string;
}): Promise<boolean> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      update tax_review_payments p
      set status = 'canceled', updated_at = now()
      from users u
      where p.review_request_id = ${input.reviewRequestId}
        and p.user_id = u.id
        and u.line_user_id = ${input.lineUserId}
        and p.status in ('pending', 'failed')
      returning p.id
    `;
    if (!rows[0]) return false;
    await transaction`
      update review_requests r
      set status = 'canceled', canceled_at = now(), updated_at = now()
      from users u
      where r.id = ${input.reviewRequestId}
        and r.user_id = u.id
        and u.line_user_id = ${input.lineUserId}
        and r.status in ('draft', 'awaiting_payment')
    `;
    return true;
  });
}

export async function enqueueTaxReviewDelivery(input: {
  eventId: string;
  lineUserId: string;
  reviewRequestId: string;
  paymentId?: string | null;
  usageEventId?: string | null;
}): Promise<string> {
  if (!input.paymentId && !input.usageEventId) {
    throw new Error("A payment or usage event is required for tax review delivery");
  }
  const sql = database();
  const rows = await sql`
    insert into tax_review_delivery_jobs (
      event_id, review_request_id, payment_id, usage_event_id, line_user_id
    )
    select
      ${input.eventId}, r.id, ${input.paymentId ?? null},
      ${input.usageEventId ?? null}, u.line_user_id
    from review_requests r
    join users u on u.id = r.user_id
    where r.id = ${input.reviewRequestId}
      and u.line_user_id = ${input.lineUserId}
    on conflict (review_request_id) do update set
      updated_at = now()
    returning id
  `;
  if (!rows[0]) throw new Error("Tax review delivery request was not found");
  return String(rows[0].id);
}

export async function enqueueMissingPaidTaxReviewDeliveries(): Promise<number> {
  const sql = database();
  const rows = await sql`
    insert into tax_review_delivery_jobs (
      event_id, review_request_id, payment_id, line_user_id
    )
    select
      'reconcile:' || p.id::text, p.review_request_id, p.id, u.line_user_id
    from tax_review_payments p
    join users u on u.id = p.user_id
    left join tax_review_delivery_jobs j on j.payment_id = p.id
    where p.status = 'paid' and j.id is null
    on conflict do nothing
    returning id
  `;
  return rows.length;
}

// Resolve the same event ID used by prepareTaxProfessionalReview, including
// pre-deployment purchases. Never fall back to an older case after a refund.
export async function latestConsultationJob(lineUserId: string) {
  const sql = database();
  const [row] = await sql`
    select j.event_id, j.status, j.created_at, j.payment_id, p.status as payment_status,
           r.question_summary
    from tax_review_delivery_jobs j
    join review_requests r on r.id = j.review_request_id
    left join tax_review_payments p on p.id = j.payment_id
    where j.line_user_id = ${lineUserId}
    order by j.created_at desc, j.id desc limit 1
  `;
  if (!row || row.status === "canceled" ||
      (row.payment_id && !["paid", "consumed", "partially_refunded"].includes(String(row.payment_status)))) return null;
  return { eventId: String(row.event_id), customerText: String(row.question_summary),
    status: String(row.status), createdAt: new Date(String(row.created_at)).getTime() };
}

export async function claimTaxReviewDeliveryJobs(
  limit = 10,
): Promise<TaxReviewDeliveryJob[]> {
  const sql = database();
  const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 25));
  return sql.begin(async (transaction) => {
    const claimed = await transaction`
      with candidates as (
        select id
        from tax_review_delivery_jobs
        where (
          status = 'pending' and next_attempt_at <= now()
        ) or (
          status = 'processing'
          and locked_at < now() - interval '5 minutes'
        )
        order by created_at
        for update skip locked
        limit ${safeLimit}
      )
      update tax_review_delivery_jobs j
      set status = 'processing', locked_at = now(), updated_at = now()
      from candidates
      where j.id = candidates.id
      returning j.id
    `;
    if (claimed.length === 0) return [];
    const ids = claimed.map((row) => String(row.id));
    const rows = await transaction`
      select j.*, r.question_summary, p.status as payment_status
      from tax_review_delivery_jobs j
      join review_requests r on r.id = j.review_request_id
      left join tax_review_payments p on p.id = j.payment_id
      where j.id in ${transaction(ids)}
      order by j.created_at
    `;
    return rows.map((row) => toTaxReviewDeliveryJob(row));
  });
}

export async function claimTaxReviewDeliveryJob(
  jobId: string,
): Promise<TaxReviewDeliveryJob | null> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const claimed = await transaction`
      update tax_review_delivery_jobs
      set status = 'processing', locked_at = now(), updated_at = now()
      where id = ${jobId}
        and (
          (status = 'pending' and next_attempt_at <= now())
          or (
            status = 'processing'
            and locked_at < now() - interval '5 minutes'
          )
        )
      returning id
    `;
    if (!claimed[0]) return null;
    const rows = await transaction`
      select j.*, r.question_summary, p.status as payment_status
      from tax_review_delivery_jobs j
      join review_requests r on r.id = j.review_request_id
      left join tax_review_payments p on p.id = j.payment_id
      where j.id = ${jobId}
    `;
    return rows[0] ? toTaxReviewDeliveryJob(rows[0]) : null;
  });
}

export async function markTaxReviewDeliveryStep(
  jobId: string,
  step: "staff" | "customer" | "conversation",
): Promise<void> {
  const sql = database();
  if (step === "staff") {
    await sql`
      update tax_review_delivery_jobs
      set staff_sent_at = coalesce(staff_sent_at, now()), updated_at = now()
      where id = ${jobId} and status = 'processing'
    `;
  } else if (step === "customer") {
    await sql`
      update tax_review_delivery_jobs
      set customer_sent_at = coalesce(customer_sent_at, now()), updated_at = now()
      where id = ${jobId} and status = 'processing'
    `;
  } else {
    await sql`
      update tax_review_delivery_jobs
      set conversation_saved_at = coalesce(conversation_saved_at, now()),
        updated_at = now()
      where id = ${jobId} and status = 'processing'
    `;
  }
}

export async function completeTaxReviewDeliveryJob(jobId: string): Promise<void> {
  const sql = database();
  await sql`
    update tax_review_delivery_jobs
    set status = 'completed', completed_at = coalesce(completed_at, now()),
      locked_at = null, last_error = null, updated_at = now()
    where id = ${jobId} and status = 'processing'
  `;
}

export async function retryTaxReviewDeliveryJob(
  jobId: string,
  errorMessage: string,
  maxAttempts = 8,
): Promise<"pending" | "failed"> {
  const sql = database();
  const rows = await sql`
    update tax_review_delivery_jobs
    set
      attempt_count = attempt_count + 1,
      status = case
        when attempt_count + 1 >= ${maxAttempts} then 'failed'
        else 'pending'
      end,
      next_attempt_at = now() + (
        least(60, power(2, least(attempt_count + 1, 6)))::text || ' minutes'
      )::interval,
      locked_at = null,
      last_error = ${errorMessage.slice(0, 1000)},
      updated_at = now()
    where id = ${jobId} and status = 'processing'
    returning status
  `;
  return String(rows[0]?.status ?? "failed") as "pending" | "failed";
}

export async function completeQueuedTaxReview(job: TaxReviewDeliveryJob): Promise<void> {
  if (job.paymentId) {
    await completePaidTaxReview(job.paymentId);
    return;
  }
  if (!job.usageEventId) {
    throw new Error("Tax review delivery has no payment or usage event");
  }
  await completeReviewRequest(
    job.lineUserId,
    job.reviewRequestId,
    job.usageEventId,
  );
}

export async function markExpiredTaxReviewPayments(): Promise<TaxReviewPayment[]> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      update tax_review_payments p
      set status = 'failed', failed_at = coalesce(failed_at, now()), updated_at = now()
      from users u, review_requests r
      where p.status = 'pending'
        and p.checkout_expires_at <= now()
        and u.id = p.user_id
        and r.id = p.review_request_id
      returning p.*, u.line_user_id, r.question_summary
    `;
    for (const row of rows) {
      await transaction`
        update review_requests
        set status = 'draft', updated_at = now()
        where id = ${String(row.review_request_id)}
          and status = 'awaiting_payment'
      `;
    }
    return rows.map((row) => toTaxReviewPayment(row));
  });
}

export async function recordTaxReviewRefund(input: {
  refundId: string;
  paymentIntentId: string;
  amount: number;
  currency: string;
  status: string;
  reason?: string | null;
  failureReason?: string | null;
}): Promise<TaxReviewRefundProjection | null> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const paymentRows = await transaction`
      select p.*, u.line_user_id
      from tax_review_payments p
      join users u on u.id = p.user_id
      where p.stripe_payment_intent_id = ${input.paymentIntentId}
      for update
    `;
    const payment = paymentRows[0];
    if (!payment) return null;
    if (
      input.currency.toLowerCase() !== String(payment.currency) ||
      input.amount <= 0
    ) {
      throw new Error("Stripe refund amount or currency is invalid");
    }
    await transaction`
      insert into tax_review_refunds (
        stripe_refund_id, payment_id, amount, currency, status,
        reason, failure_reason
      ) values (
        ${input.refundId}, ${String(payment.id)}, ${input.amount},
        ${input.currency.toLowerCase()}, ${input.status.slice(0, 100)},
        ${input.reason ?? null}, ${input.failureReason ?? null}
      )
      on conflict (stripe_refund_id) do update set
        status = excluded.status,
        reason = excluded.reason,
        failure_reason = excluded.failure_reason,
        updated_at = now()
    `;
    const totals = await transaction`
      select coalesce(sum(amount), 0)::integer as refunded_amount
      from tax_review_refunds
      where payment_id = ${String(payment.id)}
        and status = 'succeeded'
    `;
    const refundedAmount = Number(totals[0]?.refunded_amount ?? 0);
    const updated = await transaction`
      update tax_review_payments
      set
        refunded_amount = ${refundedAmount},
        refunded_at = case
          when ${refundedAmount} > 0 then coalesce(refunded_at, now())
          else refunded_at
        end,
        status = case
          when ${refundedAmount} >= amount then 'refunded'
          when ${refundedAmount} > 0 then 'partially_refunded'
          else status
        end,
        updated_at = now()
      where id = ${String(payment.id)}
      returning amount, currency, status
    `;
    if (refundedAmount >= Number(payment.amount)) {
      await transaction`
        update tax_review_delivery_jobs
        set status = 'canceled', locked_at = null,
          last_error = 'Payment was fully refunded before delivery completed',
          updated_at = now()
        where payment_id = ${String(payment.id)}
          and status in ('pending', 'processing', 'failed')
      `;
    }
    return {
      refundId: input.refundId,
      lineUserId: String(payment.line_user_id),
      amount: input.amount,
      currency: "jpy",
      refundStatus: input.status,
      paymentAmount: Number(updated[0].amount),
      refundedAmount,
      paymentStatus: String(updated[0].status) as TaxReviewPayment["status"],
    };
  });
}

/**
 * 規約同意・会員登録の前に届いた質問を預かる。
 * 同意カードを表示して処理を打ち切ると質問が失われ、利用者は打ち直しになるため。
 * 本文はマスク済みのものだけを渡すこと。
 */
export async function savePendingQuestion(
  lineUserId: string,
  question: string,
): Promise<void> {
  const sql = database();
  // 登録前の利用者を預かるため users への外部キーを持たない。
  // 未登録のまま放置された行が滞留しないよう、保存のたびに期限切れを削除する。
  await sql`delete from pending_questions where expires_at <= now()`;
  await sql`
    insert into pending_questions (line_user_id, question, created_at, expires_at)
    values (${lineUserId}, ${question.slice(0, 8000)}, now(), now() + interval '24 hours')
    on conflict (line_user_id) do update set
      question = excluded.question,
      created_at = excluded.created_at,
      expires_at = excluded.expires_at
  `;
}

/** 預かった質問を1度だけ取り出す。期限切れは取り出せない。 */
export async function takePendingQuestion(
  lineUserId: string,
): Promise<string | null> {
  const sql = database();
  const rows = await sql`
    delete from pending_questions
    where line_user_id = ${lineUserId}
      and expires_at > now()
    returning question
  `;
  return rows[0] ? String(rows[0].question) : null;
}

export async function startTaxReviewIntake(lineUserId: string): Promise<void> {
  const sql = database();
  await ensureMembershipUser(lineUserId);
  await sql`
    insert into tax_review_intakes (line_user_id, started_at, expires_at)
    values (${lineUserId}, now(), now() + interval '30 minutes')
    on conflict (line_user_id) do update set
      started_at = excluded.started_at,
      expires_at = excluded.expires_at
  `;
}

/**
 * 入力受付を1回だけ取り出す。
 * 期限切れを "none" と区別して返すことで、受付時間を過ぎた相談文が
 * 無言で通常のAI質問として扱われ、回数を消費するのを防ぐ。
 */
export async function takeTaxReviewIntake(
  lineUserId: string,
): Promise<"active" | "expired" | "none"> {
  const sql = database();
  const rows = await sql`
    delete from tax_review_intakes
    where line_user_id = ${lineUserId}
    returning (expires_at > now()) as still_valid
  `;
  if (rows.length === 0) return "none";
  return rows[0].still_valid ? "active" : "expired";
}

export async function cancelTaxReviewIntake(
  lineUserId: string,
): Promise<boolean> {
  const sql = database();
  const rows = await sql`
    delete from tax_review_intakes
    where line_user_id = ${lineUserId}
    returning line_user_id
  `;
  return rows.length > 0;
}

export async function listAdminUsers(search = ""): Promise<UsageSummary[]> {
  const sql = database();
  const pattern = `%${search.slice(0, 100)}%`;
  const rows = await sql`
    select line_user_id from users
    where ${search === ""} or coalesce(display_name, '') ilike ${pattern}
      or line_user_id ilike ${pattern}
    order by updated_at desc
    limit 100
  `;
  return Promise.all(rows.map((row) => getUsageSummary(String(row.line_user_id))));
}

export async function getAdminUsageHistory(lineUserId: string): Promise<
  Array<{
    id: string;
    usageType: string;
    status: string;
    periodStart: string;
    periodEnd: string;
    createdAt: string;
  }>
> {
  const sql = database();
  const rows = await sql`
    select e.id, e.usage_type, e.status, e.billing_period_start,
      e.billing_period_end, e.created_at
    from usage_events e
    join users u on u.id = e.user_id
    where u.line_user_id = ${lineUserId}
    order by e.created_at desc
    limit 100
  `;
  return rows.map((row) => ({
    id: String(row.id),
    usageType: String(row.usage_type),
    status: String(row.status),
    periodStart: toIsoDate(row.billing_period_start),
    periodEnd: toIsoDate(row.billing_period_end),
    createdAt: new Date(String(row.created_at)).toISOString(),
  }));
}

export async function getPlanCounts(): Promise<Array<{ planCode: string; count: number }>> {
  const sql = database();
  const rows = await sql`
    select plan_code, count(*)::integer as count
    from users group by plan_code order by plan_code
  `;
  return rows.map((row) => ({
    planCode: String(row.plan_code),
    count: Number(row.count),
  }));
}

export async function getTaxReviewOperationsSummary(): Promise<{
  pendingPayments: number;
  paidAwaitingDelivery: number;
  pendingDeliveries: number;
  failedDeliveries: number;
  refundedPayments: number;
}> {
  const sql = database();
  const rows = await sql`
    select
      (select count(*)::integer from tax_review_payments where status = 'pending')
        as pending_payments,
      (select count(*)::integer from tax_review_payments where status = 'paid')
        as paid_awaiting_delivery,
      (select count(*)::integer from tax_review_delivery_jobs
        where status in ('pending', 'processing')) as pending_deliveries,
      (select count(*)::integer from tax_review_delivery_jobs
        where status = 'failed') as failed_deliveries,
      (select count(*)::integer from tax_review_payments
        where status in ('partially_refunded', 'refunded')) as refunded_payments
  `;
  const row = rows[0];
  return {
    pendingPayments: Number(row.pending_payments),
    paidAwaitingDelivery: Number(row.paid_awaiting_delivery),
    pendingDeliveries: Number(row.pending_deliveries),
    failedDeliveries: Number(row.failed_deliveries),
    refundedPayments: Number(row.refunded_payments),
  };
}

export async function listAdminTaxReviewDeliveryAlerts(): Promise<
  Array<{
    id: string;
    lineUserId: string;
    status: string;
    attemptCount: number;
    lastError: string | null;
    updatedAt: string;
  }>
> {
  const sql = database();
  const rows = await sql`
    select id, line_user_id, status, attempt_count, last_error, updated_at
    from tax_review_delivery_jobs
    where status = 'failed'
    order by updated_at desc
    limit 50
  `;
  return rows.map((row) => ({
    id: String(row.id),
    lineUserId: String(row.line_user_id),
    status: String(row.status),
    attemptCount: Number(row.attempt_count),
    lastError: row.last_error ? String(row.last_error) : null,
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  }));
}

export async function requeueTaxReviewDeliveryJob(jobId: string): Promise<boolean> {
  const sql = database();
  const rows = await sql`
    update tax_review_delivery_jobs
    set status = 'pending', attempt_count = 0, next_attempt_at = now(),
      locked_at = null, last_error = null, updated_at = now()
    where id = ${jobId} and status = 'failed'
    returning id
  `;
  return rows.length > 0;
}

export async function findStripeCustomerForLineUser(
  lineUserId: string,
): Promise<string | null> {
  const identity = await findStripeBillingIdentityForLineUser(lineUserId);
  return identity?.customerId ?? null;
}

export async function findStripeBillingIdentityForLineUser(
  lineUserId: string,
): Promise<{ customerId: string; subscriptionId: string | null } | null> {
  const sql = database();
  const rows = await sql`
    select stripe_customer_id, stripe_subscription_id
    from users where line_user_id = ${lineUserId}
  `;
  if (!rows[0]?.stripe_customer_id) return null;
  return {
    customerId: String(rows[0].stripe_customer_id),
    subscriptionId: rows[0].stripe_subscription_id
      ? String(rows[0].stripe_subscription_id)
      : null,
  };
}

export async function getMembershipBillingState(
  lineUserId: string,
): Promise<{ provider: string; status: MembershipStatus } | null> {
  const sql = database();
  const rows = await sql`
    select membership_provider, membership_status
    from users where line_user_id = ${lineUserId}
  `;
  if (!rows[0]) return null;
  return {
    provider: String(rows[0].membership_provider),
    status: String(rows[0].membership_status) as MembershipStatus,
  };
}

export async function findLineUserForStripeIdentity(input: {
  customerId?: string | null;
  subscriptionId?: string | null;
}): Promise<string | null> {
  const customerId = input.customerId?.trim() || null;
  const subscriptionId = input.subscriptionId?.trim() || null;
  if (!customerId && !subscriptionId) return null;
  const sql = database();
  const rows =
    customerId && subscriptionId
      ? await sql`
          select line_user_id from users
          where stripe_customer_id = ${customerId}
            or stripe_subscription_id = ${subscriptionId}
          limit 1
        `
      : customerId
        ? await sql`
            select line_user_id from users
            where stripe_customer_id = ${customerId}
            limit 1
          `
        : await sql`
            select line_user_id from users
            where stripe_subscription_id = ${subscriptionId as string}
            limit 1
          `;
  return rows[0]?.line_user_id ? String(rows[0].line_user_id) : null;
}

export async function linkStripeBillingIdentity(input: {
  lineUserId: string;
  customerId: string;
  subscriptionId?: string | null;
}): Promise<void> {
  const sql = database();
  await ensureMembershipUser(input.lineUserId);
  await sql`
    update users set
      stripe_customer_id = ${input.customerId},
      stripe_subscription_id = coalesce(
        ${input.subscriptionId ?? null},
        stripe_subscription_id
      ),
      updated_at = now()
    where line_user_id = ${input.lineUserId}
  `;
}

export async function syncStripeMembership(input: {
  lineUserId: string;
  customerId: string;
  subscriptionId: string;
  planCode: PlanCode;
  status: MembershipStatus;
  periodStart: string;
  periodEnd: string;
}): Promise<MembershipStatus | null> {
  const sql = database();
  await ensureMembershipUser(input.lineUserId);
  // 更新前の membership_status を同一ステートメント内で確定させる。
  // `for update` により、Stripe Webhookが並行到着しても
  // 2つの処理が同じ「更新前の状態」を読んで二重通知することはない。
  const rows = await sql`
    with previous as (
      select id, membership_status
      from users
      where line_user_id = ${input.lineUserId}
      for update
    )
    update users u set
      plan_code = case
        when ${input.status} in ('active', 'cancel_at_period_end', 'past_due')
          then ${input.planCode}
        else 'free'
      end,
      membership_provider = 'stripe',
      membership_plan_id = ${input.subscriptionId},
      membership_status = ${input.status},
      current_period_start = ${input.periodStart},
      current_period_end = ${input.periodEnd},
      stripe_customer_id = ${input.customerId},
      stripe_subscription_id = ${input.subscriptionId},
      payment_failed_at = case
        when ${input.status} = 'past_due' then coalesce(payment_failed_at, now())
        else null
      end,
      updated_at = now()
    from previous
    where u.id = previous.id
    returning previous.membership_status as previous_status
  `;
  const previousStatus = rows[0]?.previous_status;
  return previousStatus ? (String(previousStatus) as MembershipStatus) : null;
}

export async function markStripePaymentFailed(input: {
  customerId?: string | null;
  subscriptionId?: string | null;
}): Promise<void> {
  const customerId = input.customerId?.trim() || null;
  const subscriptionId = input.subscriptionId?.trim() || null;
  if (!customerId && !subscriptionId) return;
  const sql = database();
  if (customerId && subscriptionId) {
    await sql`
      update users set
        membership_status = 'past_due',
        payment_failed_at = coalesce(payment_failed_at, now()),
        updated_at = now()
      where stripe_customer_id = ${customerId}
        or stripe_subscription_id = ${subscriptionId}
    `;
  } else if (customerId) {
    await sql`
      update users set
        membership_status = 'past_due',
        payment_failed_at = coalesce(payment_failed_at, now()),
        updated_at = now()
      where stripe_customer_id = ${customerId}
    `;
  } else {
    await sql`
      update users set
        membership_status = 'past_due',
        payment_failed_at = coalesce(payment_failed_at, now()),
        updated_at = now()
      where stripe_subscription_id = ${subscriptionId as string}
    `;
  }
}

export type BillingDocument = {
  objectId: string;
  objectType: string;
  amount: number | null;
  currency: string | null;
  hostedUrl: string;
  occurredAt: string | null;
};

/**
 * 利用者に提示できる領収書・請求書の一覧。
 * hosted_url があるものだけを返す（開けない記録は見せない）。
 */
export async function listBillingDocuments(
  lineUserId: string,
  limit = 6,
): Promise<BillingDocument[]> {
  const sql = database();
  const rows = await sql`
    select stripe_object_id, object_type, amount, currency, hosted_url, occurred_at
    from stripe_billing_objects
    where line_user_id = ${lineUserId}
      and hosted_url is not null
      and object_type in ('invoice', 'payment_intent')
      and status not in ('canceled', 'void', 'draft')
    order by coalesce(occurred_at, updated_at) desc
    limit ${Math.min(Math.max(limit, 1), 20)}
  `;
  return rows.map((row) => ({
    objectId: String(row.stripe_object_id),
    objectType: String(row.object_type),
    amount: row.amount === null ? null : Number(row.amount),
    currency: row.currency ? String(row.currency) : null,
    hostedUrl: String(row.hosted_url),
    occurredAt: row.occurred_at
      ? new Date(String(row.occurred_at)).toISOString()
      : null,
  }));
}

export async function upsertStripeBillingObject(input: {
  objectId: string;
  objectType: "checkout_session" | "payment_intent" | "invoice" | "credit_note" | "refund";
  lineUserId?: string | null;
  customerId?: string | null;
  subscriptionId?: string | null;
  status: string;
  amount?: number | null;
  currency?: string | null;
  hostedUrl?: string | null;
  metadata?: Record<string, string>;
  occurredAt?: string | null;
}): Promise<void> {
  const sql = database();
  await sql`
    insert into stripe_billing_objects (
      stripe_object_id, object_type, line_user_id, stripe_customer_id,
      stripe_subscription_id, status, amount, currency, hosted_url,
      metadata, occurred_at
    ) values (
      ${input.objectId}, ${input.objectType}, ${input.lineUserId ?? null},
      ${input.customerId ?? null}, ${input.subscriptionId ?? null},
      ${input.status.slice(0, 100)}, ${input.amount ?? null},
      ${input.currency ?? null}, ${input.hostedUrl ?? null},
      ${sql.json(input.metadata ?? {})}, ${input.occurredAt ?? null}
    )
    on conflict (stripe_object_id) do update set
      status = excluded.status,
      line_user_id = coalesce(excluded.line_user_id, stripe_billing_objects.line_user_id),
      stripe_customer_id = coalesce(
        excluded.stripe_customer_id,
        stripe_billing_objects.stripe_customer_id
      ),
      stripe_subscription_id = coalesce(
        excluded.stripe_subscription_id,
        stripe_billing_objects.stripe_subscription_id
      ),
      amount = coalesce(excluded.amount, stripe_billing_objects.amount),
      currency = coalesce(excluded.currency, stripe_billing_objects.currency),
      hosted_url = coalesce(excluded.hosted_url, stripe_billing_objects.hosted_url),
      metadata = excluded.metadata,
      occurred_at = coalesce(excluded.occurred_at, stripe_billing_objects.occurred_at),
      updated_at = now()
  `;
}

export async function recordAdminAction(input: {
  operatorId: string;
  action: string;
  targetType: string;
  targetId: string;
  reason: string;
  beforeValue?: Record<string, unknown> | null;
  afterValue?: Record<string, unknown> | null;
}): Promise<void> {
  const sql = database();
  await sql`
    insert into admin_audit_logs (
      operator_id, action, target_type, target_id,
      before_value, after_value, reason
    ) values (
      ${input.operatorId}, ${input.action}, ${input.targetType}, ${input.targetId},
      ${JSON.stringify(input.beforeValue ?? null)}::jsonb,
      ${JSON.stringify(input.afterValue ?? null)}::jsonb,
      ${input.reason.slice(0, 500)}
    )
  `;
}

export async function cancelErroneousUsage(input: {
  usageEventId: string;
  operatorId: string;
  reason: string;
}): Promise<boolean> {
  const sql = database();
  return sql.begin(async (transaction) => {
    const rows = await transaction`
      select to_jsonb(e.*) as before_value from usage_events e
      where e.id = ${input.usageEventId} and e.status = 'consumed'
      for update
    `;
    if (!rows[0]) return false;
    const changed = await transaction`
      update usage_events set status = 'canceled', canceled_at = now()
      where id = ${input.usageEventId} and status = 'consumed'
      returning to_jsonb(usage_events.*) as after_value
    `;
    await transaction`
      insert into admin_audit_logs (
        operator_id, action, target_type, target_id,
        before_value, after_value, reason
      ) values (
        ${input.operatorId}, 'cancel_usage', 'usage_event', ${input.usageEventId},
        ${transaction.json(rows[0].before_value)}, ${transaction.json(changed[0].after_value)},
        ${input.reason.slice(0, 500)}
      )
    `;
    return true;
  });
}
