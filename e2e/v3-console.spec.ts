import { expect, test } from '@playwright/test'
import { expectAccessible, SUPER_ADMIN_PASSWORD, settle } from './helpers.ts'

const SIZES = [
  { width: 360, height: 800 },
  { width: 820, height: 1180 },
  { width: 1280, height: 800 },
]

// Each kitchen is its own subdomain; *.localhost reaches the dev server.
test('the super admin creates a kitchen that signs in on its own address', async ({
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000)
  const port = new URL(baseURL ?? 'http://localhost:5199').port
  const consoleUrl = `http://console.localhost:${port}`
  const slug = `bistro-${Date.now().toString(36)}`

  const page = await (await browser.newContext()).newPage()
  await page.goto(`${consoleUrl}/`)
  await expect(page).toHaveURL(/\/super$/)
  await expectAccessible(page, 'console sign-in')
  await page.getByLabel('Password').fill(SUPER_ADMIN_PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await expect(
    page.getByRole('heading', { level: 2, name: /All kitchens/ }),
  ).toBeVisible()

  await page.getByRole('button', { name: 'Add kitchen' }).click()
  await page.getByLabel('Kitchen name').fill('Test Bistro')
  await page.getByLabel('Address').fill(slug)
  await page.getByLabel('Owner email').fill(`${slug}@example.com`)
  await page.getByLabel('Admin password').fill('secret-test-123')
  await settle(page)
  await expectAccessible(page, 'add kitchen dialog')
  await page.screenshot({ path: 'test-results/screen-console-add-360.png' })
  await page.getByRole('button', { name: 'Create kitchen' }).click()
  await expect(page.getByText('Test Bistro created')).toBeVisible()

  for (const size of SIZES) {
    await page.setViewportSize(size)
    await settle(page)
    await expectAccessible(page, `console ${size.width}`)
    await page.screenshot({
      path: `test-results/screen-console-${size.width}.png`,
      fullPage: true,
    })
  }

  // The new kitchen signs in with its own password, not the original one's.
  const venue = await (await browser.newContext()).newPage()
  await venue.goto(`http://${slug}.localhost:${port}/admin`)
  await venue.getByLabel('Password').fill('secret-test-123')
  await venue.getByRole('button', { name: 'Sign in' }).click()
  await expect(venue.getByText('Test Bistro')).toBeVisible()
  await expect(venue.getByRole('heading', { name: 'Screens' })).toBeVisible()

  // The owner signs in on the site with an emailed link and opens the kitchen.
  const site = await (await browser.newContext()).newPage()
  for (const size of SIZES) {
    await site.setViewportSize(size)
    await site.goto(`http://localhost:${port}/`)
    await expect(site.getByRole('heading', { level: 1 })).toBeVisible()
    await expectAccessible(site, `site home ${size.width}`)
    await site.screenshot({
      path: `test-results/screen-site-${size.width}.png`,
      fullPage: true,
    })
  }
  await site.getByRole('link', { name: 'Sign in' }).last().click()
  await expect(site).toHaveURL(/\/sign-in$/)
  await site.getByLabel('Email').fill(`${slug}@example.com`)
  await site.getByRole('button', { name: 'Send link' }).click()
  await expect(site.getByText('Check your email')).toBeVisible()
  await expectAccessible(site, 'link sent')
  await site.getByRole('link', { name: 'Open sign-in link' }).click()
  await expect(site).toHaveURL(/\/account$/)
  await expect(
    site.getByRole('heading', { name: 'Your kitchens' }),
  ).toBeVisible()
  // The owner invites a second admin from the same page.
  const helper = `second-${slug}@example.com`
  await site.getByLabel('Email').fill(helper)
  await site.getByRole('button', { name: 'Add admin' }).click()
  await expect(site.getByText(helper, { exact: true })).toBeVisible()
  await expectAccessible(site, 'account')
  await site.screenshot({ path: 'test-results/screen-account-1280.png' })
  await site.setViewportSize({ width: 360, height: 800 })
  await expectAccessible(site, 'account 360')
  await site.screenshot({
    path: 'test-results/screen-account-360.png',
    fullPage: true,
  })
  await site.setViewportSize({ width: 1280, height: 800 })
  await site.getByRole('button', { name: 'Open admin' }).click()
  await expect(site).toHaveURL(new RegExp(`${slug}.localhost:${port}/admin$`))
  await expect(site.getByRole('heading', { name: 'Screens' })).toBeVisible()

  // Switched off: the kitchen's own admin is turned away at once.
  const row = page.getByRole('listitem').filter({ hasText: 'Test Bistro' })
  await row.getByRole('switch').click()
  await page.getByRole('button', { name: 'Turn off' }).click()
  await expect(page.getByText('Test Bistro turned off')).toBeVisible()
  await venue.reload()
  await venue.getByLabel('Password').fill('secret-test-123')
  await venue.getByRole('button', { name: 'Sign in' }).click()
  await expect(
    venue.getByText('This kitchen is currently disabled.'),
  ).toBeVisible()

  // An address nobody created says so instead of offering a pairing code.
  const ghost = await (await browser.newContext()).newPage()
  await ghost.goto(`http://not-yet-${Date.now()}.localhost:${port}/`)
  await expect(ghost.getByText('This kitchen was not found.')).toBeVisible()

  // Each screen names its tab; a wrong path says so instead of jumping away.
  await expect(venue).toHaveTitle('Admin · Layar Dapur')
  await site.goto(`http://localhost:${port}/does-not-exist`)
  await expect(site.getByText('This page does not exist.')).toBeVisible()
})
