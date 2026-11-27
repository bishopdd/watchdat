import { TrackedShow } from '../types/tv';
import {
  getEffectiveEpisodes,
  getEpisodeAirDate,
  formatEpisodeCode,
  stripHtml
} from './tvmaze';

const LS_REMINDERS_ENABLED = 'watchdat_air_reminders_v1';
const LS_NOTIFIED_EPISODES = 'watchdat_notified_eps_v1';

export function isAirRemindersEnabled(): boolean {
  try {
    return localStorage.getItem(LS_REMINDERS_ENABLED) === 'true';
  } catch {
    return false;
  }
}

export function setAirRemindersEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(LS_REMINDERS_ENABLED, enabled ? 'true' : 'false');
  } catch {
    // Ignore storage error
  }
}

export function isWebNotificationSupported(): boolean {
  return typeof window !== 'undefined' && 'Notification' in window;
}

export async function enableAirDateReminders(): Promise<{
  enabled: boolean;
  permission: NotificationPermission | 'unsupported';
}> {
  if (!isWebNotificationSupported()) {
    setAirRemindersEnabled(false);
    return { enabled: false, permission: 'unsupported' };
  }

  let permission = Notification.permission;
  if (permission === 'default') {
    try {
      permission = await Notification.requestPermission();
    } catch {
      permission = 'denied';
    }
  }

  const enabled = permission === 'granted';
  setAirRemindersEnabled(enabled);
  return { enabled, permission };
}

function getNotifiedMap(): Record<string, number> {
  try {
    const raw = localStorage.getItem(LS_NOTIFIED_EPISODES);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveNotifiedMap(map: Record<string, number>): void {
  try {
    // Keep only last 14 days of notification keys
    const cutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;
    const pruned: Record<string, number> = {};
    for (const [k, ts] of Object.entries(map)) {
      if (ts >= cutoff) pruned[k] = ts;
    }
    localStorage.setItem(LS_NOTIFIED_EPISODES, JSON.stringify(pruned));
  } catch {
    // Ignore storage error
  }
}

export function checkAndSendTodayAirNotifications(
  shows: TrackedShow[],
  now: Date = new Date()
): number {
  if (!isAirRemindersEnabled() || !isWebNotificationSupported()) return 0;
  if (Notification.permission !== 'granted') return 0;

  const notified = getNotifiedMap();
  const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  let sentCount = 0;

  for (const show of shows) {
    if (show.manualStatus === 'stopped') continue;

    for (const ep of getEffectiveEpisodes(show)) {
      const airDate = getEpisodeAirDate(ep);
      if (!airDate) continue;

      const isSameLocalDay =
        airDate.getFullYear() === now.getFullYear() &&
        airDate.getMonth() === now.getMonth() &&
        airDate.getDate() === now.getDate();

      if (!isSameLocalDay) continue;

      const dedupeKey = `${show.id}-${ep.id}-${todayKey}`;
      if (notified[dedupeKey]) continue;

      const timeStr = airDate.toLocaleTimeString([], {
        hour: 'numeric',
        minute: '2-digit'
      });
      const code = formatEpisodeCode(ep.season, ep.number);
      const title = `Airing Today: ${show.name} ${code}`;
      const body = `${ep.name} • ${timeStr}${show.networkName ? ` on ${show.networkName}` : ''}`;

      try {
        new Notification(title, {
          body,
          icon: show.image?.medium || './icon.svg',
          tag: dedupeKey
        });
        notified[dedupeKey] = Date.now();
        sentCount++;
      } catch {
        // Fallback through Service Worker if constructor is blocked in standalone context
        if ('serviceWorker' in navigator) {
          navigator.serviceWorker.ready
            .then((reg) =>
              reg.showNotification(title, {
                body,
                icon: show.image?.medium || './icon.svg',
                tag: dedupeKey
              })
            )
            .catch(() => {});
          notified[dedupeKey] = Date.now();
          sentCount++;
        }
      }
    }
  }

  if (sentCount > 0) {
    saveNotifiedMap(notified);
  }
  return sentCount;
}

function formatIcsUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}T` +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}Z`
  );
}

function escapeIcsText(str: string): string {
  return str
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

export function exportUpcomingIcsCalendar(
  shows: TrackedShow[],
  now: Date = new Date()
): number {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const dtStamp = formatIcsUtc(now);
  const events: string[] = [];

  for (const show of shows) {
    if (show.manualStatus === 'stopped') continue;

    for (const ep of getEffectiveEpisodes(show)) {
      const airDate = getEpisodeAirDate(ep);
      if (!airDate || airDate.getTime() < startOfToday) continue;

      const runtimeMins = ep.runtime || show.averageRuntime || 45;
      const endDate = new Date(airDate.getTime() + runtimeMins * 60 * 1000);
      const code = formatEpisodeCode(ep.season, ep.number);
      const summary = `${show.name} ${code} — ${ep.name}`;
      const descParts = [
        show.networkName ? `Network: ${show.networkName}` : '',
        ep.summary ? stripHtml(ep.summary) : ''
      ].filter(Boolean);

      events.push(
        [
          'BEGIN:VEVENT',
          `UID:watchdat-${show.id}-${ep.id}@watchdat.app`,
          `DTSTAMP:${dtStamp}`,
          `DTSTART:${formatIcsUtc(airDate)}`,
          `DTEND:${formatIcsUtc(endDate)}`,
          `SUMMARY:${escapeIcsText(summary)}`,
          descParts.length > 0 ? `DESCRIPTION:${escapeIcsText(descParts.join('\\n\\n'))}` : '',
          'BEGIN:VALARM',
          'TRIGGER:-PT30M',
          'ACTION:DISPLAY',
          `DESCRIPTION:${escapeIcsText(`${show.name} ${code} airs in 30 minutes`)}`,
          'END:VALARM',
          'END:VEVENT'
        ]
          .filter(Boolean)
          .join('\r\n')
      );
    }
  }

  if (events.length === 0) return 0;

  const icsContent = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//WatchDat//TV Air Date Calendar//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    ...events,
    'END:VCALENDAR'
  ].join('\r\n');

  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'watchdat-upcoming.ics';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return events.length;
}
