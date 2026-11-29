import type { BoardOrder } from '../../shared/board'
import type { MenuItem } from '../../shared/menu'
import type { Translate } from '../i18n'
import type { TicketLine } from '../ticket'

/**
 * Kitchens created before the interface went English-only were seeded with
 * Indonesian labels. Those exact seeded labels are shown in English; anything
 * an owner typed is left as written.
 */
const LEGACY_LABELS: readonly [en: string, legacy: string][] = [
  ['Food', 'Makanan'],
  ['Snacks', 'Camilan'],
  ['Drinks', 'Minuman'],
  ['Spice level', 'Level pedas'],
  ['Not spicy', 'Tidak pedas'],
  ['Medium spicy', 'Pedas sedang'],
  ['Extra spicy', 'Extra pedas'],
  ['Extra spicy', 'Ekstra pedas'],
  ['Add-ons', 'Tambahan'],
  ['Fried egg', 'Telur ceplok'],
  ['No onions', 'Tanpa bawang'],
  ['Sambal on the side', 'Sambal terpisah'],
  ['No sambal', 'Tanpa sambal'],
  ['Rice', 'Nasi'],
  ['Half rice', 'Nasi setengah'],
  ['Extra rice', 'Tambah nasi'],
  ['Sauce', 'Saus'],
  ['Sauce on the side', 'Saus terpisah'],
  ['No sauce', 'Tanpa saus'],
  ['Rice cake', 'Lontong'],
  ['No rice cake', 'Tanpa lontong'],
  ['No celery', 'Tanpa seledri'],
  ['Boiled egg', 'Telur rebus'],
  ['Sugar', 'Gula'],
  ['Normal sugar', 'Gula normal'],
  ['Less sugar', 'Sedikit gula'],
  ['No sugar', 'Tanpa gula'],
  ['Ice', 'Es'],
  ['No ice', 'Tanpa es'],
  ['Temperature', 'Suhu'],
  ['Iced', 'Dingin'],
  ['Hot', 'Panas'],
  ['Steamed rice', 'Nasi putih'],
  ['Coconut rice', 'Nasi uduk'],
  ['No rice', 'Tanpa nasi'],
  ['Crackers', 'Kerupuk'],
  ['Extra shot', 'Tambahan espresso'],
  ['Oat milk', 'Susu oat'],
  ['Choice', 'Pilihan'],
]

const TO_EN = new Map(
  LEGACY_LABELS.map(([en, legacy]) => [legacy.toLowerCase(), en]),
)

/** Shows legacy seeded category and modifier labels in English; custom text stays as-is. */
export function localizeMenuText(text: string): string {
  return TO_EN.get(text.trim().toLowerCase()) ?? text
}

/** Localizes a menu item's category and modifier labels while keeping its dish name intact. */
export function localizeMenuItem<T extends MenuItem>(item: T): T {
  return {
    ...item,
    category: localizeMenuText(item.category),
    modifierGroups: item.modifierGroups.map((group) => ({
      ...group,
      name: localizeMenuText(group.name),
      options: group.options.map((opt) => ({
        ...opt,
        name: localizeMenuText(opt.name),
      })),
    })),
  }
}

/** Shows default table labels, including legacy seeded ones, as `Table N`. */
export function localizeTable(label: string, t: Translate): string {
  return label.replace(
    /^(?:Meja|Table)\s+(\d+)$/i,
    (_, n: string) => `${t('table')} ${n}`,
  )
}

/** Shows the legacy seeded sample staff name in English; real staff names are untouched. */
export function localizeStaff(name: string): string {
  return name === 'Staf Contoh' ? 'Sample Staff' : name
}

export function whereLabel(order: BoardOrder, t: Translate) {
  return order.takeaway
    ? t('takeaway')
    : order.table
      ? localizeTable(order.table, t)
      : t('table')
}

/** Whole minutes since `since`, never negative. */
export function minutesSince(since: number, now: number) {
  return Math.floor(Math.max(0, now - since) / 60_000)
}

export function boardLines(order: BoardOrder): TicketLine[] {
  return order.lines.map((line) => ({
    key: line.id,
    ...line,
    modifiers: line.modifiers.map((m) => localizeMenuText(m)),
  }))
}

/** Shows legacy table labels inside change summaries as `Table N`. */
export function localizeSummary(summary: string): string {
  return summary.replace(/\bMeja\s+(\d+)\b/g, 'Table $1')
}
