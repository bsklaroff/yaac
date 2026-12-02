import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '#lib/api'
import { formatDuration, minutesUntil, resolveStartAt } from '@yaac/shared/schedule'

/** A relative age ("5m ago") from a server timestamp (UTC
 *  'YYYY-MM-DD HH:MM:SS', or an ISO instant); '' if unset or unparseable. */
export function relativeAge(utc: string | undefined): string {
  if (!utc) return ''
  const t = Date.parse(utc.includes('T') ? utc : utc.replace(' ', 'T') + 'Z')
  if (Number.isNaN(t)) return ''
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000))
  if (s < 60) return `${s}s ago`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ago`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.floor(h / 24)}d ago`
}

/**
 * Date formatters by locale and options. Building one costs about fifty
 * times as much as formatting with it, and a chat pane formats every
 * message's time each time it renders.
 */
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatter(locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify([locale, options])
  let found = formatters.get(key)
  if (!found) {
    found = new Intl.DateTimeFormat(locale, options)
    formatters.set(key, found)
  }
  return found
}

/** This browser's IANA time zone. Read afresh each call, so it follows the
 *  device; that builds a formatter, so call it once per render at most. */
export function deviceTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone
}

/** This user's time zone setting, which the settings field edits in place. */
export const timeZoneQuery = { queryKey: ['time-zone'], queryFn: () => api.config['time-zone'].$get() }

/**
 * The zone this user reads times in: the one they pinned in settings, or
 * else this device's, which is what Automatic means on the device in hand
 * (the stored zone is whichever device reported last), and what a pinned
 * zone this browser does not know falls back to. Read once per page;
 * pinning from settings updates it in place.
 */
export function useTimeZone(): string {
  const { data } = useQuery({ ...timeZoneQuery, staleTime: Infinity })
  return data?.pinned === true && data.timeZone !== null && knownZone(data.timeZone) ? data.timeZone : deviceTimeZone()
}

/** Whether this browser can format in `timeZone`. A zone pinned from another
 *  device may be newer than this browser's zone data. */
function knownZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone })
    return true
  } catch {
    return false
  }
}

/** When a chat message was sent, as its pane labels it in `timeZone`: the
 *  time of day, and the date too when it was not today there (with the year
 *  when not this one). */
export function messageTime(at: number, timeZone: string, now = Date.now()): string {
  const day = formatter('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const [sent, today] = [day.format(at), day.format(now)]
  return formatter(undefined, {
    timeZone,
    ...(sent === today ? {} : { month: 'short', day: 'numeric' }),
    ...(sent.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit',
  }).format(at)
}

/** An instant in full, with its date and zone, as a message's time shows
 *  on hover. */
export function fullTime(at: number, timeZone: string): string {
  return formatter(undefined, { timeZone, dateStyle: 'full', timeStyle: 'long' }).format(at)
}

/** The current time, refreshed every `ms`, for labels relative to now. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

/** How long from `now` until `iso`, in its two largest units ("2h 10m"),
 *  never under a minute: the server acts on a minute resync. */
export function timeUntil(iso: string, now: number): string {
  return formatDuration(Math.max(1, minutesUntil(new Date(iso), new Date(now)))).split(' ').slice(0, 2).join(' ')
}

/** Minutes as a duration box shows them (`1h30m`), which `parseDuration`
 *  reads back. */
export function durationText(minutes: number): string {
  return formatDuration(minutes).replace(/ /g, '')
}

/** An instant as a `datetime-local` value ('YYYY-MM-DDTHH:MM') in `timeZone`. */
export function zonedInputValue(iso: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(iso))
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? ''
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}

/** A `datetime-local` value read in `timeZone`, as an ISO instant. */
export function zonedInputInstant(value: string, timeZone: string): string | undefined {
  return resolveStartAt(value, timeZone, new Date())?.toISOString()
}
