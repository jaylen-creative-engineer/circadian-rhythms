import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  shouldNotifyWakeUp,
  sendWakeUpNotification,
  maybeNotifyWakeUp,
  type WakeUpNotificationPayload,
} from "./notify";
import type { CircadianPrediction } from "@/lib/types";

// Mock Supabase
vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: vi.fn(() => ({
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          eq: vi.fn(() => ({
            single: vi.fn(() => ({ data: null })),
          })),
          single: vi.fn(() => ({ data: null })),
        })),
      })),
      upsert: vi.fn(() => ({ error: null })),
    })),
  })),
}));

// Mock date-fns-tz
vi.mock("date-fns-tz", () => ({
  TZDate: vi.fn((date, tz) => date),
  formatInTimeZone: vi.fn((date: Date, _tz: string, format: string) => {
    // Simple mock that returns YYYY-MM-DD
    const d = new Date(date);
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }),
}));

const mockPrediction: CircadianPrediction = {
  date: "2026-12-23",
  wake_time: "2026-12-23T07:00:00.000Z",
  groggy: {
    start: "2026-12-23T07:00:00.000Z",
    end: "2026-12-23T08:00:00.000Z",
    duration_min: 60,
  },
  peaks: [
    {
      start: "2026-12-23T10:00:00.000Z",
      end: "2026-12-23T12:00:00.000Z",
      quality: "high",
    },
  ],
  dip: {
    start: "2026-12-23T14:00:00.000Z",
    end: "2026-12-23T15:00:00.000Z",
    depth: "moderate",
  },
  melatonin_onset: "2026-12-23T21:00:00.000Z",
  wind_down_start: "2026-12-23T20:00:00.000Z",
  sleep_target: "2026-12-23T22:30:00.000Z",
  hrv_adjustment: 1.05,
  recovery_score: 72,
  sleep_debt_hours: 0.5,
  confidence: "high",
};

describe("shouldNotifyWakeUp", () => {
  it("returns eligible=true for scored, non-nap sleep with today's wake time", () => {
    const now = new Date("2026-12-23T10:00:00Z");
    const result = shouldNotifyWakeUp(
      { end_time: "2026-12-23T07:00:00Z" },
      false, // not a nap
      true, // scored
      now
    );

    expect(result.eligible).toBe(true);
    expect(result.reason).toBeUndefined();
  });

  it("returns eligible=false with reason 'nap' for nap sleep", () => {
    const now = new Date("2026-12-23T10:00:00Z");
    const result = shouldNotifyWakeUp(
      { end_time: "2026-12-23T07:00:00Z" },
      true, // is a nap
      true, // scored
      now
    );

    expect(result.eligible).toBe(false);
    expect(result.reason).toBe("nap");
  });

  it("returns eligible=false with reason 'unscored' for unscored sleep", () => {
    const now = new Date("2026-12-23T10:00:00Z");
    const result = shouldNotifyWakeUp(
      { end_time: "2026-12-23T07:00:00Z" },
      false, // not a nap
      false, // not scored
      now
    );

    expect(result.eligible).toBe(false);
    expect(result.reason).toBe("unscored");
  });

  it("returns eligible=false with reason 'historical' for past date", () => {
    const now = new Date("2026-12-24T10:00:00Z"); // "tomorrow"
    const result = shouldNotifyWakeUp(
      { end_time: "2026-12-23T07:00:00Z" }, // yesterday
      false, // not a nap
      true, // scored
      now
    );

    expect(result.eligible).toBe(false);
    expect(result.reason).toBe("historical");
  });
});

describe("sendWakeUpNotification", () => {
  const originalEnv = { ...process.env };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv };
    fetchMock = vi.fn();
    global.fetch = fetchMock;
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("returns skipped when WELLNESS_NOTIFY_URL is not configured", async () => {
    delete process.env.WELLNESS_NOTIFY_URL;

    const result = await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      new Date("2026-12-23T07:00:00Z"),
      72,
      mockPrediction
    );

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("url_not_configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns skipped when WELLNESS_NOTIFY_URL is empty string", async () => {
    process.env.WELLNESS_NOTIFY_URL = "";

    const result = await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      new Date("2026-12-23T07:00:00Z"),
      72,
      mockPrediction
    );

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("url_not_configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends POST with correct headers and body when URL is configured", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";
    process.env.WELLNESS_NOTIFY_SECRET = "test-secret";

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.resolve("OK"),
    });

    const wakeTime = new Date("2026-12-23T07:00:00Z");
    const result = await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      wakeTime,
      72,
      mockPrediction
    );

    expect(result.sent).toBe(true);
    expect(result.status).toBe(200);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0];

    expect(url).toBe("https://wellness.example.com/webhook");
    expect(options.method).toBe("POST");
    expect(options.headers["Content-Type"]).toBe("application/json");
    expect(options.headers["Authorization"]).toBe("Bearer test-secret");

    const body = JSON.parse(options.body) as WakeUpNotificationPayload;
    expect(body.event).toBe("wake_up");
    expect(body.source).toBe("whoop");
    expect(body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/); // YYYY-MM-DD format
    expect(body.wake_time).toBe(wakeTime.toISOString());
    expect(body.recovery_score).toBe(72);
    expect(body.prediction).toEqual(mockPrediction);
  });

  it("omits Authorization header when WELLNESS_NOTIFY_SECRET is not set", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";
    delete process.env.WELLNESS_NOTIFY_SECRET;

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: () => Promise.resolve("OK"),
    });

    await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      new Date("2026-12-23T07:00:00Z"),
      72,
      mockPrediction
    );

    const [, options] = fetchMock.mock.calls[0];
    expect(options.headers["Authorization"]).toBeUndefined();
  });

  it("returns failure info when request fails with non-2xx status", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.resolve("Internal Server Error"),
    });

    const result = await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      new Date("2026-12-23T07:00:00Z"),
      72,
      mockPrediction
    );

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("request_failed");
    expect(result.status).toBe(500);
    expect(result.error).toBe("Internal Server Error");
  });

  it("returns error info when network request throws", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    fetchMock.mockRejectedValueOnce(new Error("Network error"));

    const result = await sendWakeUpNotification(
      "user-123",
      "sleep-456",
      new Date("2026-12-23T07:00:00Z"),
      72,
      mockPrediction
    );

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("request_error");
    expect(result.error).toBe("Network error");
  });
});

describe("maybeNotifyWakeUp", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.resetAllMocks();
    process.env = { ...originalEnv };
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve("OK"),
    });
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it("skips notification for nap sleep without calling fetch", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    const result = await maybeNotifyWakeUp({
      userId: "user-123",
      sleepRecordId: "sleep-456",
      wakeTime: new Date("2026-12-23T07:00:00Z"),
      isNap: true,
      isScored: true,
      recoveryScore: 72,
      prediction: mockPrediction,
    });

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("nap");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("skips notification for unscored sleep without calling fetch", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    const result = await maybeNotifyWakeUp({
      userId: "user-123",
      sleepRecordId: "sleep-456",
      wakeTime: new Date("2026-12-23T07:00:00Z"),
      isNap: false,
      isScored: false,
      recoveryScore: null,
      prediction: mockPrediction,
    });

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("unscored");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("skips notification for historical sleep without calling fetch", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    // Set "now" to December 24, making December 23 historical
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));

    const result = await maybeNotifyWakeUp({
      userId: "user-123",
      sleepRecordId: "sleep-456",
      wakeTime: new Date("2026-12-23T07:00:00Z"),
      isNap: false,
      isScored: true,
      recoveryScore: 72,
      prediction: mockPrediction,
    });

    expect(result.sent).toBe(false);
    expect(result.skipped_reason).toBe("historical");
    expect(global.fetch).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  it("sends notification for valid today wake-up", async () => {
    process.env.WELLNESS_NOTIFY_URL = "https://wellness.example.com/webhook";

    // Set time to same day
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-23T10:00:00Z"));

    const result = await maybeNotifyWakeUp({
      userId: "user-123",
      sleepRecordId: "sleep-456",
      wakeTime: new Date("2026-12-23T07:00:00Z"),
      isNap: false,
      isScored: true,
      recoveryScore: 72,
      prediction: mockPrediction,
    });

    expect(result.sent).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    vi.useRealTimers();
  });
});
