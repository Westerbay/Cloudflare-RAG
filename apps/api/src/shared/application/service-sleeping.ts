export type CloudflareService = "workers_ai" | "d1" | "vectorize";

export interface Pause {
  service: CloudflareService;
  reason: "quota_exhausted" | "service_unavailable";
  retryAt: number;
  resetAt?: number;
}

export class ServiceSleeping extends Error {
  pause: Pause;
  constructor(pause: Pause) { super("Cloudflare service is unavailable"); this.pause = pause; }
}
