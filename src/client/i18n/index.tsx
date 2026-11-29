import { createContext, type ReactNode, useContext, useEffect } from 'react'
import { type Dict, type DictKey, en } from './en'

export type { DictKey }

export type Translate = (
  key: DictKey,
  vars?: Record<string, string | number>,
) => string

type I18n = { t: Translate }

const dict: Dict = en

// "{count|item|items}" picks a word by the number; "{count}" inserts it.
const t: Translate = (key, vars) =>
  dict[key]
    .replace(
      /\{(\w+)\|([^|}]*)\|([^}]*)\}/g,
      (match, name: string, one: string, other: string) =>
        vars && name in vars
          ? Number(vars[name]) === 1
            ? one
            : other
          : match,
    )
    .replace(/\{(\w+)\}/g, (match, name: string) =>
      vars && name in vars ? String(vars[name]) : match,
    )

const VALUE: I18n = { t }

const I18nContext = createContext<I18n | null>(null)

export function I18nProvider({ children }: { children: ReactNode }) {
  useEffect(() => {
    document.documentElement.lang = 'en'
  }, [])

  return <I18nContext value={VALUE}>{children}</I18nContext>
}

export function useI18n(): I18n {
  const value = useContext(I18nContext)
  if (!value) throw new Error('useI18n outside I18nProvider')
  return value
}

const TIME_ZONE = 'Asia/Jakarta'

const clock = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
})
const clockWithSeconds = new Intl.DateTimeFormat('en-GB', {
  timeZone: TIME_ZONE,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
})

export function formatTime(at: number, withSeconds = false) {
  return (withSeconds ? clockWithSeconds : clock).format(at)
}

const dayFormat = new Intl.DateTimeFormat('en', {
  dateStyle: 'medium',
  timeZone: 'UTC',
})

/** A `YYYY-MM-DD` service day, e.g. "Oct 20, 2026". */
export function formatDay(day: string) {
  const date = new Date(`${day}T00:00:00Z`)
  if (Number.isNaN(date.getTime())) return day
  return dayFormat.format(date)
}

const rupiah = new Intl.NumberFormat('id-ID', {
  style: 'currency',
  currency: 'IDR',
  maximumFractionDigits: 0,
})

/** Whole minutes; anything under one reads "< 1 min" rather than "0 min". */
export function formatMinutes(min: number, t: Translate) {
  return min < 1 ? t('underAMinute') : t('minutes', { min })
}

export function formatIdr(amount: number) {
  return rupiah.format(amount)
}
