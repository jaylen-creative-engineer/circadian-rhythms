import { createServiceClient } from "@/lib/supabase/server";
import { toNYDateString, isToday_NY } from "@/lib/utils/timezone";
import type { CircadianPrediction, SleepRecord } from "@/lib/types";

const NOTIFY_TIMEOUT_MS = 10_000;

export interface WakeUpNotificationPayload {
  event: "wake_up";
  source: "whoop";
  date: string;
  wake_time: string;
  recovery_score: number | null;
  prediction: CircadianPrediction;
}

export interface NotifyResult {
  sent: boolean;
  skipped_reason?: string;
  status?: number;
  error?: string;
}

/**
 * Check if a wake-up notification has already been sent for this user on the given
 * America/New_York calendar date.
 */
export async function hasNotifiedToday(
  userId: string,
  wakeTime: Date
): Promise<boolean> {
  const supabase = createServiceClient();
  const dateNY = toNYDateString(wakeTime);

  const { data } = await supabase
    .from("wake_up_notifications")
    .select("id")
    .eq("user_id", userId)
    .eq("date_ny", dateNY)
    .single();

  return !!data;
}

/**
 * Record a successful wake-up notification.
 */
async function recordNotification(
  userId: string,
  dateNY: string,
  sleepRecordId: string | undefined,
  responseStatus: number,
  responseBody?: string
): Promise<void> {
  const supabase = createServiceClient();

  await supabase.from("wake_up_notifications").upsert(
    {
      user_id: userId,
      date_ny: dateNY,
      sleep_record_id: sleepRecordId ?? null,
      notified_at: new Date().toISOString(),
      response_status: responseStatus,
      response_body: responseBody ?? null,
    },
    { onConflict: "user_id,date_ny" }
  );
}

/**
 * Determine if a sleep record qualifies for a wake-up notification:
 * - Non-nap sleep
 * - Scored (not pending)
 * - Wake time (end_time) falls on today's date in America/New_York
 */
export function shouldNotifyWakeUp(
  sleepRecord: Pick<SleepRecord, "end_time">,
  isNap: boolean,
  isScored: boolean,
  now = new Date()
): { eligible: boolean; reason?: string } {
  if (isNap) {
    return { eligible: false, reason: "nap" };
  }

  if (!isScored) {
    return { eligible: false, reason: "unscored" };
  }

  const wakeTime = new Date(sleepRecord.end_time);
  if (!isToday_NY(wakeTime, now)) {
    return { eligible: false, reason: "historical" };
  }

  return { eligible: true };
}

/**
 * Send a wake-up notification to the configured external wellness assistant.
 * Respects once-per-day deduplication and no-ops cleanly if URL is unconfigured.
 *
 * Returns immediately without blocking webhook processing on failure.
 */
export async function sendWakeUpNotification(
  userId: string,
  sleepRecordId: string | undefined,
  wakeTime: Date,
  recoveryScore: number | null,
  prediction: CircadianPrediction
): Promise<NotifyResult> {
  const notifyUrl = process.env.WELLNESS_NOTIFY_URL;

  // No-op if URL not configured
  if (!notifyUrl || notifyUrl.trim() === "") {
    return { sent: false, skipped_reason: "url_not_configured" };
  }

  const dateNY = toNYDateString(wakeTime);

  // Check if already notified today
  const alreadyNotified = await hasNotifiedToday(userId, wakeTime);
  if (alreadyNotified) {
    return { sent: false, skipped_reason: "already_notified" };
  }

  const payload: WakeUpNotificationPayload = {
    event: "wake_up",
    source: "whoop",
    date: dateNY,
    wake_time: wakeTime.toISOString(),
    recovery_score: recoveryScore,
    prediction,
  };

  const headers: HeadersInit = {
    "Content-Type": "application/json",
  };

  const secret = process.env.WELLNESS_NOTIFY_SECRET;
  if (secret) {
    headers["Authorization"] = `Bearer ${secret}`;
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), NOTIFY_TIMEOUT_MS);

    const response = await fetch(notifyUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    const responseBody = await response.text().catch(() => undefined);

    if (response.ok) {
      // Record only on successful response (2xx)
      await recordNotification(
        userId,
        dateNY,
        sleepRecordId,
        response.status,
        responseBody
      );

      console.log(
        `[wellness-notify] Wake-up notification sent for user ${userId} on ${dateNY}`
      );

      return { sent: true, status: response.status };
    } else {
      // Log failure but do not record - allows retry on next event
      console.error(
        `[wellness-notify] Failed to send wake-up notification for user ${userId}: ${response.status} ${responseBody}`
      );

      return {
        sent: false,
        skipped_reason: "request_failed",
        status: response.status,
        error: responseBody,
      };
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Unknown notification error";
    console.error(
      `[wellness-notify] Error sending wake-up notification for user ${userId}: ${message}`
    );

    return { sent: false, skipped_reason: "request_error", error: message };
  }
}

/**
 * Convenience wrapper to check eligibility and send notification in one call.
 * Used by webhook processor after processing sleep/recovery events.
 */
export async function maybeNotifyWakeUp(params: {
  userId: string;
  sleepRecordId?: string;
  wakeTime: Date;
  isNap: boolean;
  isScored: boolean;
  recoveryScore: number | null;
  prediction: CircadianPrediction;
}): Promise<NotifyResult> {
  const { userId, sleepRecordId, wakeTime, isNap, isScored, recoveryScore, prediction } =
    params;

  const eligibility = shouldNotifyWakeUp({ end_time: wakeTime.toISOString() }, isNap, isScored);

  if (!eligibility.eligible) {
    return { sent: false, skipped_reason: eligibility.reason };
  }

  return sendWakeUpNotification(
    userId,
    sleepRecordId,
    wakeTime,
    recoveryScore,
    prediction
  );
}
