import { Hono } from 'hono'
import { z } from 'zod'
import {
  adminPasswordSchema,
  ownedVenueCreateSchema,
  ownerEmailSchema,
  SLUG_PATTERN,
  VENUE_LIMITS,
} from '../../shared/venue'
import { randomHex, sha256Hex } from '../auth/crypto'
import {
  canSignSessions,
  clearOwnerSession,
  ipHash,
  ownerSession,
  setOauthState,
  setOwnerSession,
  takeOauthState,
} from '../auth/session'
import { sendSignInLink } from '../email'
import { logEvent } from '../log'
import { fail } from '../orders'
import {
  type AppEnv,
  directory,
  invalidInput,
  refuse,
  reply,
  roomBySlug,
  slugParam,
  tokenSchema,
} from './common'

// Site (bare domain): owners sign in with an emailed link and open their kitchen.
const LOGIN_TTL_MS = 15 * 60 * 1000
const HANDOFF_TTL_MS = 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** New emails (without a kitchen) that may sign up in one day, counted once each. */
const SIGNUP_LIMITS = { perDay: 100, perIpPerDay: 10 } as const
/** Sign-in emails one address may be sent in a day. */
const SIGN_IN_EMAILS_PER_DAY = 10
const TURNSTILE_TIMEOUT_MS = 5000

export const site = new Hono<AppEnv>()

async function pkceChallenge(verifier: string) {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(verifier),
  )
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

const siteverifySchema = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
})

/**
 * A token passes only when Cloudflare says so for this host and for the
 * sign-in widget, so a token solved on another site or form is refused.
 */
async function verifyTurnstile(
  secret: string,
  token: string,
  ip: string | undefined,
  hostname: string,
): Promise<boolean> {
  try {
    const form = new URLSearchParams({
      secret,
      response: token,
      idempotency_key: crypto.randomUUID(),
    })
    if (ip) form.set('remoteip', ip)
    const res = await fetch(
      'https://challenges.cloudflare.com/turnstile/v0/siteverify',
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS),
      },
    )
    if (!res.ok) return false
    const data = siteverifySchema.safeParse(await res.json())
    return (
      data.success &&
      data.data.success &&
      data.data.hostname === hostname &&
      data.data.action === 'login'
    )
  } catch {
    return false
  }
}

/** Logged once per isolate, so a missing secret is noticed without flooding the logs. */
let turnstileSecretMissingLogged = false

site.get('/api/site/auth/config', (c) =>
  c.json({
    googleEnabled: Boolean(
      c.env.GOOGLE_CLIENT_ID && c.env.GOOGLE_CLIENT_SECRET,
    ),
    turnstileSiteKey:
      c.env.ENVIRONMENT === 'development'
        ? null
        : c.env.TURNSTILE_SITE_KEY || null,
  }),
)

site.get('/api/site/auth/google', async (c) => {
  const dir = directory(c.env)
  if (
    !(await dir.allowAttempt(
      `site-google:${await ipHash(c)}`,
      15,
      15 * 60 * 1000,
    ))
  ) {
    return c.redirect('/sign-in?error=rate_limited', 302)
  }
  const clientId = c.env.GOOGLE_CLIENT_ID
  const clientSecret = c.env.GOOGLE_CLIENT_SECRET
  if (!canSignSessions(c.env) || !clientId || !clientSecret) {
    return c.redirect('/sign-in?error=google_not_configured', 302)
  }
  const state = randomHex(16)
  const verifier = randomHex(32)
  const challenge = await pkceChallenge(verifier)
  await setOauthState(c, state, verifier)
  const redirectUri = `${new URL(c.req.url).origin}/api/site/auth/google/callback`
  const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  authUrl.searchParams.set('client_id', clientId)
  authUrl.searchParams.set('redirect_uri', redirectUri)
  authUrl.searchParams.set('response_type', 'code')
  authUrl.searchParams.set('scope', 'openid email profile')
  authUrl.searchParams.set('state', state)
  authUrl.searchParams.set('code_challenge', challenge)
  authUrl.searchParams.set('code_challenge_method', 'S256')
  authUrl.searchParams.set('prompt', 'select_account')
  return c.redirect(authUrl.toString(), 302)
})

const googleTokenSchema = z.object({
  access_token: z.string().min(1),
})

const googleUserSchema = z.object({
  email: ownerEmailSchema,
  email_verified: z.boolean(),
})

site.get('/api/site/auth/google/callback', async (c) => {
  const dir = directory(c.env)
  if (
    !(await dir.allowAttempt(
      `site-google-cb:${await ipHash(c)}`,
      20,
      15 * 60 * 1000,
    ))
  ) {
    return c.redirect('/sign-in?error=rate_limited', 302)
  }
  const url = new URL(c.req.url)
  const code = url.searchParams.get('code')
  const state = url.searchParams.get('state')
  const oauthError = url.searchParams.get('error')
  const verifier = state ? await takeOauthState(c, state) : null
  const clientId = c.env.GOOGLE_CLIENT_ID
  const clientSecret = c.env.GOOGLE_CLIENT_SECRET
  if (
    oauthError ||
    !code ||
    !verifier ||
    !canSignSessions(c.env) ||
    !clientId ||
    !clientSecret
  ) {
    return c.redirect('/sign-in?error=google_failed', 302)
  }
  try {
    const redirectUri = `${url.origin}/api/site/auth/google/callback`
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        code_verifier: verifier,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
      }).toString(),
    })
    if (!tokenRes.ok) return c.redirect('/sign-in?error=google_failed', 302)
    const tokenParsed = googleTokenSchema.safeParse(await tokenRes.json())
    if (!tokenParsed.success) {
      return c.redirect('/sign-in?error=google_failed', 302)
    }
    const userRes = await fetch(
      'https://openidconnect.googleapis.com/v1/userinfo',
      {
        headers: {
          authorization: `Bearer ${tokenParsed.data.access_token}`,
        },
      },
    )
    if (!userRes.ok) return c.redirect('/sign-in?error=google_failed', 302)
    const userParsed = googleUserSchema.safeParse(await userRes.json())
    if (!userParsed.success || !userParsed.data.email_verified) {
      return c.redirect('/sign-in?error=google_failed', 302)
    }
    const email = userParsed.data.email
    // Google vouched for the address, so it counts towards the sign-up caps
    // once and never again.
    if (
      !(await dir.allowSignup(email, await ipHash(c), true, SIGNUP_LIMITS))
    ) {
      logEvent('info', 'sign_up_cap_reached', {})
      return c.redirect('/sign-in?error=rate_limited', 302)
    }
    await setOwnerSession(c, email)
    logEvent('info', 'owner_google_sign_in', {})
    return c.redirect('/account', 302)
  } catch (err) {
    logEvent('error', 'google_oauth_failed', {
      error: err instanceof Error ? err.name : 'unknown',
    })
    return c.redirect('/sign-in?error=google_failed', 302)
  }
})

site.post(
  '/api/site/login/start',
  invalidInput(
    'json',
    z.object({
      email: ownerEmailSchema,
      turnstileToken: z.string().max(4096).optional(),
    }),
  ),
  async (c) => {
    const { email, turnstileToken } = c.req.valid('json')
    const dir = directory(c.env)
    const window = 15 * 60 * 1000
    if (!(await dir.allowAttempt(`site-login:${await ipHash(c)}`, 5, window))) {
      return reply(
        c,
        fail(429, 'rate_limited', 'Too many requests. Wait 15 minutes.'),
      )
    }
    const turnstileOn =
      c.env.ENVIRONMENT !== 'development' &&
      Boolean(c.env.TURNSTILE_SITE_KEY || c.env.TURNSTILE_SECRET_KEY)
    if (turnstileOn) {
      const secret = c.env.TURNSTILE_SECRET_KEY
      // The page shows the check, so without the secret to verify it the
      // check would be for show: refuse instead of letting every request by.
      if (!secret) {
        if (!turnstileSecretMissingLogged) {
          turnstileSecretMissingLogged = true
          logEvent('error', 'turnstile_secret_missing', {})
        }
        return c.json(
          {
            error: {
              code: 'internal',
              message: 'Sign-in is unavailable right now. Please try later.',
            },
          },
          503,
        )
      }
      if (!turnstileToken) {
        return refuse(c, 403, 'Complete the security check first.')
      }
      const passed = await verifyTurnstile(
        secret,
        turnstileToken,
        c.req.header('cf-connecting-ip'),
        new URL(c.req.url).hostname,
      )
      if (!passed) {
        return refuse(c, 403, 'Security check failed. Please try again.')
      }
    }
    const signupIp = await ipHash(c)
    const token = randomHex(32)
    const link = `${new URL(c.req.url).origin}/sign-in#token=${token}`
    /**
     * Any email may sign in; that is how a new owner signs up. Past the inbox
     * caps (per 15 minutes and per day) new mail is skipped while links
     * already sent keep working, so nobody can lock an owner out. New emails
     * without a kitchen also share daily caps, overall and per address, each
     * email counted once, so sign-up spam cannot use up the email allowance.
     */
    const issueAndSend = async () => {
      const issued = await dir.issueToken(
        'login',
        await sha256Hex(token),
        email,
        null,
        LOGIN_TTL_MS,
      )
      if (!issued) return false
      if (c.env.ENVIRONMENT === 'development') return true
      if (
        !(await dir.allowAttempt(`site-login-email:${email}`, 5, window)) ||
        !(await dir.allowAttempt(
          `site-login-email-day:${email}`,
          SIGN_IN_EMAILS_PER_DAY,
          DAY_MS,
        ))
      ) {
        return true
      }
      if (!(await dir.allowSignup(email, signupIp, false, SIGNUP_LIMITS))) {
        logEvent('info', 'sign_up_cap_reached', {})
        return true
      }
      await sendSignInLink(c.env, email, link)
      return true
    }
    // Development has no mailbox: the page shows the link instead.
    if (c.env.ENVIRONMENT === 'development') {
      return c.json((await issueAndSend()) ? { devLink: link } : {})
    }
    // In production the reply leaves before any of that work, so its timing and
    // body are the same whether or not the email owns a kitchen.
    c.executionCtx.waitUntil(
      issueAndSend().catch((err: Error) =>
        logEvent('error', 'sign_in_email_failed', { error: err.name }),
      ),
    )
    return c.json({})
  },
)

site.post(
  '/api/site/login/verify',
  invalidInput('json', tokenSchema),
  async (c) => {
    const dir = directory(c.env)
    const key = `site-verify:${await ipHash(c)}`
    if (!(await dir.allowAttempt(key, 10, 15 * 60 * 1000))) {
      return reply(
        c,
        fail(429, 'rate_limited', 'Too many attempts. Wait 15 minutes.'),
      )
    }
    if (!canSignSessions(c.env)) return refuse(c, 401, 'Not configured yet.')
    const email = await dir.takeToken(
      'login',
      await sha256Hex(c.req.valid('json').token),
      null,
    )
    if (!email) {
      return refuse(c, 401, 'This link has already been used or has expired.')
    }
    // Opening the link proved the inbox, so later links skip the sign-up caps.
    await dir.markSignupVerified(email)
    await setOwnerSession(c, email)
    return c.body(null, 204)
  },
)

site.get('/api/site/session', async (c) => {
  const session = await ownerSession(c)
  if (!session) return refuse(c, 401, 'Sign in first.')
  const venues = await directory(c.env).account(session.email, session.issuedAt)
  if (!venues) {
    clearOwnerSession(c)
    return refuse(c, 401, 'Sign in first.')
  }
  return c.json({ email: session.email, venues })
})

site.post('/api/site/logout', (c) => {
  clearOwnerSession(c)
  return c.body(null, 204)
})

/** Ends this owner's sign-in on every browser, this one included. */
site.post('/api/site/logout-everywhere', async (c) => {
  const session = await ownerSession(c)
  if (!session) return refuse(c, 401, 'Sign in first.')
  await directory(c.env).signOutOwner(session.email)
  clearOwnerSession(c)
  return c.body(null, 204)
})

/** A one-minute, one-time pass from the site into one of the owner's kitchen. */
site.post(
  '/api/site/handoff',
  invalidInput('json', z.object({ slug: z.string().regex(SLUG_PATTERN) })),
  async (c) => {
    const session = await ownerSession(c)
    if (!session) return refuse(c, 401, 'Sign in first.')
    const { slug } = c.req.valid('json')
    const token = randomHex(32)
    const issued = await directory(c.env).issueToken(
      'handoff',
      await sha256Hex(token),
      session.email,
      slug,
      HANDOFF_TTL_MS,
      session.issuedAt,
    )
    if (!issued) return refuse(c, 403, 'This kitchen cannot be opened.')
    const url = new URL(c.req.url)
    url.hostname = `${slug}.${c.env.BASE_HOST}`
    url.pathname = '/admin'
    url.search = ''
    url.hash = `handoff=${token}`
    return c.json({ url: url.toString() })
  },
)

/** A signed-in owner creates a kitchen of their own, then opens its admin. */
site.post(
  '/api/site/venues',
  invalidInput('json', ownedVenueCreateSchema),
  async (c) => {
    const session = await ownerSession(c)
    if (!session) return refuse(c, 401, 'Sign in first.')
    const dir = directory(c.env)
    const hour = 60 * 60 * 1000
    if (!(await dir.allowAttempt(`site-create:${await ipHash(c)}`, 5, hour))) {
      return reply(
        c,
        fail(429, 'rate_limited', 'Too many attempts. Wait one hour.'),
      )
    }
    const { slug, name, adminPassword } = c.req.valid('json')
    const added = await dir.addOwned(
      slug,
      name,
      session.email,
      session.issuedAt,
      VENUE_LIMITS.ownedVenues,
    )
    if (added === 'signed_out') return refuse(c, 401, 'Sign in first.')
    if (added === 'full') {
      return reply(
        c,
        fail(
          409,
          'operation_conflict',
          `One account can create ${VENUE_LIMITS.ownedVenues} kitchens. Contact us if you need more.`,
        ),
      )
    }
    if (added === 'taken') {
      return reply(
        c,
        fail(
          409,
          'operation_conflict',
          'This address is already taken by another kitchen.',
        ),
      )
    }
    // Whatever goes wrong, the address is not left taken by a kitchen that never opened.
    try {
      const result = await roomBySlug(c.env, slug).provision({
        name,
        adminPassword,
      })
      if (!result.ok) {
        await dir.remove(slug)
        return reply(c, result)
      }
    } catch (err) {
      await dir.remove(slug)
      throw err
    }
    logEvent('info', 'venue_created_by_owner', { slug })
    return c.json({ slug, name }, 201)
  },
)

/**
 * The owner sets the kitchen's admin password, for instance after the
 * console made them owner and the old password stopped working. Everyone
 * signed in as admin there is signed out.
 */
site.put(
  '/api/site/venues/:slug/password',
  invalidInput('param', slugParam),
  invalidInput('json', z.object({ adminPassword: adminPasswordSchema })),
  async (c) => {
    const session = await ownerSession(c)
    if (!session) return refuse(c, 401, 'Sign in first.')
    const dir = directory(c.env)
    const hour = 60 * 60 * 1000
    if (
      !(await dir.allowAttempt(`site-password:${await ipHash(c)}`, 10, hour))
    ) {
      return reply(
        c,
        fail(429, 'rate_limited', 'Too many attempts. Wait one hour.'),
      )
    }
    const { slug } = c.req.valid('param')
    if (!(await dir.isOwner(session.email, session.issuedAt, slug))) {
      return refuse(c, 403, 'Only the owner can change the admin password.')
    }
    const result = await roomBySlug(c.env, slug).setAdminPassword(
      c.req.valid('json').adminPassword,
    )
    if (!result.ok) return reply(c, result)
    logEvent('info', 'admin_password_set_by_owner', { slug })
    return c.body(null, 204)
  },
)

// The owner of a kitchen invites up to three more admins, who sign in on the
// site with their own email.
const adminEmailBody = z.object({ email: ownerEmailSchema })

site.post(
  '/api/site/venues/:slug/admins',
  invalidInput('param', slugParam),
  invalidInput('json', adminEmailBody),
  async (c) => {
    const session = await ownerSession(c)
    if (!session) return refuse(c, 401, 'Sign in first.')
    const result = await directory(c.env).inviteAdmin(
      session.email,
      session.issuedAt,
      c.req.valid('param').slug,
      c.req.valid('json').email,
    )
    if (result === 'forbidden') {
      return refuse(c, 403, 'Only the owner can manage admins.')
    }
    if (result === 'self') {
      return reply(c, fail(422, 'invalid_input', 'This is the owner email.'))
    }
    if (result === 'full') {
      return reply(
        c,
        fail(
          409,
          'operation_conflict',
          `At most ${VENUE_LIMITS.invitedAdmins} additional admins.`,
        ),
      )
    }
    return c.body(null, 204)
  },
)

site.post(
  '/api/site/venues/:slug/admins/remove',
  invalidInput('param', slugParam),
  invalidInput('json', adminEmailBody),
  async (c) => {
    const session = await ownerSession(c)
    if (!session) return refuse(c, 401, 'Sign in first.')
    const { slug } = c.req.valid('param')
    const removed = await directory(c.env).revokeAdmin(
      session.email,
      session.issuedAt,
      slug,
      c.req.valid('json').email,
    )
    if (!removed) {
      return refuse(c, 403, 'Only the owner can manage admins.')
    }
    // Their admin sign-in on the kitchen ends now; the owner opens it again from the site.
    const signedOut = await roomBySlug(c.env, slug).signOutAdmins()
    if (!signedOut.ok) return reply(c, signedOut)
    return c.body(null, 204)
  },
)
