import { ServiceSleeping, type CloudflareService, type Pause } from "../application/service-sleeping.ts";
import { isObject } from "./workers-ai.ts";

// Unknown failures are probed by the next request after one minute, never by a timer.
const PROBE_DELAY_MS = 60_000;

function aiDailyLimit(value: unknown): boolean {
  const failure = isObject(value) ? value : { message: value };
  const code = failure.internalCode ?? failure.code;
  if (code === 3036 || code === "3036") return true;
  const message = failure.message ?? failure.description;
  if (typeof message !== "string") return false;
  // Match a provider code or its explicit description. A 429 can also mean temporary capacity.
  return /^3036(?:\s*:|$)/.test(message.trim()) ||
    /\b(?:AI_ERROR|InferenceUpstreamError|AiGatewayError|error|code)\s*:?\s*3036\b/i.test(message) ||
    /\b(?:used up|exceeded) (?:your|the) daily free allocation of [\d,.]+ neurons\b/i.test(message);
}

function dailyQuota(service: CloudflareService, error: unknown): boolean {
  for (let depth = 0; depth < 4; depth++) {
    if (service === "workers_ai" && aiDailyLimit(error)) return true;
    if (!isObject(error)) break;
    if (service === "workers_ai" && Array.isArray(error.errors) && error.errors.some(aiDailyLimit)) return true;
    if (service === "d1" && error instanceof Error && /exceeded D1's free tier daily row (read|write) limit/i.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

/** Best-effort isolate-local pause; Cloudflare remains the account-wide quota authority. */
export class ServiceAvailability {
  private pause?: Pause;

  check(now: number): void {
    if (this.pause && now < this.pause.retryAt) throw new ServiceSleeping(this.pause);
    this.pause = undefined;
  }

  async run<T>(service: CloudflareService, operation: () => Promise<T>, clock: () => number, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    this.check(clock());
    try { return await operation(); }
    catch (error) {
      // A visitor leaving the chat is not a provider outage.
      if (signal?.aborted) throw error;
      if (error instanceof ServiceSleeping) throw error;
      const now = clock();
      let resetAt: number | undefined;
      if (dailyQuota(service, error)) {
        const date = new Date(now);
        resetAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
      }
      const pause: Pause = {
        service, reason: resetAt ? "quota_exhausted" : "service_unavailable",
        retryAt: resetAt ?? now + PROBE_DELAY_MS,
        ...(resetAt ? { resetAt } : {}),
      };
      // An overlapping transient failure must not shorten an already known quota pause.
      if (!this.pause || pause.retryAt > this.pause.retryAt) this.pause = pause;
      throw new ServiceSleeping(this.pause);
    }
  }
}
