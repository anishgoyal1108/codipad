// WebKit by default (the engine of CodiPad and Safari on iPad). E2E_BROWSER=chromium for comparison.
import { defineConfig, devices } from '@playwright/test';

const browser = process.env.E2E_BROWSER ?? 'webkit';
const device = { webkit: devices['Desktop Safari'], chromium: devices['Desktop Chrome'] }[browser];

export default defineConfig({
	testDir: './tests',
	timeout: 20 * 60_000,
	expect: { timeout: 30_000 },
	retries: 0,
	workers: 1,
	reporter: [['list'], ['html', { open: 'never', outputFolder: 'report' }], ...(process.env.CI ? [['github']] : [])],
	use: { trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'only-on-failure' },
	projects: [{ name: browser, use: { ...device, browserName: browser === 'chromium' ? 'chromium' : 'webkit' } }],
});
