import { DurableObject } from 'cloudflare:workers'
import {
  type AccountVenue,
  FIRST_SLUG,
  VENUE_LIMITS,
  type Venue,
} from '../shared/venue'

type TokenKind = 'login' | 'handoff'

/** Append only: each step runs once per Directory, in order. */
const MIGRATIONS: ((sql: SqlStorage) => void)[] = [
  (sql) =>
    sql.exec(`
      CREATE TABLE IF NOT EXISTS venues (
        slug TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
      );
      CREATE TABLE IF NOT EXISTS attempts (
        key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL
      );
    `),
  (sql) => {
    // Stores made before versioning may already have the column.
    const columns = sql
      .exec<{ name: string }>('PRAGMA table_info(venues)')
      .toArray()
    if (!columns.some((c) => c.name === 'owner_email')) {
      sql.exec('ALTER TABLE venues ADD COLUMN owner_email TEXT')
    }
  },
  (sql) =>
    sql.exec(`
      CREATE TABLE IF NOT EXISTS owners (
        email TEXT PRIMARY KEY,
        valid_after INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('login', 'handoff')),
        email TEXT NOT NULL,
        slug TEXT,
        expires_at INTEGER NOT NULL
      );
    `),
  // The pilot's kitchen was listed as `main` on the bare domain; it is now one
  // kitchen among others, at its own address.
  (sql) => {
    sql.exec(
      "UPDATE venues SET slug = ?, name = CASE name WHEN 'Dapur utama' THEN 'Dapurku' ELSE name END WHERE slug = 'main'",
      FIRST_SLUG,
    )
    sql.exec(
      "INSERT OR IGNORE INTO venues (slug, name, created_at) VALUES (?, 'Dapurku', 0)",
      FIRST_SLUG,
    )
  },
  // Every lookup outside the primary keys: owners, token cleanup, old counters.
  (sql) =>
    sql.exec(`
      CREATE INDEX IF NOT EXISTS venues_owner_email ON venues (owner_email);
      CREATE INDEX IF NOT EXISTS tokens_email ON tokens (email);
      CREATE INDEX IF NOT EXISTS tokens_expires_at ON tokens (expires_at);
      CREATE INDEX IF NOT EXISTS attempts_window_start ON attempts (window_start);
    `),
  // Admins an owner invites. Removing one keeps the row, marked revoked; an
  // invitation only counts while the owner who made it still owns the kitchen.
  (sql) =>
    sql.exec(`
      CREATE TABLE IF NOT EXISTS venue_admins (
        slug TEXT NOT NULL,
        email TEXT NOT NULL,
        invited_by TEXT NOT NULL,
        invited_at INTEGER NOT NULL,
        revoked_at INTEGER,
        PRIMARY KEY (slug, email)
      );
      CREATE INDEX IF NOT EXISTS venue_admins_email ON venue_admins (email);
    `),
  // New emails counted towards the daily sign-up caps, once each. A row of a
  // proven inbox (Google, or an opened link) stays so it is never counted again.
  (sql) =>
    sql.exec(`
      CREATE TABLE IF NOT EXISTS signups (
        email TEXT PRIMARY KEY,
        ip_hash TEXT NOT NULL,
        counted_at INTEGER NOT NULL,
        verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS signups_counted_at ON signups (counted_at);
      CREATE INDEX IF NOT EXISTS signups_ip_hash ON signups (ip_hash, counted_at);
    `),
]

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * The list of kitchens, their owners' emails and one-time sign-in tokens. Each
 * kitchen's data lives in its own VenueRoom; this holds no orders or menus.
 */
export class Directory extends DurableObject<Env> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    migrateDirectory(ctx.storage)
  }

  /** Fixed-window counter; true while `key` is under `limit`. */
  allowAttempt(key: string, limit: number, windowMs: number): boolean {
    const now = Date.now()
    return this.ctx.storage.transactionSync(() => {
      // Old counters and spent tokens go first so the tables never grow.
      this.sql.exec(
        'DELETE FROM attempts WHERE window_start < ?',
        now - 24 * 60 * 60 * 1000,
      )
      this.sql.exec('DELETE FROM tokens WHERE expires_at < ?', now)
      const row = this.sql
        .exec<{ window_start: number; count: number }>(
          'SELECT window_start, count FROM attempts WHERE key = ?',
          key,
        )
        .toArray()[0]
      if (!row || now - row.window_start >= windowMs) {
        this.sql.exec(
          'INSERT OR REPLACE INTO attempts (key, window_start, count) VALUES (?, ?, 1)',
          key,
          now,
        )
        return true
      }
      this.sql.exec('UPDATE attempts SET count = count + 1 WHERE key = ?', key)
      return row.count < limit
    })
  }

  list(): Venue[] {
    return this.rows(
      'SELECT slug, name, created_at, disabled, owner_email FROM venues ORDER BY created_at',
    )
  }

  private rows(query: string, ...params: string[]): Venue[] {
    return this.sql
      .exec<{
        slug: string
        name: string
        created_at: number
        disabled: number
        owner_email: string | null
      }>(query, ...params)
      .toArray()
      .map((row) => ({
        slug: row.slug,
        name: row.name,
        createdAt: row.created_at,
        disabled: row.disabled === 1,
        ownerEmail: row.owner_email,
      }))
  }

  /** The kitchens an email can open: as owner, or invited by the current owner. */
  venuesOf(email: string): Venue[] {
    return this.rows(
      `SELECT slug, name, created_at, disabled, owner_email FROM venues v
       WHERE owner_email = ?
          OR EXISTS (
            SELECT 1 FROM venue_admins a
            WHERE a.slug = v.slug AND a.email = ? AND a.revoked_at IS NULL
              AND a.invited_by = v.owner_email
          )
       ORDER BY created_at`,
      email,
      email,
    )
  }

  private invitedAdmins(slug: string): string[] {
    return this.sql
      .exec<{ email: string }>(
        `SELECT a.email FROM venue_admins a JOIN venues v ON v.slug = a.slug
         WHERE a.slug = ? AND a.revoked_at IS NULL AND a.invited_by = v.owner_email
         ORDER BY a.invited_at`,
        slug,
      )
      .toArray()
      .map((row) => row.email)
  }

  /** Whether this still-valid site sign-in is the owner of the kitchen at `slug`. */
  isOwner(email: string, issuedAt: number, slug: string): boolean {
    return this.owns(email, issuedAt, slug)
  }

  private owns(email: string, issuedAt: number, slug: string) {
    return (
      this.sessionValid(email, issuedAt) &&
      this.sql
        .exec(
          'SELECT 1 FROM venues WHERE slug = ? AND owner_email = ?',
          slug,
          email,
        )
        .toArray().length > 0
    )
  }

  /** The owner invites another admin of their kitchen. */
  inviteAdmin(
    owner: string,
    issuedAt: number,
    slug: string,
    email: string,
  ): 'ok' | 'forbidden' | 'self' | 'full' {
    if (!this.owns(owner, issuedAt, slug)) return 'forbidden'
    if (email === owner) return 'self'
    return this.ctx.storage.transactionSync(() => {
      const current = this.invitedAdmins(slug)
      if (
        !current.includes(email) &&
        current.length >= VENUE_LIMITS.invitedAdmins
      ) {
        return 'full'
      }
      this.sql.exec(
        `INSERT INTO venue_admins (slug, email, invited_by, invited_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (slug, email) DO UPDATE SET
           invited_by = excluded.invited_by, invited_at = excluded.invited_at, revoked_at = NULL`,
        slug,
        email,
        owner,
        Date.now(),
      )
      return 'ok'
    })
  }

  /** The owner removes an invited admin; the row stays, marked revoked, and their unused passes go. */
  revokeAdmin(
    owner: string,
    issuedAt: number,
    slug: string,
    email: string,
  ): boolean {
    if (!this.owns(owner, issuedAt, slug)) return false
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        'UPDATE venue_admins SET revoked_at = ? WHERE slug = ? AND email = ? AND revoked_at IS NULL',
        Date.now(),
        slug,
        email,
      )
      this.sql.exec(
        'DELETE FROM tokens WHERE email = ? AND slug = ?',
        email,
        slug,
      )
    })
    return true
  }

  rename(slug: string, name: string) {
    this.sql.exec('UPDATE venues SET name = ? WHERE slug = ?', name, slug)
  }

  /** False when the owner signed out everywhere (or lost a kitchen) after `issuedAt`. */
  private sessionValid(email: string, issuedAt: number) {
    if (!Number.isFinite(issuedAt)) return false
    const row = this.sql
      .exec<{ valid_after: number }>(
        'SELECT valid_after FROM owners WHERE email = ?',
        email,
      )
      .toArray()[0]
    return !row || issuedAt > row.valid_after
  }

  /** What a signed-in email can open, or null when that sign-in was ended. */
  account(email: string, issuedAt: number): AccountVenue[] | null {
    if (!this.sessionValid(email, issuedAt)) return null
    return this.venuesOf(email).map((venue) => {
      const owner = venue.ownerEmail === email
      return {
        slug: venue.slug,
        name: venue.name,
        disabled: venue.disabled,
        role: owner ? 'owner' : 'admin',
        admins: owner ? this.invitedAdmins(venue.slug) : [],
      }
    })
  }

  /** Ends every site sign-in of this owner, on every browser, and every link not yet used. */
  signOutOwner(email: string) {
    this.sql.exec('DELETE FROM tokens WHERE email = ?', email)
    this.sql.exec(
      'INSERT OR REPLACE INTO owners (email, valid_after) VALUES (?, ?)',
      email,
      Date.now(),
    )
  }

  /** True when the email can open at least one kitchen. */
  knownEmail(email: string): boolean {
    return this.venuesOf(email).length > 0
  }

  /**
   * Whether a sign-in for `email` may go on under the daily sign-up caps.
   * Emails with a kitchen are never counted; any other email counts once a
   * day (once for good when `verified`), overall and against its address, so
   * asking again for the same email uses up nothing.
   */
  allowSignup(
    email: string,
    ipHash: string,
    verified: boolean,
    limits: { perDay: number; perIpPerDay: number },
  ): boolean {
    const now = Date.now()
    const since = now - DAY_MS
    return this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        'DELETE FROM signups WHERE verified = 0 AND counted_at <= ?',
        since,
      )
      if (this.knownEmail(email)) return true
      const row = this.sql
        .exec<{ verified: number }>(
          'SELECT verified FROM signups WHERE email = ?',
          email,
        )
        .toArray()[0]
      if (row) {
        if (verified && row.verified === 0) {
          this.sql.exec(
            'UPDATE signups SET verified = 1 WHERE email = ?',
            email,
          )
        }
        return true
      }
      const total = this.sql
        .exec<{ n: number }>(
          'SELECT COUNT(*) AS n FROM signups WHERE counted_at > ?',
          since,
        )
        .one().n
      const fromIp = this.sql
        .exec<{ n: number }>(
          'SELECT COUNT(*) AS n FROM signups WHERE ip_hash = ? AND counted_at > ?',
          ipHash,
          since,
        )
        .one().n
      if (total >= limits.perDay || fromIp >= limits.perIpPerDay) return false
      this.sql.exec(
        'INSERT INTO signups (email, ip_hash, counted_at, verified) VALUES (?, ?, ?, ?)',
        email,
        ipHash,
        now,
        verified ? 1 : 0,
      )
      return true
    })
  }

  /** The email opened a sign-in link, so its inbox is real; it is not counted again. */
  markSignupVerified(email: string) {
    this.sql.exec('UPDATE signups SET verified = 1 WHERE email = ?', email)
  }

  /** A signed-in owner adds a kitchen of their own, up to `limit` of them. */
  addOwned(
    slug: string,
    name: string,
    email: string,
    issuedAt: number,
    limit: number,
  ): 'ok' | 'signed_out' | 'full' | 'taken' {
    return this.ctx.storage.transactionSync(() => {
      if (!this.sessionValid(email, issuedAt)) return 'signed_out'
      const owned = this.sql
        .exec<{ n: number }>(
          'SELECT COUNT(*) AS n FROM venues WHERE owner_email = ?',
          email,
        )
        .one().n
      if (owned >= limit) return 'full'
      return this.add(slug, name, email) ? 'ok' : 'taken'
    })
  }

  /** False when the address is already taken. */
  add(slug: string, name: string, ownerEmail: string | null): boolean {
    if (this.has(slug)) return false
    this.sql.exec(
      'INSERT INTO venues (slug, name, created_at, owner_email) VALUES (?, ?, ?, ?)',
      slug,
      name,
      Date.now(),
      ownerEmail,
    )
    return true
  }

  remove(slug: string) {
    this.sql.exec('DELETE FROM venues WHERE slug = ?', slug)
  }

  /** Whether `email` may open the kitchen at `slug`: theirs and switched on. */
  private canOpen(email: string, slug: string | null) {
    return this.venuesOf(email).some((v) => v.slug === slug && !v.disabled)
  }

  has(slug: string): boolean {
    return (
      this.sql.exec('SELECT 1 FROM venues WHERE slug = ?', slug).toArray()
        .length > 0
    )
  }

  setDisabled(slug: string, disabled: boolean) {
    this.sql.exec(
      'UPDATE venues SET disabled = ? WHERE slug = ?',
      disabled ? 1 : 0,
      slug,
    )
  }

  /** A new owner signs in from now on; links the old owner was sent stop working. */
  setOwner(slug: string, email: string | null) {
    this.ctx.storage.transactionSync(() => {
      const old = this.sql
        .exec<{ owner_email: string | null }>(
          'SELECT owner_email FROM venues WHERE slug = ?',
          slug,
        )
        .toArray()[0]?.owner_email
      this.sql.exec(
        'UPDATE venues SET owner_email = ? WHERE slug = ?',
        email,
        slug,
      )
      if (old && old !== email) {
        this.signOutOwner(old)
        // The old owner's invitations end with them, even if the kitchen comes back.
        this.sql.exec(
          'UPDATE venue_admins SET revoked_at = ? WHERE slug = ? AND revoked_at IS NULL',
          Date.now(),
          slug,
        )
      }
    })
  }

  /**
   * Stores a one-time token (only its hash). Any email may sign in, which is
   * how a new owner signs up; a handoff token needs a kitchen they own or were invited to.
   */
  issueToken(
    kind: TokenKind,
    hash: string,
    email: string,
    slug: string | null,
    ttlMs: number,
    sessionIssuedAt: number | null = null,
  ): boolean {
    // A handoff comes from a site session, which must still be valid.
    if (
      sessionIssuedAt !== null &&
      !this.sessionValid(email, sessionIssuedAt)
    ) {
      return false
    }
    if (kind === 'handoff' && !this.canOpen(email, slug)) return false
    this.sql.exec(
      'INSERT INTO tokens (hash, kind, email, slug, expires_at) VALUES (?, ?, ?, ?, ?)',
      hash,
      kind,
      email,
      slug,
      Date.now() + ttlMs,
    )
    return true
  }

  /** Spends a token once; its email, or null when unknown, used, expired or for another kitchen. */
  takeToken(kind: TokenKind, hash: string, slug: string | null): string | null {
    return this.ctx.storage.transactionSync(() => {
      const row = this.sql
        .exec<{ email: string; slug: string | null; expires_at: number }>(
          'SELECT email, slug, expires_at FROM tokens WHERE hash = ? AND kind = ?',
          hash,
          kind,
        )
        .toArray()[0]
      if (!row) return null
      this.sql.exec('DELETE FROM tokens WHERE hash = ?', hash)
      if (row.expires_at < Date.now() || row.slug !== slug) return null
      // A pass works only while the kitchen is still theirs and switched on.
      if (kind === 'handoff' && !this.canOpen(row.email, slug)) return null
      return row.email
    })
  }
}

/** Runs each migration step once, in order; the step count is stored with the data. */
export function migrateDirectory(storage: DurableObjectStorage) {
  const sql = storage.sql
  sql.exec(
    'CREATE TABLE IF NOT EXISTS schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)',
  )
  const done =
    sql
      .exec<{ version: number }>('SELECT version FROM schema_version')
      .toArray()[0]?.version ?? 0
  MIGRATIONS.slice(done).forEach((step, index) => {
    storage.transactionSync(() => {
      step(sql)
      sql.exec(
        'INSERT OR REPLACE INTO schema_version (id, version) VALUES (1, ?)',
        done + index + 1,
      )
    })
  })
}
