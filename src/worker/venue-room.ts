import { DurableObject } from 'cloudflare:workers'
import { eq, inArray } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/durable-sqlite'
import { migrate } from 'drizzle-orm/durable-sqlite/migrator'
import { z } from 'zod'
import {
  ACTIVE_STATUSES,
  type BoardMessage,
  isFinished,
  renderedMessageSchema,
  type Settings,
  type TvAction,
  type TvControl,
} from '../shared/board'
import type { Command, CommandResult } from '../shared/commands'
import type { Approve, Challenge, Poll } from '../shared/devices'
import type { DeleteHistory, ExportRow, History } from '../shared/history'
import type {
  AdminMenuItem,
  AdminTable,
  MenuItem,
  MenuItemInput,
  MenuPatch,
  Table,
  TableInput,
} from '../shared/menu'
import type { MenuImport } from '../shared/menu-import'
import {
  type CreateOrder,
  type CreateOrderResult,
  ROLES,
  type Role,
} from '../shared/order'
import {
  type AdminStaff,
  STAFF_LIMITS,
  type StaffInput,
  type StaffLogin,
  type StaffMember,
} from '../shared/staff'
import {
  hashSecret,
  randomCode,
  randomHex,
  safeEqual,
  sameSecret,
  secretMatches,
  sha256Hex,
} from './auth/crypto'
import { applyReceipts, buildBoard } from './board'
import {
  bumpRev,
  type Db,
  getMeta,
  getRev,
  getSettings,
  jakartaDate,
  rollServiceDay,
  schema,
  setMeta,
  setSettings,
} from './db'
import migrations from './db/migrations/migrations'
import {
  allowAttempt,
  approveChallenge,
  type Credentials,
  ENROLL_TTL_MS,
  insertChallenge,
  isLockedOut,
  listDevices,
  liveChallenges,
  pollChallenge,
  revokeDevice,
  touchDevice,
  unauthenticated,
} from './devices'
import { cleanup, dayHistory, deleteFinished, exportRows } from './history'
import {
  activeTables,
  adminMenu,
  adminTables,
  deleteMenuItem,
  importMenu,
  patchMenu,
  saveMenuItem,
  saveTable,
  visibleMenu,
} from './menu'
import {
  type Actor,
  createOrder,
  type Failure,
  fail,
  ok,
  orderHistory,
  type Result,
  runCommand,
} from './orders'
import {
  adminStaff,
  canSignIn,
  hashPin,
  PIN_TRIES,
  pinKeys,
  pinMatches,
  pinTag,
  saveStaff,
  staffForRole,
  staffRow,
} from './staff'

const DAY_MS = 24 * 60 * 60 * 1000
const MINUTE_MS = 60 * 1000
const MAX_CLIENT_MESSAGE = 16 * 1024
const RECEIPT_GAP_MS = 500
/** Wrong admin passwords one kitchen takes in a day, from all addresses together. */
export const ADMIN_WRONG_PER_DAY = 50
const ADMIN_DAY_KEY = 'admin-login-day'
/** Pairing codes one kitchen keeps open at once. */
export const MAX_LIVE_CHALLENGES = 20
/** Pairing codes one kitchen hands out per ten minutes, from all addresses together. */
export const ENROLL_PER_ROOM = 60
/** WebSocket close code sent to a revoked device. */
export const CLOSE_REVOKED = 4001

const attachmentSchema = z.object({
  deviceId: z.string(),
  role: z.enum(ROLES),
})

const ADMIN_ACTOR: Actor = {
  role: 'manager',
  deviceId: 'admin',
  staffId: null,
  managerUser: 'admin',
}

/** The Worker forwards socket credentials in headers only it can set. */
function socketCredentials(headers: Headers): Credentials {
  const epoch = headers.get('x-kds-admin')
  if (epoch) return { kind: 'admin', epoch }
  const deviceId = headers.get('x-kds-device-id')
  const secret = headers.get('x-kds-device-secret')
  return deviceId && secret
    ? { kind: 'device', deviceId, secret }
    : { kind: 'none' }
}

/** Cleanup runs daily at 04:00 Jakarta time (21:00 UTC), outside service. */
export function nextCleanupAt(now: number) {
  const next = new Date(now)
  next.setUTCHours(21, 0, 0, 0)
  if (next.getTime() <= now) next.setTime(next.getTime() + DAY_MS)
  return next.getTime()
}

export class VenueRoom extends DurableObject<Env> {
  private db: Db
  private instanceStartedAt = Date.now()
  // Lost on hibernation, which only resets the TV to page 1 and unpaused.
  private tvControl: TvControl = { paused: false, page: 0 }
  /** Last receipt write per TV; a TV sends at most one a second, so more is noise. */
  private lastReceiptAt = new Map<string, number>()
  /** Rooms named `venue:<slug>` belong to a kitchen the super admin created. */
  private readonly tenant: boolean
  private provisioned = true

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.db = drizzle(ctx.storage, { schema })
    this.tenant = (ctx.id.name ?? '').startsWith('venue:')
    // Answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair('ping', 'pong'),
    )
    ctx.blockConcurrencyWhile(async () => {
      // A kitchen nobody created stays empty, so probing addresses writes nothing.
      if (this.tenant && !this.hasTables()) {
        this.provisioned = false
        return
      }
      await this.setUp()
      if (this.tenant)
        this.provisioned = getMeta(this.db, 'provisioned') === '1'
    })
  }

  private hasTables() {
    return (
      this.ctx.storage.sql
        .exec(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
        )
        .toArray().length > 0
    )
  }

  private async setUp() {
    migrate(this.db, migrations)
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(nextCleanupAt(Date.now()))
    }
  }

  /** A kitchen the super admin never created answers 404 to everyone. */
  private missing(): Failure | null {
    return this.provisioned
      ? null
      : fail(404, 'not_found', 'This kitchen was not found.')
  }

  /** Why this kitchen answers nobody right now, if it doesn't. */
  private closed(): Failure | null {
    const missing = this.missing()
    if (missing) return missing
    if (getMeta(this.db, 'disabled') === '1') {
      return fail(403, 'forbidden', 'This kitchen is currently disabled.')
    }
    return null
  }

  /** The super admin creates the kitchen: tables, sample menu, name, admin password. */
  async provision(input: {
    name: string
    adminPassword: string
  }): Promise<Result<{ name: string }>> {
    if (!this.tenant || this.provisioned) {
      return fail(409, 'operation_conflict', 'This address is already in use.')
    }
    await this.setUp()
    const password = await hashAdminPassword(input.adminPassword)
    this.ctx.storage.transactionSync(() => {
      setMeta(this.db, 'venue_name', input.name)
      setMeta(this.db, 'admin_password', password)
      setMeta(this.db, 'provisioned', '1')
    })
    this.provisioned = true
    return ok({ name: input.name })
  }

  /**
   * Super admin or owner: the new admin password works at once, everyone
   * signed in as admin is signed out, and a day's lockout from wrong
   * passwords is lifted.
   */
  async setAdminPassword(password: string): Promise<Result<null>> {
    const missing = this.missing()
    if (missing) return missing
    const hashed = await hashAdminPassword(password)
    this.ctx.storage.transactionSync(() => {
      setMeta(this.db, 'admin_password', hashed)
      this.clearAdminLockout()
      this.newAdminEpoch()
    })
    return ok(null)
  }

  /**
   * The owner changed: every admin is signed out and the admin password is
   * replaced by a random one nobody knows, so whoever knew the old one is
   * locked out. The new owner gets in through the site and sets a password.
   */
  async resetAdminAccess(): Promise<Result<null>> {
    const missing = this.missing()
    if (missing) return missing
    const hashed = await hashAdminPassword(randomHex(32))
    this.ctx.storage.transactionSync(() => {
      setMeta(this.db, 'admin_password', hashed)
      this.clearAdminLockout()
      this.newAdminEpoch()
    })
    return ok(null)
  }

  private clearAdminLockout() {
    this.db
      .delete(schema.rateLimits)
      .where(eq(schema.rateLimits.key, ADMIN_DAY_KEY))
      .run()
  }

  /** Super admin: a disabled kitchen refuses every screen until switched back on. */
  async setDisabled(disabled: boolean): Promise<Result<null>> {
    const missing = this.missing()
    if (missing) return missing
    setMeta(this.db, 'disabled', disabled ? '1' : '0')
    if (disabled) {
      this.newAdminEpoch()
      for (const ws of this.ctx.getWebSockets()) ws.close(1008, 'disabled')
    }
    return ok(null)
  }

  /** Signs out every admin cookie of this kitchen, open admin pages included. */
  private newAdminEpoch() {
    setMeta(this.db, 'admin_epoch', randomHex(4))
    for (const ws of this.ctx.getWebSockets(`device:${ADMIN_ACTOR.deviceId}`)) {
      ws.close(1008, 'signed out')
    }
  }

  private adminEpoch() {
    return getMeta(this.db, 'admin_epoch') ?? '0'
  }

  /**
   * Gate for admin-only calls. The Worker checks only the cookie's signature,
   * so the room refuses a closed kitchen and an epoch a password change or
   * switch-off has retired.
   */
  private adminRefused(credentials: Credentials): Failure | null {
    const closed = this.closed()
    if (closed) return closed
    const current =
      credentials.kind === 'admin' &&
      safeEqual(credentials.epoch, this.adminEpoch())
    return current ? null : unauthenticated()
  }

  /** Admin sign-in for this kitchen; the original kitchen falls back to the secret. */
  async adminLogin(
    ipHash: string,
    password: string,
  ): Promise<Result<{ epoch: string }>> {
    const closed = this.closed()
    if (closed) return closed
    // Counted before checking, so a correct guess after the limit still fails.
    if (!this.allowAttempt(`admin-login:${ipHash}`, 5, MINUTE_MS)) {
      return fail(429, 'rate_limited', 'Too many attempts. Wait one minute.')
    }
    // Guesses from many addresses share one daily cap of misses, like staff
    // PINs. The owner still gets in from the site, and a new password lifts it.
    const now = Date.now()
    if (
      isLockedOut(this.db, ADMIN_DAY_KEY, ADMIN_WRONG_PER_DAY, DAY_MS, now)
    ) {
      return fail(
        429,
        'rate_limited',
        'Too many wrong passwords today. Open the kitchen from your account instead.',
      )
    }
    const stored = getMeta(this.db, 'admin_password')
    const matches = stored
      ? await adminPasswordMatches(stored, password)
      : !this.tenant && (await envPasswordMatches(this.env, password))
    if (!matches) {
      this.ctx.storage.transactionSync(() =>
        allowAttempt(this.db, ADMIN_DAY_KEY, ADMIN_WRONG_PER_DAY, DAY_MS, now),
      )
      return fail(401, 'unauthenticated', 'Wrong password.')
    }
    return ok({ epoch: this.adminEpoch() })
  }

  /** Super admin: the name shown on this kitchen's admin page. */
  async rename(name: string): Promise<Result<null>> {
    const missing = this.missing()
    if (missing) return missing
    setMeta(this.db, 'venue_name', name)
    return ok(null)
  }

  /** Super admin changed the owner: whoever was signed in as admin starts over. */
  async signOutAdmins(): Promise<Result<null>> {
    const missing = this.missing()
    if (missing) return missing
    this.newAdminEpoch()
    return ok(null)
  }

  /** The owner arrives from the site with a handoff the Worker already checked. */
  async adminHandoff(): Promise<Result<{ epoch: string }>> {
    const closed = this.closed()
    if (closed) return closed
    return ok({ epoch: this.adminEpoch() })
  }

  /** The signed-in admin's kitchen name; refused once the kitchen is closed. */
  async adminSession(
    credentials: Credentials,
  ): Promise<Result<{ venueName: string | null }>> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok({ venueName: getMeta(this.db, 'venue_name') ?? null })
  }

  async alarm() {
    if (!this.provisioned) return
    this.ctx.storage.transactionSync(() => cleanup(this.db, Date.now()))
    await this.ctx.storage.setAlarm(nextCleanupAt(Date.now()))
  }

  /** WebSocket upgrade. The Worker checked the origin; the room checks who it is. */
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response('Expected websocket', { status: 426 })
    }
    const actor = await this.authenticate(socketCredentials(request.headers))
    if (!actor) return new Response('Unauthenticated', { status: 401 })

    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, [actor.role, `device:${actor.deviceId}`])
    server.serializeAttachment({ deviceId: actor.deviceId, role: actor.role })
    this.ctx.storage.transactionSync(() =>
      touchDevice(this.db, actor.deviceId, Date.now()),
    )
    if (actor.role === 'tv') {
      // tvCount changed, so everyone gets a new board (this socket included).
      this.write(() => bumpRev(this.db))
    } else {
      server.send(JSON.stringify(this.board()))
    }
    return new Response(null, { status: 101, webSocket: client })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const attachment = attachmentSchema.safeParse(ws.deserializeAttachment())
    // Only a TV sends anything besides "ping" (answered by the runtime).
    if (!attachment.success || attachment.data.role !== 'tv') {
      ws.close(1003, 'Unsupported message')
      return
    }
    if (typeof message !== 'string' || message.length > MAX_CLIENT_MESSAGE) {
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(message)
    } catch {
      return
    }
    const rendered = renderedMessageSchema.safeParse(parsed)
    if (!rendered.success) return
    const { deviceId } = attachment.data
    const now = Date.now()
    if (now - (this.lastReceiptAt.get(deviceId) ?? 0) < RECEIPT_GAP_MS) return
    this.lastReceiptAt.set(deviceId, now)
    this.write(() => {
      if (applyReceipts(this.db, deviceId, rendered.data.items, Date.now())) {
        bumpRev(this.db)
      }
    })
  }

  async webSocketClose(ws: WebSocket) {
    const attachment = attachmentSchema.safeParse(ws.deserializeAttachment())
    if (!attachment.success) return
    const { deviceId, role } = attachment.data
    this.ctx.storage.transactionSync(() =>
      touchDevice(this.db, deviceId, Date.now()),
    )
    if (role === 'tv') this.write(() => bumpRev(this.db))
  }

  async session(
    credentials: Credentials,
  ): Promise<Result<{ role: Role; label: string; staff: StaffMember | null }>> {
    const closed = this.closed()
    if (closed) return closed
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    const device = this.db
      .select({ label: schema.devices.label })
      .from(schema.devices)
      .where(eq(schema.devices.id, actor.deviceId))
      .get()
    const staff = actor.staffId ? staffRow(this.db, actor.staffId) : undefined
    return ok({
      role: actor.role,
      label: device?.label ?? 'Admin',
      staff: staff ? { id: staff.id, name: staff.name } : null,
    })
  }

  /** Names a device may sign in as; empty for the TV. */
  async listStaff(
    credentials: Credentials,
  ): Promise<Result<{ staff: StaffMember[] }>> {
    const actor = await this.authenticate(credentials)
    if (!actor || credentials.kind !== 'device') return unauthenticated()
    return ok({ staff: staffForRole(this.db, actor.role) })
  }

  /** Checks a PIN; the Worker turns success into a device-bound cookie. */
  async staffLogin(
    credentials: Credentials,
    input: StaffLogin,
  ): Promise<Result<{ staff: StaffMember; deviceId: string; pinTag: string }>> {
    const actor = await this.authenticate(credentials)
    if (!actor || credentials.kind !== 'device') return unauthenticated()
    const keys = pinKeys(input.staffId, actor.deviceId)
    const now = Date.now()
    // Only a device that could sign this person in spends their attempts, so
    // a kitchen phone cannot lock out a waiter and made-up ids write nothing.
    const row = staffRow(this.db, input.staffId)
    const target = row && canSignIn(row, actor.role) ? row : undefined
    const locked = (key: string, limit: number) =>
      isLockedOut(this.db, key, limit, DAY_MS, now)
    // Short windows count every try, before the hash; daily caps count misses.
    const allowed =
      !locked(keys.deviceDay, PIN_TRIES.deviceWrongPerDay) &&
      !(target && locked(keys.staffDay, PIN_TRIES.staffWrongPerDay)) &&
      this.allowAttempt(keys.device, PIN_TRIES.device, MINUTE_MS) &&
      (!target ||
        this.allowAttempt(keys.staff, PIN_TRIES.staff, PIN_TRIES.staffWindowMs))
    if (!allowed) {
      return fail(429, 'rate_limited', 'Too many attempts. Please wait.')
    }
    if (!target || !(await pinMatches(target, input.pin))) {
      this.ctx.storage.transactionSync(() => {
        const miss = (key: string, limit: number) =>
          allowAttempt(this.db, key, limit, DAY_MS, now)
        miss(keys.deviceDay, PIN_TRIES.deviceWrongPerDay)
        if (target) miss(keys.staffDay, PIN_TRIES.staffWrongPerDay)
      })
      return fail(401, 'unauthenticated', 'Wrong name or PIN.')
    }
    this.ctx.storage.transactionSync(() =>
      this.db
        .delete(schema.rateLimits)
        .where(eq(schema.rateLimits.key, keys.staff))
        .run(),
    )
    return ok({
      staff: { id: target.id, name: target.name },
      deviceId: actor.deviceId,
      pinTag: pinTag(target),
    })
  }

  /** One service day for the admin; today (Jakarta) when no day is given. */
  history(credentials: Credentials, day: string | undefined): Result<History> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok(dayHistory(this.db, day ?? jakartaDate(Date.now())))
  }

  /** Deletes finished orders; open screens drop any they still show. */
  deleteHistory(
    credentials: Credentials,
    input: DeleteHistory,
  ): Result<{ deleted: number; rev: number }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    if (input.orderId !== undefined) {
      const order = this.db
        .select({ day: schema.orders.serviceDay, status: schema.orders.status })
        .from(schema.orders)
        .where(eq(schema.orders.id, input.orderId))
        .get()
      if (!order || order.day !== input.day) {
        return fail(404, 'not_found', 'Order not found.')
      }
      if (!isFinished(order.status)) {
        return fail(
          409,
          'invalid_transition',
          'Order is still in progress. Cancel it from Overview first.',
        )
      }
    }
    return this.write(() => {
      const deleted = deleteFinished(this.db, input.day, input.orderId)
      return ok({
        deleted,
        rev: deleted > 0 ? bumpRev(this.db) : getRev(this.db),
      })
    })
  }

  exportRows(
    credentials: Credentials,
    from: string,
    to: string,
  ): Result<{ rows: ExportRow[] }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok({ rows: exportRows(this.db, from, to) })
  }

  adminStaff(credentials: Credentials): Result<{ staff: AdminStaff[] }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok({ staff: adminStaff(this.db) })
  }

  /** Creates the staff member when `id` is null, otherwise replaces it. */
  async saveStaff(
    credentials: Credentials,
    id: string | null,
    input: StaffInput,
  ): Promise<Result<{ staff: AdminStaff }>> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    if (id === null && adminStaff(this.db).length >= STAFF_LIMITS.maxPerVenue) {
      return this.staffLimitReached()
    }
    const pin = input.pin ? await hashPin(input.pin) : null
    // Counted again in the same transaction as the insert: two requests can
    // both pass the check above while their PINs are hashed.
    const staff = this.ctx.storage.transactionSync(() => {
      if (
        id === null &&
        adminStaff(this.db).length >= STAFF_LIMITS.maxPerVenue
      ) {
        return 'full' as const
      }
      return saveStaff(this.db, id, input, pin, Date.now())
    })
    if (staff === 'full') return this.staffLimitReached()
    if (!staff) return fail(404, 'not_found', 'Staff member not found.')
    return ok({ staff }, id === null ? 201 : 200)
  }

  private staffLimitReached(): Failure {
    return fail(
      409,
      'limit_reached',
      `At most ${STAFF_LIMITS.maxPerVenue} staff members on the Free plan.`,
    )
  }

  async getBoard(credentials: Credentials): Promise<Result<BoardMessage>> {
    if (!(await this.authenticate(credentials))) return unauthenticated()
    return ok(this.board())
  }

  async getMenu(
    credentials: Credentials,
  ): Promise<Result<{ items: MenuItem[] }>> {
    if (!(await this.authenticate(credentials))) return unauthenticated()
    return ok({ items: visibleMenu(this.db) })
  }

  async getTables(
    credentials: Credentials,
  ): Promise<Result<{ tables: Table[] }>> {
    if (!(await this.authenticate(credentials))) return unauthenticated()
    return ok({ tables: activeTables(this.db) })
  }

  async createOrder(
    credentials: Credentials,
    input: CreateOrder,
    receivedAt: number,
  ): Promise<Result<CreateOrderResult>> {
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    const signedOut = this.staffRequired(actor)
    if (signedOut) return signedOut
    const payloadHash = await sha256Hex(JSON.stringify(input))
    return this.write(() =>
      createOrder(this.db, actor, input, {
        payloadHash,
        now: Date.now(),
        receivedAt,
      }),
    )
  }

  async command(
    credentials: Credentials,
    orderId: string,
    command: Command,
    receivedAt: number,
  ): Promise<Result<CommandResult>> {
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    const signedOut = this.staffRequired(actor)
    if (signedOut) return signedOut
    const payloadHash = await sha256Hex(JSON.stringify({ orderId, command }))
    return this.write(() =>
      runCommand(this.db, actor, orderId, command, {
        payloadHash,
        now: Date.now(),
        receivedAt,
      }),
    )
  }

  async getOrder(credentials: Credentials, orderId: string) {
    if (!(await this.authenticate(credentials))) return unauthenticated()
    return orderHistory(this.db, orderId)
  }

  /** The kitchen stops or restarts the TV's paging, or shows one page. */
  async controlTv(
    credentials: Credentials,
    action: TvAction,
  ): Promise<Result<{ tvControl: TvControl; rev: number }>> {
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    if (actor.role !== 'kitchen' && actor.role !== 'manager') {
      return fail(403, 'forbidden', 'This role cannot control the TV.')
    }
    const signedOut = this.staffRequired(actor)
    if (signedOut) return signedOut
    this.tvControl =
      action.action === 'page'
        ? { ...this.tvControl, page: action.page }
        : { ...this.tvControl, paused: action.action === 'pause' }
    const rev = this.write(() => bumpRev(this.db))
    return ok({ tvControl: this.tvControl, rev })
  }

  /** Opening on a new date restarts ticket numbers at A-001. */
  async openServiceDay(
    credentials: Credentials,
  ): Promise<Result<{ serviceDay: string; rev: number }>> {
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    if (actor.role !== 'manager')
      return fail(403, 'forbidden', 'Managers only.')
    return this.write(() => {
      const today = rollServiceDay(this.db, Date.now())
      setMeta(this.db, 'service_open', '1')
      return ok({ serviceDay: today, rev: bumpRev(this.db) })
    })
  }

  async closeServiceDay(
    credentials: Credentials,
    force: boolean,
  ): Promise<Result<{ serviceDay: string; rev: number }>> {
    const actor = await this.authenticate(credentials)
    if (!actor) return unauthenticated()
    if (actor.role !== 'manager')
      return fail(403, 'forbidden', 'Managers only.')
    return this.write(() => {
      const active = this.db
        .select({ id: schema.orders.id })
        .from(schema.orders)
        .where(inArray(schema.orders.status, ACTIVE_STATUSES))
        .limit(1)
        .all()
      if (active.length && !force) {
        return fail(
          422,
          'invalid_transition',
          'Active orders remain. Finish them first or force close.',
        )
      }
      setMeta(this.db, 'service_open', '0')
      return ok({
        serviceDay: getMeta(this.db, 'service_day') ?? '',
        rev: bumpRev(this.db),
      })
    })
  }

  updateSettings(
    credentials: Credentials,
    settings: Settings,
  ): Result<{ settings: Settings; rev: number }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return this.write(() => {
      setSettings(this.db, settings)
      return ok({ settings, rev: bumpRev(this.db) })
    })
  }

  adminMenu(credentials: Credentials): Result<{ items: AdminMenuItem[] }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok({ items: adminMenu(this.db) })
  }

  /** Creates the item when `id` is null, otherwise replaces it. */
  saveMenuItem(
    credentials: Credentials,
    id: string | null,
    input: MenuItemInput,
  ): Result<{ item: AdminMenuItem }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const item = this.write(() => saveMenuItem(this.db, id, input, Date.now()))
    if (!item) return fail(404, 'not_found', 'Menu item not found.')
    return ok({ item }, id === null ? 201 : 200)
  }

  importMenu(
    credentials: Credentials,
    input: MenuImport,
  ): Result<{ added: number; skipped: number; hidden: number }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok(this.write(() => importMenu(this.db, input, Date.now())))
  }

  patchMenu(
    credentials: Credentials,
    changes: MenuPatch['changes'],
  ): Result<{ updated: number }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const updated = this.write(() => patchMenu(this.db, changes, Date.now()))
    return ok({ updated })
  }

  deleteMenuItem(credentials: Credentials, id: string): Result<null> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const result = this.write(() => deleteMenuItem(this.db, id))
    if (result === 'missing') {
      return fail(404, 'not_found', 'Menu item not found.')
    }
    if (result === 'ordered') {
      return fail(
        409,
        'operation_conflict',
        'This item has already been ordered, so it can only be hidden.',
      )
    }
    return ok(null)
  }

  adminTables(credentials: Credentials): Result<{ tables: AdminTable[] }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    return ok({ tables: adminTables(this.db) })
  }

  /** Creates the table when `id` is null, otherwise replaces it. */
  saveTable(
    credentials: Credentials,
    id: string | null,
    input: TableInput,
  ): Result<{ table: AdminTable }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const table = this.write(() => saveTable(this.db, id, input))
    if (!table) return fail(404, 'not_found', 'Table not found.')
    return ok({ table }, id === null ? 201 : 200)
  }

  /** Counts one attempt against `key`; false once the limit is reached. */
  allowAttempt(key: string, limit: number, windowMs: number): boolean {
    return this.ctx.storage.transactionSync(() =>
      allowAttempt(this.db, key, limit, windowMs, Date.now()),
    )
  }

  /** A new device asks for a pairing code. */
  async startEnrollment(ipHash: string): Promise<Result<Challenge>> {
    const closed = this.closed()
    if (closed) return closed
    // Per address first, so one noisy address does not use up the kitchen's share.
    if (
      !this.allowAttempt(`enroll:${ipHash}`, 10, 10 * MINUTE_MS) ||
      !this.allowAttempt('enroll-room', ENROLL_PER_ROOM, 10 * MINUTE_MS)
    ) {
      return fail(429, 'rate_limited', 'Too many attempts. Please wait.')
    }
    if (liveChallenges(this.db, Date.now()) >= MAX_LIVE_CHALLENGES) {
      return this.tooManyCodes()
    }
    const pollSecret = randomHex(32)
    const secretHash = await sha256Hex(pollSecret)
    // A code that collides with a live challenge is rare; draw again.
    for (let i = 0; i < 5; i++) {
      const id = crypto.randomUUID()
      const code = randomCode()
      const codeHash = await sha256Hex(code)
      const now = Date.now()
      // Counted again with the insert, since hashing let other requests in.
      const stored = this.ctx.storage.transactionSync(() => {
        if (liveChallenges(this.db, now) >= MAX_LIVE_CHALLENGES) {
          return 'full' as const
        }
        return insertChallenge(
          this.db,
          { id, codeHash, secretHash, ipHash },
          now,
        )
      })
      if (stored === 'full') return this.tooManyCodes()
      if (stored) {
        return ok({
          challengeId: id,
          code,
          pollSecret,
          expiresAt: now + ENROLL_TTL_MS,
        })
      }
    }
    return fail(429, 'rate_limited', 'Try again in a moment.')
  }

  private tooManyCodes(): Failure {
    return fail(
      429,
      'rate_limited',
      `${MAX_LIVE_CHALLENGES} devices are already waiting for approval. Approve them or wait five minutes for their codes to expire, then try again.`,
    )
  }

  async approveEnrollment(credentials: Credentials, input: Approve) {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const codeHash = await sha256Hex(input.code)
    return this.ctx.storage.transactionSync(() =>
      approveChallenge(this.db, codeHash, input, Date.now()),
    )
  }

  async pollEnrollment(input: Poll) {
    const closed = this.closed()
    if (closed) return closed
    const secretHash = await sha256Hex(input.pollSecret)
    const secret = randomHex(32)
    const device = {
      id: crypto.randomUUID(),
      secret,
      tokenHash: await sha256Hex(secret),
    }
    return this.ctx.storage.transactionSync(() =>
      pollChallenge(
        this.db,
        { challengeId: input.challengeId, secretHash },
        device,
        Date.now(),
      ),
    )
  }

  listDevices(credentials: Credentials) {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    // Online = holds an open socket right now; no extra storage needed.
    const devices = listDevices(this.db).map((device) => ({
      ...device,
      online: this.ctx
        .getWebSockets(`device:${device.id}`)
        .some((ws) => ws.readyState === WebSocket.OPEN),
    }))
    return ok({ devices })
  }

  /** Refuses the device from now on and drops its open sockets. */
  revokeDevice(
    credentials: Credentials,
    deviceId: string,
  ): Result<{ revoked: boolean }> {
    const refused = this.adminRefused(credentials)
    if (refused) return refused
    const revoked = this.ctx.storage.transactionSync(() =>
      revokeDevice(this.db, deviceId, Date.now()),
    )
    for (const ws of this.ctx.getWebSockets(`device:${deviceId}`)) {
      try {
        ws.send(JSON.stringify({ type: 'revoked' }))
        ws.close(CLOSE_REVOKED, 'Revoked')
      } catch {
        // Already closing.
      }
    }
    // A revoked TV no longer counts towards tvCount.
    this.write(() => bumpRev(this.db))
    return ok({ revoked })
  }

  /** The Worker vouches for the admin; devices are checked against their row. */
  private async authenticate(credentials: Credentials): Promise<Actor | null> {
    if (this.closed()) return null
    if (credentials.kind === 'admin') {
      // An admin password change or switch-off retires older admin cookies.
      return safeEqual(credentials.epoch, this.adminEpoch())
        ? ADMIN_ACTOR
        : null
    }
    if (credentials.kind === 'none') return null
    const tokenHash = await sha256Hex(credentials.secret)
    const device = this.db
      .select()
      .from(schema.devices)
      .where(eq(schema.devices.id, credentials.deviceId))
      .get()
    if (!device || device.revokedAt !== null) return null
    if (!safeEqual(device.tokenHash, tokenHash)) return null
    // A disabled or re-roled staff member is signed out on the next request.
    const staff = credentials.staffId
      ? staffRow(this.db, credentials.staffId)
      : undefined
    const signedIn =
      staff !== undefined &&
      canSignIn(staff, device.role) &&
      pinTag(staff) === credentials.pinTag
    return {
      role: device.role,
      deviceId: device.id,
      staffId: signedIn ? staff.id : null,
      managerUser: null,
    }
  }

  /** With staff PINs on, waiter and kitchen devices act only as a person. */
  private staffRequired(actor: Actor) {
    if (
      actor.staffId ||
      (actor.role !== 'waiter' && actor.role !== 'kitchen')
    ) {
      return null
    }
    if (!getSettings(this.db).staffPins) return null
    return fail(401, 'pin_required', 'Sign in with a PIN first.')
  }

  /** Runs one transaction and broadcasts if it moved the board. */
  private write<T>(fn: () => T): T {
    const before = getRev(this.db)
    const result = this.ctx.storage.transactionSync(fn)
    if (getRev(this.db) !== before) this.broadcast()
    return result
  }

  private board(): BoardMessage {
    const tvCount = this.ctx
      .getWebSockets('tv')
      .filter((ws) => ws.readyState === WebSocket.OPEN).length
    return buildBoard(
      this.db,
      {
        instanceStartedAt: this.instanceStartedAt,
        tvCount,
        tvControl: this.tvControl,
      },
      Date.now(),
    )
  }

  private broadcast() {
    const message = JSON.stringify(this.board())
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState === WebSocket.OPEN) ws.send(message)
    }
  }
}

async function hashAdminPassword(password: string) {
  const { salt, hash } = await hashSecret(password)
  return `${salt}.${hash}`
}

async function adminPasswordMatches(stored: string, candidate: string) {
  const [salt, hash] = stored.split('.')
  if (!salt || !hash) return false
  return secretMatches(candidate, salt, hash)
}

/** The original kitchen's password from the ADMIN_PASSWORD secret, until one is set. */
async function envPasswordMatches(env: Env, candidate: string) {
  if (!env.ADMIN_PASSWORD) return false
  return sameSecret(candidate, env.ADMIN_PASSWORD)
}
