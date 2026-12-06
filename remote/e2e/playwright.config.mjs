// WebKit by default (the engine of CodiPad and Safari on iPad). E2E_BROWSER=chromium for comparison.
import { defineConfig, devices } from '@playwright/test';

const browser = process.env.E2E_BROWSER ?? 'webkit';
const project = name => ({
	name,
	use: { ...{ webkit: devices['Desktop Safari'], chromium: devices['Desktop Chrome'] }[name], browserName: name === 'chromium' ? 'chromium' : 'webkit' },
});

export default defineConfig({
	testDir: './tests',
	timeout: 20 * 60_000,
	expect: { timeout: 30_000 },
	retries: 0,
	workers: 1,
	reporter: [['list'], ['html', { open: 'never', outputFolder: 'report' }], ...(process.env.CI ? [['github']] : [])],
	use: { trace: 'retain-on-failure', video: 'retain-on-failure', screenshot: 'only-on-failure' },
	// A manifest check that says `"browser": "chromium"` is tagged @chromium and runs there (a webview that
	// Playwright's WebKit build cannot load); a project without checks starts no browser.
	projects: browser === 'chromium' ? [project(browser)]
		: [{ ...project(browser), grepInvert: /@chromium/ }, { ...project('chromium'), grep: /@chromium/ }],
});
