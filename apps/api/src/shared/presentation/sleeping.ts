import type { ServiceSleeping } from "../application/service-sleeping.ts";

export function sleepingPayload(error: ServiceSleeping) {
  const pause = error.pause;
  return {
    status: "sleeping", detail: "Waiting for Cloudflare service availability",
    service: pause.service, reason: pause.reason,
    retry_at: new Date(pause.retryAt).toISOString(),
    ...(pause.resetAt ? { reset_at: new Date(pause.resetAt).toISOString() } : {}),
  };
}
