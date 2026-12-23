import { createServiceClient } from "../supabase/server";
import { buildPredictionForDate } from "../predictions/service";
import { maybeNotifyWakeUp } from "../wellness/notify";
import { WhoopClient } from "./client";
import { resolveAppUserId } from "./integration";
import { getValidAccessToken } from "./sync";
import { transformSleepRecord } from "./transform";
import type { WhoopWebhookEvent } from "./webhook";
import { isCircadianWebhookEvent } from "./webhook";

export interface WebhookProcessResult {
  traceId: string;
  status: "processed" | "skipped" | "failed";
  message?: string;
}


async function markEventStatus(
  traceId: string,
  status: "processing" | "processed" | "failed" | "skipped",
  errorMessage?: string
): Promise<void> {
  const supabase = createServiceClient();
  await supabase
    .from("webhook_events")
    .update({
      status,
      error_message: errorMessage ?? null,
      processed_at: status === "processing" ? null : new Date().toISOString(),
    })
    .eq("trace_id", traceId);
}

async function upsertSleepFromWhoop(
  appUserId: string,
  sleepId: string,
  accessToken: string
): Promise<boolean> {
  const client = new WhoopClient(accessToken);
  const sleep = await client.getSleepById(sleepId);

  const isNap = sleep.nap;
  const isScored = sleep.score_state === "SCORED";

  if (isNap || !isScored) {
    return false;
  }

  const recovery = await client.getRecoveryBySleepId(
    sleepId,
    sleep.start,
    sleep.end
  );

  const record = transformSleepRecord(sleep, recovery, appUserId);
  const supabase = createServiceClient();

  const { data: upsertedRecord, error } = await supabase
    .from("sleep_records")
    .upsert(
      {
        ...record,
        synced_at: new Date().toISOString(),
      },
      { onConflict: "whoop_id" }
    )
    .select("id")
    .single();

  if (error) throw new Error(error.message);

  const wakeDate = new Date(sleep.end);
  const prediction = await buildPredictionForDate(appUserId, wakeDate);

  // Send wake-up notification for today's scored, non-nap sleep
  if (prediction) {
    const notifyResult = await maybeNotifyWakeUp({
      userId: appUserId,
      sleepRecordId: upsertedRecord?.id,
      wakeTime: wakeDate,
      isNap,
      isScored,
      recoveryScore: record.recovery_score,
      prediction,
    });

    if (notifyResult.sent) {
      console.log(`[webhook-processor] Wake-up notification sent for sleep ${sleepId}`);
    } else if (notifyResult.skipped_reason && notifyResult.skipped_reason !== "url_not_configured") {
      console.log(`[webhook-processor] Wake-up notification skipped: ${notifyResult.skipped_reason}`);
    }
  }

  return true;
}

async function deleteSleepRecord(sleepId: string): Promise<void> {
  const supabase = createServiceClient();
  await supabase.from("sleep_records").delete().eq("whoop_id", sleepId);
}

async function refreshRecoveryOnSleep(
  appUserId: string,
  sleepId: string,
  accessToken: string
): Promise<boolean> {
  const supabase = createServiceClient();
  const { data: existing } = await supabase
    .from("sleep_records")
    .select("*")
    .eq("whoop_id", sleepId)
    .single();

  const client = new WhoopClient(accessToken);

  if (existing) {
    const sleep = existing.raw_payload?.sleep as {
      start?: string;
      end?: string;
      nap?: boolean;
      score_state?: string;
    } | undefined;
    const start = sleep?.start ?? existing.start_time;
    const end = sleep?.end ?? existing.end_time;

    const recovery = await client.getRecoveryBySleepId(sleepId, start, end);
    if (!recovery) return false;

    const whoopSleep = await client.getSleepById(sleepId);
    const record = transformSleepRecord(whoopSleep, recovery, appUserId);

    const isNap = whoopSleep.nap;
    const isScored = whoopSleep.score_state === "SCORED";

    const { data: upsertedRecord, error } = await supabase
      .from("sleep_records")
      .upsert(
        {
          ...record,
          synced_at: new Date().toISOString(),
        },
        { onConflict: "whoop_id" }
      )
      .select("id")
      .single();

    if (error) throw new Error(error.message);

    const wakeDate = new Date(existing.end_time);
    const prediction = await buildPredictionForDate(appUserId, wakeDate);

    // Send wake-up notification for today's scored, non-nap sleep with fresh recovery
    if (prediction && !isNap && isScored) {
      const notifyResult = await maybeNotifyWakeUp({
        userId: appUserId,
        sleepRecordId: upsertedRecord?.id,
        wakeTime: wakeDate,
        isNap,
        isScored,
        recoveryScore: record.recovery_score,
        prediction,
      });

      if (notifyResult.sent) {
        console.log(`[webhook-processor] Wake-up notification sent for recovery on sleep ${sleepId}`);
      } else if (notifyResult.skipped_reason && notifyResult.skipped_reason !== "url_not_configured") {
        console.log(`[webhook-processor] Wake-up notification skipped: ${notifyResult.skipped_reason}`);
      }
    }

    return true;
  }

  return upsertSleepFromWhoop(appUserId, sleepId, accessToken);
}

async function clearRecoveryFromSleep(sleepId: string): Promise<void> {
  const supabase = createServiceClient();
  const { data: existing } = await supabase
    .from("sleep_records")
    .select("raw_payload")
    .eq("whoop_id", sleepId)
    .single();

  if (!existing) return;

  const payload = (existing.raw_payload ?? {}) as Record<string, unknown>;
  await supabase
    .from("sleep_records")
    .update({
      hrv_rmssd: null,
      resting_hr: null,
      raw_payload: { ...payload, recovery: null },
      synced_at: new Date().toISOString(),
    })
    .eq("whoop_id", sleepId);
}

export async function processWhoopWebhookEvent(
  event: WhoopWebhookEvent
): Promise<WebhookProcessResult> {
  const { trace_id: traceId, type, user_id: whoopUserId, id: resourceId } = event;

  if (!isCircadianWebhookEvent(type)) {
    await markEventStatus(traceId, "skipped", "Event type not used by circadian pipeline");
    return { traceId, status: "skipped", message: "workout events ignored" };
  }

  const appUserId = await resolveAppUserId(whoopUserId);
  if (!appUserId) {
    await markEventStatus(traceId, "skipped", "No linked integration for WHOOP user");
    return { traceId, status: "skipped", message: "unknown WHOOP user" };
  }

  await markEventStatus(traceId, "processing");

  try {
    const accessToken = await getValidAccessToken(appUserId);

    switch (type) {
      case "sleep.updated":
        await upsertSleepFromWhoop(appUserId, resourceId, accessToken);
        break;
      case "sleep.deleted":
        await deleteSleepRecord(resourceId);
        break;
      case "recovery.updated":
        await refreshRecoveryOnSleep(appUserId, resourceId, accessToken);
        break;
      case "recovery.deleted":
        await clearRecoveryFromSleep(resourceId);
        break;
    }

    await markEventStatus(traceId, "processed");
    return { traceId, status: "processed" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown webhook processing error";
    if (message.includes("WHOOP API error 404")) {
      await markEventStatus(traceId, "skipped", message);
      return { traceId, status: "skipped", message };
    }
    await markEventStatus(traceId, "failed", message);
    return { traceId, status: "failed", message };
  }
}

async function reclaimStaleProcessingEvents(): Promise<void> {
  const supabase = createServiceClient();
  const staleBefore = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  await supabase
    .from("webhook_events")
    .update({
      status: "pending",
      error_message: "Requeued stale processing event",
      processed_at: null,
    })
    .eq("status", "processing")
    .lt("received_at", staleBefore);
}

/** Reconcile pending/failed webhook events (cron fallback). */
export async function processPendingWebhookEvents(limit = 25): Promise<WebhookProcessResult[]> {
  await reclaimStaleProcessingEvents();

  const supabase = createServiceClient();
  const { data: events } = await supabase
    .from("webhook_events")
    .select("payload")
    .in("status", ["pending", "failed"])
    .order("received_at", { ascending: false })
    .limit(limit);

  if (!events?.length) return [];

  const results: WebhookProcessResult[] = [];
  for (const row of events) {
    results.push(await processWhoopWebhookEvent(row.payload as WhoopWebhookEvent));
  }
  return results;
}

/**
 * Persist a webhook for idempotency. Returns false when trace_id was already seen.
 */
export async function enqueueWhoopWebhookEvent(
  event: WhoopWebhookEvent
): Promise<boolean> {
  const supabase = createServiceClient();
  const { error } = await supabase.from("webhook_events").insert({
    trace_id: event.trace_id,
    event_type: event.type,
    whoop_user_id: event.user_id,
    resource_id: String(event.id),
    payload: event,
    status: "pending",
  });

  if (error?.code === "23505") return false;
  if (error) throw new Error(error.message);
  return true;
}
