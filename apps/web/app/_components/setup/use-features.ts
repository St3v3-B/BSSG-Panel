"use client";
/** Welke functies aan staan (setup.status, openbaar). Alleen voor de UI; de server dwingt het zelf af. */
import type { FeatureFlags, FeatureKey } from "@panel/api";
import { trpc } from "@/lib/trpc";

const ALL_ON: FeatureFlags = { games: true, websites: true, databases: true, backups: true, gitDeploy: true, statusPages: true, mail: true };

/** Tijdens het laden alles aan (geen flikkerende menu's bij een gewone installatie). */
export function useFeatures(): FeatureFlags {
  const q = trpc.setup.status.useQuery(undefined, { staleTime: 60_000, retry: false });
  return q.data?.features ?? ALL_ON;
}

/** Tabblad van de serverpagina → functie. */
export const TAB_FEATURE: Partial<Record<string, FeatureKey>> = {
  players: "games",
  activity: "games",
  content: "games",
  apps: "websites",
  staging: "websites",
  deploy: "gitDeploy",
  databases: "databases",
  backups: "backups",
};

export function featureAllows(features: FeatureFlags, key: string): boolean {
  const f = TAB_FEATURE[key];
  return !f || features[f];
}
