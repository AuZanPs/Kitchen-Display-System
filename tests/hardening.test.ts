import { runInDurableObject } from 'cloudflare:test'
import { env, exports } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import { apiErrorSchema } from '../src/shared/order'
import { STAFF_LIMITS } from '../src/shared/staff'
import { hmacHex, sha256Hex } from '../src/worker/auth/crypto'
import {
  ADMIN_WRONG_PER_DAY,
  ENROLL_PER_ROOM,
  MAX_LIVE_CHALLENGES,
} from '../src/worker/venue-room'
import { freshIp } from './helpers'

const BASE = 'layardapur.web.id'
const SITE = `https://${BASE}`
const CONSOLE = `https://console.${BASE}`
const SUPER_PASSWORD = 'test-super-password'

type HeaderMap = Record<string, string>

/** A request to one host, sent from that same origin like a browser would. */
function call(
  origin: string,
  path: string,
  init: { method?: string; headers?: HeaderMap; body?: unknown } = {},
) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST')
  return exports.default.fetch(`${origin}${path}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { origin }),
      ...(init.body === undefined
        ? {}
        : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
}

function cookieOf(res: Response) {
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function errorOf(res: Response) {
  return apiErrorSchema.parse(await res.json()).error
}

async function superCookie() {
  const res = await call(CONSOLE, '/api/super/login', {
    body: { password: SUPER_PASSWORD },
    headers: freshIp(),
  })
  expect(res.status).toBe(204)
  return cookieOf(res)
}

async function createVenue(
  slug: string,
  adminPassword = `${slug}-password`,
  ownerEmail?: string,
) {
  const res = await call(CONSOLE, '/api/super/venues', {
    headers: { cookie: await superCookie() },
    body: { slug, name: `Kitchen ${slug}`, adminPassword, ownerEmail },
  })
  expect(res.status).toBe(201)
  return `https://${slug}.${BASE}`
}

function adminLogin(origin: string, password: string) {
  return call(origin, '/api/admin/login', {
    body: { password },
    headers: freshIp(),
  })
}

/** Signs in on the site with the development link and returns the owner cookie. */
async function ownerCookie(email: string) {
  const start = await call(SITE, '/api/site/login/start', {
    body: { email },
    headers: freshIp(),
  })
  expect(start.status).toBe(200)
  const { devLink } = (await start.json()) as { devLink?: string }
  const token = devLink?.split('#token=')[1] ?? ''
  const verify = await call(SITE, '/api/site/login/verify', {
    body: { token },
    headers: freshIp(),
  })
  expect(verify.status).toBe(204)
  return cookieOf(verify)
}

function setOwnerPassword(cookie: string, slug: string, adminPassword: string) {
  return call(SITE, `/api/site/venues/${slug}/password`, {
    method: 'PUT',
    headers: { cookie, ...freshIp() },
    body: { adminPassword },
  })
}

/** Sets a room's rate-limit counter directly, to reach a cap without many requests. */
async function setCounter(slug: string, key: string, count: number) {
  await runInDurableObject(
    env.VENUE_ROOM.getByName(`venue:${slug}`),
    (_, state) => {
      state.storage.sql.exec(
        'INSERT OR REPLACE INTO rate_limits (key, window_start, count) VALUES (?, ?, ?)',
        key,
        Date.now(),
        count,
      )
    },
  )
}

async function counter(slug: string, key: string) {
  return runInDurableObject(
    env.VENUE_ROOM.getByName(`venue:${slug}`),
    (_, state) =>
      state.storage.sql
        .exec<{ count: number }>(
          'SELECT count FROM rate_limits WHERE key = ?',
          key,
        )
        .toArray()[0]?.count ?? 0,
  )
}

describe('changing the owner', () => {
  it('retires the admin password the old owner knew', async () => {
    const origin = await createVenue(
      'handover',
      'handover-password',
      'old-owner@example.com',
    )
    expect((await adminLogin(origin, 'handover-password')).status).toBe(204)

    const res = await call(CONSOLE, '/api/super/venues/handover/owner', {
      method: 'PUT',
      headers: { cookie: await superCookie() },
      body: { ownerEmail: 'new-owner@example.com' },
    })
    expect(res.status).toBe(204)
    expect(
      (await adminLogin(origin, 'handover-password')).status,
      'the old password no longer works',
    ).toBe(401)

    // The old owner can no longer set one either.
    await new Promise((r) => setTimeout(r, 5))
    const former = await ownerCookie('old-owner@example.com')
    expect(
      (await setOwnerPassword(former, 'handover', 'stolen-password')).status,
    ).toBe(403)

    const owner = await ownerCookie('new-owner@example.com')
    const short = await setOwnerPassword(owner, 'handover', 'short')
    expect(short.status).toBe(422)
    const set = await setOwnerPassword(owner, 'handover', 'new-owner-password')
    expect(set.status).toBe(204)
    expect((await adminLogin(origin, 'new-owner-password')).status).toBe(204)
    expect((await adminLogin(origin, 'stolen-password')).status).toBe(401)
  })

  it('lets only the signed-in owner set the admin password', async () => {
    await createVenue('owner-only', 'owner-only-password', 'boss@example.com')
    const anonymous = await setOwnerPassword('', 'owner-only', 'any-password')
    expect(anonymous.status).toBe(401)

    const boss = await ownerCookie('boss@example.com')
    const invite = await call(SITE, '/api/site/venues/owner-only/admins', {
      headers: { cookie: boss },
      body: { email: 'helper@example.com' },
    })
    expect(invite.status).toBe(204)
    const helper = await ownerCookie('helper@example.com')
    expect(
      (await setOwnerPassword(helper, 'owner-only', 'helper-password')).status,
      'an invited admin is not the owner',
    ).toBe(403)
    expect(
      (await setOwnerPassword(boss, 'owner-only', 'boss-password-2')).status,
    ).toBe(204)
  })
})

describe('encoded paths', () => {
  it('refuses percent-encoded API paths before routing', async () => {
    const venue = `https://dapurku.${BASE}`
    const encoded = await call(venue, '/api/%73uper/login', {
      body: { password: SUPER_PASSWORD },
      headers: freshIp(),
    })
    expect(encoded.status).toBe(400)
    expect(encoded.headers.get('set-cookie')).toBeNull()
    expect((await errorOf(encoded)).code).toBe('invalid_input')

    const site = await call(venue, '/api/%73ite/session')
    expect(site.status).toBe(400)

    // The plain path still answers only on its own host.
    const plain = await call(venue, '/api/super/login', {
      body: { password: SUPER_PASSWORD },
      headers: freshIp(),
    })
    expect(plain.status).toBe(404)
  })
})

describe('admin password guesses', () => {
  it('stops a kitchen after a day of wrong passwords from any address', async () => {
    const origin = await createVenue('guarded')
    expect((await adminLogin(origin, 'wrong-guess')).status).toBe(401)
    expect((await adminLogin(origin, 'wrong-guess')).status).toBe(401)
    expect(await counter('guarded', 'admin-login-day')).toBe(2)
    expect((await adminLogin(origin, 'guarded-password')).status).toBe(204)
    expect(
      await counter('guarded', 'admin-login-day'),
      'a right password is not a miss',
    ).toBe(2)

    await setCounter('guarded', 'admin-login-day', ADMIN_WRONG_PER_DAY - 1)
    expect((await adminLogin(origin, 'wrong-guess')).status).toBe(401)
    const locked = await adminLogin(origin, 'guarded-password')
    expect(locked.status, 'even the right password waits').toBe(429)
    expect((await errorOf(locked)).code).toBe('rate_limited')

    // A new password from the console lifts the lockout.
    const reset = await call(CONSOLE, '/api/super/venues/guarded/password', {
      method: 'PUT',
      headers: { cookie: await superCookie() },
      body: { adminPassword: 'guarded-password-2' },
    })
    expect(reset.status).toBe(200)
    expect((await adminLogin(origin, 'guarded-password-2')).status).toBe(204)
  })
})

describe('pairing codes', () => {
  function start(origin: string) {
    return call(origin, '/api/devices/enroll/start', {
      method: 'POST',
      headers: freshIp(),
    })
  }

  it(`keeps at most ${MAX_LIVE_CHALLENGES} codes open per kitchen`, async () => {
    const origin = await createVenue('pairing-cap')
    const ids: string[] = []
    for (let i = 0; i < MAX_LIVE_CHALLENGES; i++) {
      const res = await start(origin)
      expect(res.status).toBe(200)
      ids.push(((await res.json()) as { challengeId: string }).challengeId)
    }
    const full = await start(origin)
    expect(full.status).toBe(429)
    expect((await errorOf(full)).message).toMatch(/waiting for approval/)

    // Once one code expires there is room for a new one.
    await runInDurableObject(
      env.VENUE_ROOM.getByName('venue:pairing-cap'),
      (_, state) => {
        state.storage.sql.exec(
          'UPDATE enroll_challenges SET expires_at = ? WHERE id = ?',
          Date.now() - 1,
          ids[0] ?? '',
        )
      },
    )
    expect((await start(origin)).status).toBe(200)
  })

  it('limits how many codes one kitchen hands out, across addresses', async () => {
    const origin = await createVenue('pairing-rate')
    expect((await start(origin)).status).toBe(200)
    await setCounter('pairing-rate', 'enroll-room', ENROLL_PER_ROOM)
    const res = await start(origin)
    expect(res.status).toBe(429)
    expect((await errorOf(res)).code).toBe('rate_limited')
  })
})

describe('staff limit', () => {
  it('holds under concurrent creates', async () => {
    const origin = await createVenue('staff-race')
    const admin = cookieOf(await adminLogin(origin, 'staff-race-password'))
    const count = async () => {
      const list = await call(origin, '/api/manager/staff', {
        headers: { cookie: admin },
      })
      return ((await list.json()) as { staff: unknown[] }).staff.length
    }
    // A new kitchen starts with its sample staff member.
    const room = STAFF_LIMITS.maxPerVenue - (await count())
    const extra = 5
    const results = await Promise.all(
      Array.from({ length: room + extra }, (_, i) =>
        call(origin, '/api/manager/staff', {
          headers: { cookie: admin },
          body: { name: `Cook ${i}`, role: 'kitchen', pin: '1234' },
        }),
      ),
    )
    const statuses = results.map((res) => res.status)
    expect(statuses.filter((s) => s === 201)).toHaveLength(room)
    expect(statuses.filter((s) => s === 409)).toHaveLength(extra)
    expect(await count()).toBe(STAFF_LIMITS.maxPerVenue)
  })
})

describe('sign-up caps', () => {
  const limits = { perDay: 3, perIpPerDay: 2 }

  it('counts each new email once, per day and per address', async () => {
    const dir = env.DIRECTORY.getByName('signup-caps-test')
    expect(await dir.allowSignup('a@example.com', 'ip-1', false, limits)).toBe(
      true,
    )
    // Asking again for the same email uses up nothing.
    for (let i = 0; i < 5; i++) {
      expect(
        await dir.allowSignup('a@example.com', 'ip-1', false, limits),
      ).toBe(true)
    }
    expect(await dir.allowSignup('b@example.com', 'ip-1', false, limits)).toBe(
      true,
    )
    expect(
      await dir.allowSignup('c@example.com', 'ip-1', false, limits),
      'two new emails per address',
    ).toBe(false)
    expect(await dir.allowSignup('c@example.com', 'ip-2', true, limits)).toBe(
      true,
    )
    expect(
      await dir.allowSignup('d@example.com', 'ip-3', false, limits),
      'three new emails per day in all',
    ).toBe(false)
  })

  it('never counts a Google-verified email twice', async () => {
    const dir = env.DIRECTORY.getByName('signup-verified-test')
    expect(await dir.allowSignup('g@example.com', 'ip-9', true, limits)).toBe(
      true,
    )
    // Even a day later the verified email is not counted again.
    await runInDurableObject(dir, (_, state) => {
      state.storage.sql.exec(
        'UPDATE signups SET counted_at = ?',
        Date.now() - 2 * 24 * 60 * 60 * 1000,
      )
    })
    await dir.allowSignup('h@example.com', 'ip-8', false, limits)
    await dir.allowSignup('i@example.com', 'ip-7', false, limits)
    await dir.allowSignup('j@example.com', 'ip-6', false, limits)
    expect(await dir.allowSignup('k@example.com', 'ip-5', false, limits)).toBe(
      false,
    )
    expect(await dir.allowSignup('g@example.com', 'ip-9', true, limits)).toBe(
      true,
    )
  })
})

describe('super admin sessions', () => {
  it('end when the super admin password changes', async () => {
    const exp = Date.now() + 60 * 60 * 1000
    const signed = async (password: string) => {
      const hash = await sha256Hex(password)
      const signature = await hmacHex(
        env.SESSION_SECRET,
        `super.v2.${hash}.${exp}`,
      )
      return `kds_super=${exp}.${signature}`
    }
    const current = await call(CONSOLE, '/api/super/session', {
      headers: { cookie: await signed(SUPER_PASSWORD) },
    })
    expect(current.status).toBe(204)
    const old = await call(CONSOLE, '/api/super/session', {
      headers: { cookie: await signed('an-earlier-super-password') },
    })
    expect(old.status).toBe(401)
    const unbound = await call(CONSOLE, '/api/super/session', {
      headers: {
        cookie: `kds_super=${exp}.${await hmacHex(env.SESSION_SECRET, `super.${exp}`)}`,
      },
    })
    expect(unbound.status, 'cookies from before the change').toBe(401)
  })
})
