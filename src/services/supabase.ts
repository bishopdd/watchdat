import { createClient, SupabaseClient, User } from '@supabase/supabase-js';
import { TrackedShow, WatchActivityItem } from '../types/tv';

const SUPABASE_URL = 'https://qsplvkggcifngglqqiep.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_irizvOqUqSDaQPy74BH59w_WEb3CkKz';

export const supabase: SupabaseClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true
  },
  global: {
    fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' })
  }
});

export function getSupabaseClient(): SupabaseClient {
  return supabase;
}

export async function getCurrentSessionUser(): Promise<User | null> {
  const { data } = await supabase.auth.getSession();
  return data.session?.user ?? null;
}

export async function signUpWithEmail(
  email: string,
  password: string
): Promise<{ user: User | null; needsEmailConfirmation: boolean }> {
  const { data, error } = await supabase.auth.signUp({
    email: email.trim(),
    password
  });

  if (error) throw error;
  const needsEmailConfirmation = Boolean(data.user && !data.session);
  return { user: data.user, needsEmailConfirmation };
}

export async function signInWithEmail(email: string, password: string): Promise<User> {
  const { data, error } = await supabase.auth.signInWithPassword({
    email: email.trim(),
    password
  });

  if (error) throw error;
  if (!data.user) throw new Error('Login failed.');
  return data.user;
}

export async function signOutUser(): Promise<void> {
  await supabase.auth.signOut();
}

export async function sendPasswordResetEmail(email: string): Promise<void> {
  const redirectTo =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : undefined;
  const { error } = await supabase.auth.resetPasswordForEmail(email.trim(), {
    redirectTo
  });
  if (error) throw error;
}

export async function updateUserPassword(newPassword: string): Promise<void> {
  const { error } = await supabase.auth.updateUser({ password: newPassword });
  if (error) throw error;
}

export interface CloudWatchlistRecord {
  shows: TrackedShow[];
  activity: WatchActivityItem[];
  updatedAt: string | null;
}

// Compact episode objects for fast, reliable cloud sync (avoids multi-MB HTML summary payloads)
function compactShowsForCloud(shows: TrackedShow[]): TrackedShow[] {
  return shows.map((s) => ({
    ...s,
    episodes: (s.episodes || []).map((ep) => ({
      id: ep.id,
      name: ep.name,
      season: ep.season,
      number: ep.number,
      type: ep.type,
      airdate: ep.airdate,
      airtime: ep.airtime,
      airstamp: ep.airstamp,
      runtime: ep.runtime,
      image: ep.image,
      summary: null
    }))
  }));
}

export async function pullCloudWatchlist(userId: string): Promise<CloudWatchlistRecord | null> {
  const { data, error } = await supabase
    .from('user_watchlists')
    .select('shows, activity, updated_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) {
    throw error;
  }

  if (!data) return null;

  return {
    shows: Array.isArray(data.shows) ? (data.shows as TrackedShow[]) : [],
    activity: Array.isArray(data.activity) ? (data.activity as WatchActivityItem[]) : [],
    updatedAt: data.updated_at || null
  };
}

function capActivityWithTombstones(items: WatchActivityItem[]): WatchActivityItem[] {
  const watchItems = items
    .filter((i) => i.type !== 'deleted_show' && i.episodeId !== -1)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 150);
  const tombstones = items
    .filter((i) => i.type === 'deleted_show' || i.episodeId === -1)
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, 50);
  return [...watchItems, ...tombstones].sort((a, b) => b.timestamp - a.timestamp);
}

export async function pushCloudWatchlist(
  userId: string,
  shows: TrackedShow[],
  activity: WatchActivityItem[]
): Promise<string> {
  const nowIso = new Date().toISOString();
  const compactedShows = compactShowsForCloud(shows);

  const { error } = await supabase.from('user_watchlists').upsert(
    {
      user_id: userId,
      shows: compactedShows,
      activity: capActivityWithTombstones(activity),
      updated_at: nowIso
    },
    { onConflict: 'user_id' }
  );

  if (error) {
    throw error;
  }

  return nowIso;
}

function mergeEpisodesPreservingSummaries(
  localEpisodes: TrackedShow['episodes'],
  cloudEpisodes: TrackedShow['episodes']
): TrackedShow['episodes'] {
  const base = (localEpisodes?.length || 0) >= (cloudEpisodes?.length || 0) ? localEpisodes : cloudEpisodes;
  const other = base === localEpisodes ? cloudEpisodes : localEpisodes;
  const summaryMap = new Map<number, string>();
  for (const ep of other || []) {
    if (ep.summary) summaryMap.set(ep.id, ep.summary);
  }
  return (base || []).map((ep) => ({
    ...ep,
    summary: ep.summary || summaryMap.get(ep.id) || null
  }));
}

export function mergeLocalAndCloudWatchlists(
  localShows: TrackedShow[],
  cloudShows: TrackedShow[],
  localActivity: WatchActivityItem[],
  cloudActivity: WatchActivityItem[]
): { mergedShows: TrackedShow[]; mergedActivity: WatchActivityItem[] } {
  const activityMap = new Map<string, WatchActivityItem>();
  for (const item of [...cloudActivity, ...localActivity]) {
    if (item && item.id) {
      const existingItem = activityMap.get(item.id);
      if (!existingItem || item.timestamp >= existingItem.timestamp) {
        activityMap.set(item.id, item);
      }
    }
  }
  const mergedActivity = capActivityWithTombstones(Array.from(activityMap.values()));

  // Track latest deletion tombstone per showId so deleted shows don't resurrect across devices
  const deletedAtByShowId = new Map<number, number>();
  for (const item of mergedActivity) {
    if (item.type === 'deleted_show' || item.episodeId === -1) {
      const prev = deletedAtByShowId.get(item.showId) || 0;
      if (item.timestamp > prev) {
        deletedAtByShowId.set(item.showId, item.timestamp);
      }
    }
  }

  const isDeletedAfterUpdate = (s: TrackedShow): boolean => {
    const deletedAt = deletedAtByShowId.get(s.id);
    if (!deletedAt) return false;
    const latestTouch = Math.max(s.addedAt || 0, s.lastUpdated || 0, s.progressUpdatedAt || 0);
    return deletedAt > latestTouch;
  };

  const showMap = new Map<number, TrackedShow>();

  // Seed with cloud shows first
  for (const cShow of cloudShows) {
    if (cShow && typeof cShow.id === 'number' && !isDeletedAfterUpdate(cShow)) {
      showMap.set(cShow.id, cShow);
    }
  }

  // Merge local shows on top (respecting explicit unchecks via unwatchedEpisodeIds & timestamps)
  for (const lShow of localShows) {
    if (!lShow || typeof lShow.id !== 'number' || isDeletedAfterUpdate(lShow)) continue;
    const existing = showMap.get(lShow.id);
    if (!existing) {
      showMap.set(lShow.id, lShow);
    } else {
      const lProgTs = lShow.progressUpdatedAt || lShow.lastUpdated || 0;
      const eProgTs = existing.progressUpdatedAt || existing.lastUpdated || 0;
      const isLocalProgressNewer = lProgTs >= eProgTs;
      const newerProg = isLocalProgressNewer ? lShow : existing;
      const olderProg = isLocalProgressNewer ? existing : lShow;

      const watchedSet = new Set<number>([
        ...(existing.watchedEpisodeIds || []),
        ...(lShow.watchedEpisodeIds || [])
      ]);

      // Apply explicit unchecks from the newer progress snapshot
      for (const id of newerProg.unwatchedEpisodeIds || []) {
        watchedSet.delete(id);
      }
      // Apply older explicit unchecks unless the newer side re-checked them after olderProg's timestamp
      const newerWatchedSet = new Set(newerProg.watchedEpisodeIds || []);
      for (const id of olderProg.unwatchedEpisodeIds || []) {
        const reCheckedMoreRecently =
          newerWatchedSet.has(id) &&
          (newerProg.progressUpdatedAt || newerProg.lastUpdated || 0) >
            (olderProg.progressUpdatedAt || olderProg.lastUpdated || 0);
        if (!reCheckedMoreRecently) {
          watchedSet.delete(id);
        }
      }

      const mergedUnwatched = Array.from(
        new Set([
          ...(newerProg.unwatchedEpisodeIds || []),
          ...(olderProg.unwatchedEpisodeIds || [])
        ])
      ).filter((id) => !watchedSet.has(id));

      const baseShow =
        (lShow.episodes?.length || 0) >= (existing.episodes?.length || 0) ? lShow : existing;
      const isLocalNewer = (lShow.lastUpdated || 0) >= (existing.lastUpdated || 0);
      const newerShow = isLocalNewer ? lShow : existing;

      showMap.set(lShow.id, {
        ...baseShow,
        episodes: mergeEpisodesPreservingSummaries(lShow.episodes, existing.episodes),
        manualStatus: newerShow.manualStatus ?? lShow.manualStatus ?? 'auto',
        watchedEpisodeIds: Array.from(watchedSet),
        unwatchedEpisodeIds: mergedUnwatched.length > 0 ? mergedUnwatched : undefined,
        userRating: newerShow.userRating ?? lShow.userRating ?? existing.userRating,
        userNotes: newerShow.userNotes ?? lShow.userNotes ?? existing.userNotes,
        favorite: newerShow.favorite ?? Boolean(lShow.favorite || existing.favorite),
        lastUpdated: Math.max(lShow.lastUpdated || 0, existing.lastUpdated || 0),
        progressUpdatedAt: Math.max(lProgTs, eProgTs) || undefined,
        lastWatchedAt: Math.max(lShow.lastWatchedAt || 0, existing.lastWatchedAt || 0) || undefined
      });
    }
  }

  const mergedShows = Array.from(showMap.values()).sort((a, b) => {
    const aTime = a.lastWatchedAt || a.addedAt || 0;
    const bTime = b.lastWatchedAt || b.addedAt || 0;
    return bTime - aTime;
  });

  return { mergedShows, mergedActivity };
}

export function hasShowsChanged(a: TrackedShow[], b: TrackedShow[]): boolean {
  if (a.length !== b.length) return true;
  const mapB = new Map<number, TrackedShow>();
  for (const s of b) mapB.set(s.id, s);

  for (const sa of a) {
    const sb = mapB.get(sa.id);
    if (!sb) return true;
    if (
      sa.manualStatus !== sb.manualStatus ||
      (sa.lastUpdated || 0) !== (sb.lastUpdated || 0) ||
      (sa.progressUpdatedAt || 0) !== (sb.progressUpdatedAt || 0) ||
      Boolean(sa.favorite) !== Boolean(sb.favorite) ||
      (sa.userRating ?? 0) !== (sb.userRating ?? 0) ||
      (sa.userNotes || '') !== (sb.userNotes || '') ||
      sa.watchedEpisodeIds.length !== sb.watchedEpisodeIds.length ||
      (sa.unwatchedEpisodeIds?.length || 0) !== (sb.unwatchedEpisodeIds?.length || 0)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Safely pulls from Supabase, merges with local shows/activity, and pushes back
 * to Supabase only when changes exist.
 */
export async function syncWithCloudSafe(
  userId: string,
  localShows: TrackedShow[],
  localActivity: WatchActivityItem[]
): Promise<{
  mergedShows: TrackedShow[];
  mergedActivity: WatchActivityItem[];
  syncedAt: string;
}> {
  const cloudRecord = await pullCloudWatchlist(userId);
  const cloudShows = cloudRecord?.shows || [];
  const cloudActivity = cloudRecord?.activity || [];

  const { mergedShows, mergedActivity } = mergeLocalAndCloudWatchlists(
    localShows,
    cloudShows,
    localActivity,
    cloudActivity
  );

  const shouldPush =
    !cloudRecord ||
    hasShowsChanged(cloudShows, mergedShows) ||
    mergedActivity.length !== cloudActivity.length;

  let syncedAt = cloudRecord?.updatedAt || new Date().toISOString();
  if (shouldPush) {
    syncedAt = await pushCloudWatchlist(userId, mergedShows, mergedActivity);
  }

  return {
    mergedShows,
    mergedActivity,
    syncedAt
  };
}
