import type { PoolClient } from 'pg';

import type { Db } from '../db/pool.js';
import { proofIdFromUri } from '../lib/uris.js';
import type { AidlineEvent } from '../stellar/events.js';

type ReleaseEvent = Extract<AidlineEvent, { type: 'milestone_released' }>;

export const WEBHOOK_EVENT_TYPES = [
  'donation',
  'milestone_released',
  'cancellation',
  'refund',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export async function enqueueCampaignWebhook(
  client: PoolClient,
  eventType: WebhookEventType,
  campaignId: bigint,
  eventId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await client.query(
    `INSERT INTO webhook_deliveries (id, subscription_id, event_id, campaign_id, payload)
     SELECT gen_random_uuid(), s.id, $2, $3, $4::jsonb
     FROM webhook_subscriptions s
     WHERE s.campaign_id = $1 AND $5 = ANY(s.event_types)
     ON CONFLICT (subscription_id, event_id) DO NOTHING`,
    [
      campaignId.toString(),
      eventId,
      campaignId.toString(),
      JSON.stringify(payload),
      eventType,
    ],
  );
}

/**
 * Enqueues one delivery per subscriber inside the indexer's transaction. The
 * (subscription_id, event_id) unique constraint makes this idempotent: a
 * replayed chain event can never fire the same webhook twice.
 */
export async function enqueueReleaseWebhook(client: PoolClient, ev: ReleaseEvent): Promise<void> {
  const proofId = proofIdFromUri(ev.proofUri);
  let proof: Record<string, unknown> | null = null;
  if (proofId) {
    const { rows } = await client.query<Record<string, unknown>>(
      'SELECT id, note, files FROM proofs WHERE id = $1',
      [proofId],
    );
    if (rows[0]) proof = rows[0];
  }

  const payload = {
    event: 'milestone_released',
    eventId: ev.eventId,
    campaignId: ev.campaignId.toString(),
    milestoneIndex: ev.index,
    amount: ev.amount.toString(),
    fee: ev.fee.toString(),
    netAmount: (ev.amount - ev.fee).toString(),
    txHash: ev.txHash,
    releasedAt: ev.closedAt,
    proof: { uri: ev.proofUri, ...(proof ?? {}) },
  };

  await enqueueCampaignWebhook(client, 'milestone_released', ev.campaignId, ev.eventId, payload);
}

/** Removes expired delivery history while preserving each subscription's newest result. */
export async function pruneOldWebhookDeliveries(db: Db, retentionDays: number): Promise<number> {
  const { rowCount } = await db.query(
    `DELETE FROM webhook_deliveries AS old
     WHERE old.created_at < now() - ($1::int * interval '1 day')
       AND old.status <> 'pending'
       AND EXISTS (
         SELECT 1
         FROM webhook_deliveries AS newer
         WHERE newer.subscription_id = old.subscription_id
           AND (newer.created_at, newer.id) > (old.created_at, old.id)
       )`,
    [retentionDays],
  );
  return rowCount ?? 0;
}
