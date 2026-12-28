import { createHash } from 'node:crypto';

export type AiLane = 'primary' | 'canary';

export type AiCanaryConfig = {
  canaryUrl?: string;
  canaryUserIds?: string[];
  canaryPercent?: number;
};

export type AiTarget = {
  url: string;
  lane: AiLane;
  reason: 'default_primary' | 'canary_user_allowlist' | 'canary_user_bucket';
};

export interface AiUpstreamRouter {
  readonly primaryUrl: string;
  readonly hasCanary: boolean;
  readonly canaryPercent: number;
  readonly canaryAllowlistCount: number;
  resolve(userId?: string): AiTarget;
}

export function loadCanaryConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AiCanaryConfig {
  const canaryUrl = (env.BFF_AI_CANARY_HTTP_URL ?? '').trim();
  const canaryUserIds = (env.BFF_AI_CANARY_USER_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rawPct = Number.parseInt((env.BFF_AI_CANARY_PERCENT ?? '0').trim(), 10);
  const canaryPercent = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
  return { canaryUrl, canaryUserIds, canaryPercent };
}

export function stableUserBucket(userId: string): number {
  return createHash('sha256').update(`forma:m7:canary:${userId}`).digest().readUInt32BE(0) % 100;
}

/**
 * Deterministic single-path canary router for M7 Go Model Gateway phased rollout.
 * - Stage 1: isolated accounts via explicit canaryUserIds allowlist (canaryPercent=0).
 * - Stage 2: stable user-hash bucket expansion via canaryPercent (1..100).
 * - Guarantees one turn stays pinned to a single execution path (no dual-send, no silent cross-path retry).
 */
export function createAiUpstreamRouter(primaryUrl: string, cfg?: AiCanaryConfig): AiUpstreamRouter {
  const canaryUrl = (cfg?.canaryUrl ?? '').trim();
  const allowlist = new Set((cfg?.canaryUserIds ?? []).map((s) => s.trim()).filter(Boolean));
  const rawPct = cfg?.canaryPercent ?? 0;
  const percent = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.trunc(rawPct))) : 0;
  const hasCanary = Boolean(canaryUrl) && (allowlist.size > 0 || percent > 0);

  return {
    primaryUrl,
    hasCanary,
    canaryPercent: hasCanary ? percent : 0,
    canaryAllowlistCount: hasCanary ? allowlist.size : 0,
    resolve(userId?: string): AiTarget {
      if (!hasCanary || !userId) {
        return { url: primaryUrl, lane: 'primary', reason: 'default_primary' };
      }
      if (allowlist.has(userId)) {
        return { url: canaryUrl, lane: 'canary', reason: 'canary_user_allowlist' };
      }
      if (percent >= 100 || (percent > 0 && stableUserBucket(userId) < percent)) {
        return { url: canaryUrl, lane: 'canary', reason: 'canary_user_bucket' };
      }
      return { url: primaryUrl, lane: 'primary', reason: 'default_primary' };
    },
  };
}
