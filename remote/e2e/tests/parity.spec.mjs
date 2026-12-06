// End-to-end parity check: drive the VS Code web client served by codipad-remote, in WebKit (the engine
// CodiPad and Safari use), over the same URL the iPad opens. Everything it exercises runs on the host.
//
//   CODIPAD_REMOTE_URL       output of `codipad-remote url --e2e` (contains the access token)
//   CODIPAD_REMOTE_MANIFEST  the same manifest the host uses (ui.webviews, ui.notebook, activation_required)
import { test, expect } from '@playwright/test';
import fs from 'node:fs';

const target = process.env.CODIPAD_REMOTE_URL;
const manifestPath = process.env.CODIPAD_REMOTE_MANIFEST;
if (!target || !manifestPath) {
	throw new Error('Set CODIPAD_REMOTE_URL (codipad-remote url --e2e) and CODIPAD_REMOTE_MANIFEST');
}
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const ui = manifest.ui ?? {};
const url = new URL(target);
const token = url.searchParams.get('tkn');
const folder = url.searchParams.get('folder');
if (!token || !folder) {
	throw new Error('CODIPAD_REMOTE_URL must contain tkn= and folder= (use `codipad-remote url --e2e`)');
}

/** @type {import('@playwright/test').Page} */
let page;

// The tests share one connected window, as a user's session does. After a failed test Playwright starts
// a new worker for the tests that are left, so the window is opened and connected here, not in a test:
// every check runs, whatever failed before it.
test.beforeAll(async ({ browser }) => {
	// 1366x1024 is a 12.9-inch iPad in landscape.
	const context = await browser.newContext({ viewport: { width: 1366, height: 1024 } });
	page = await context.newPage();
	page.on('pageerror', error => console.log(`[page error] ${error.message}`));
	await page.goto(target);
	await expect(page.locator('.monaco-workbench')).toBeVisible({ timeout: 120_000 });
	await acceptTrustIfAsked();
});

test.afterAll(async () => {
	await page?.context().close();
});

async function snap(name) {
	await test.info().attach(name, { body: await page.screenshot(), contentType: 'image/png' });
}

/**
 * Accepts workspace trust and other expected modal dialogs; any other dialog fails the test with its
 * text, so the report says what blocked the UI.
 */
async function handleDialogs() {
	const box = page.locator('.monaco-dialog-box');
	for (let i = 0; i < 3 && await box.isVisible().catch(() => false); i++) {
		const text = (await box.innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
		console.log(`[dialog] ${text}`);
		test.info().annotations.push({ type: 'dialog', description: text });
		const accept = box.getByRole('button', { name: /Yes, I trust|^Trust|Allow|Continue|^OK$|^Yes$/i }).first();
		if (!(await accept.count())) {
			await snap('unexpected-dialog');
			throw new Error(`Unexpected dialog: ${text}`);
		}
		await accept.click({ timeout: 10_000 });
		await page.waitForTimeout(1_000);
	}
}

async function acceptTrustIfAsked() {
	const yes = page.getByRole('button', { name: /Yes, I trust/i });
	for (let i = 0; i < 10; i++) {
		if (await yes.isVisible().catch(() => false)) {
			await yes.click();
			return;
		}
		await page.waitForTimeout(1_000);
	}
}

/** Runs a command from the Command Palette by its title. */
async function runCommand(title) {
	await handleDialogs();
	await page.keyboard.press('Escape');
	await page.keyboard.press('F1');
	const input = page.locator('.quick-input-widget input.input');
	await expect(input).toBeVisible({ timeout: 15_000 });
	await input.fill(`>${title}`);
	const row = page.locator('.quick-input-list .monaco-list-row', { hasText: title }).first();
	await expect(row, `command "${title}" in the palette`).toBeVisible({ timeout: 20_000 });
	await row.click();
}

/** Reads a file on the host through the server's remote-resource route (authenticated by the cookie). */
async function readRemote(path) {
	const response = await page.request.get(
		`${url.origin}/vscode-remote-resource?path=${encodeURIComponent(path)}&tkn=${encodeURIComponent(token)}`);
	return response.ok() ? await response.text() : null;
}

async function openFile(name) {
	await runCommand('Go to File...');
	await page.locator('.quick-input-widget input.input').fill(name);
	await expect(page.locator('.quick-input-list .monaco-list-row', { hasText: name }).first())
		.toBeVisible({ timeout: 30_000 });
	await page.keyboard.press('Enter');
}

/**
 * The title of a manifest UI check. A check that says `"browser": "chromium"` is tagged, and the
 * Playwright config runs tagged checks in Chromium and the rest in WebKit.
 */
function titled(kind, check) {
	return `${kind}: ${check.name ?? check.id}${check.browser === 'chromium' ? ' @chromium' : ''}`;
}

async function terminalRun(command) {
	await runCommand('Terminal: Create New Terminal');
	const terminal = page.locator('.terminal-wrapper.active .xterm, .terminal-wrapper .xterm').last();
	await expect(terminal).toBeVisible({ timeout: 60_000 });
	await page.waitForTimeout(2_000);
	await handleDialogs();
	await terminal.click({ timeout: 30_000 });
	await page.waitForTimeout(1500); // let the shell print its prompt
	await page.keyboard.type(command, { delay: 5 });
	await page.keyboard.press('Enter');
}

/** Runs the host check from the remote terminal and returns its JSON report. */
async function hostCheck(extraArgs = '') {
	const reportPath = `${folder}/parity-report.json`;
	const started = Date.now();
	await terminalRun(`rm -f parity-report.json parity-report.txt; ./run-check.sh ${extraArgs}; echo CODIPAD_CHECK_EXIT=$?`);
	let report = null;
	await expect.poll(async () => {
		await handleDialogs();
		const text = await readRemote(reportPath);
		if (!text) { return false; }
		try { report = JSON.parse(text); } catch { return false; }
		return Date.parse(report.time) >= started - 120_000;
	}, { message: `report at ${reportPath}`, timeout: 8 * 60_000, intervals: [5_000] }).toBe(true);
	await test.info().attach(`host-check${extraArgs ? '-' + extraArgs.replace(/\W+/g, '') : ''}.json`,
		{ body: JSON.stringify(report, null, 1), contentType: 'application/json' });
	return report;
}

function failures(report, group) {
	return report.results.filter(r => r.status === 'fail' && (!group || r.group === group))
		.map(r => `${r.group}/${r.name}: ${r.detail}`);
}

/** The ids of the workbench's webviews: each iframe.webview carries its id as its name. */
function webviewNames() {
	return page.locator('iframe.webview').evaluateAll(frames => frames.map(frame => frame.name));
}

/**
 * Says how far the webviews opened since `before` got. A webview's iframe loads pre/index.html, which
 * shows the extension's document in iframe#active-frame. 'visible' means that document has a box and
 * rendered text on screen (matching `text`, when given); any other answer names the level that is missing.
 */
async function webviewContent(before, text) {
	const levels = ['no webview iframe', 'no active frame', 'active frame empty', 'text not found', 'visible'];
	let reached = 0;
	for (const name of (await webviewNames()).filter(name => !before.includes(name))) {
		const host = page.frameLocator(`iframe.webview[name="${name}"]`);
		const active = host.locator('iframe#active-frame');
		let level = 1;
		if (await active.count().catch(() => 0)) {
			const shown = await page.locator(`iframe.webview[name="${name}"]`).isVisible().catch(() => false)
				&& await active.isVisible().catch(() => false);
			const content = shown && await host.frameLocator('iframe#active-frame').locator('body').evaluate(body => {
				const box = body.getBoundingClientRect();
				const style = getComputedStyle(body);
				return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
					? body.innerText.trim() : '';
			}, null, { timeout: 5_000 }).catch(() => '');
			level = !content ? 2 : text && !new RegExp(text, 'i').test(content) ? 3 : 4;
		}
		reached = Math.max(reached, level);
	}
	return levels[reached];
}

test('connects to the server and opens the workspace', async () => {
	// The Explorer lists the e2e workspace, which only exists on the host: the remote connection works.
	await runCommand('View: Show Explorer');
	await expect(page.locator('.explorer-folders-view .monaco-list-row', { hasText: 'run-check.sh' }))
		.toBeVisible({ timeout: 120_000 });
	await expect(page.getByText(/Could not establish connection|Cannot reconnect/i)).toHaveCount(0);
	await snap('connected');
});

test('remote resources are readable with the session cookie', async () => {
	const text = await readRemote(`${folder}/README.md`);
	expect(text, 'GET /vscode-remote-resource for README.md').toContain('CodiPad remote');
});

test('host check passes: server, extensions, commands, dig hooks', async () => {
	const report = await hostCheck();
	await snap('host-check');
	expect(failures(report), 'required host checks').toEqual([]);
});

for (const webview of ui.webviews ?? []) {
	test(titled('webview opens', webview), async () => {
		if (webview.open) {
			await openFile(webview.open);
		}
		const before = await webviewNames();
		await runCommand(webview.command);
		// A blank panel has its iframes and no content, so the poll reports the first level that is missing.
		await expect.poll(() => webviewContent(before, webview.text), {
			message: `visible content in the ${webview.name} webview`, timeout: 90_000,
		}).toBe('visible');
		await snap(`webview-${webview.name}`);
	});
}

if (ui.notebook?.enabled) {
	test('notebook runs a cell on the host kernel', async () => {
		await openFile('parity.ipynb');
		const notebook = page.locator('.notebookOverlay').first();
		await expect(notebook).toBeVisible({ timeout: 60_000 });
		await page.waitForTimeout(3_000);
		await handleDialogs();
		await snap('notebook-opened');
		// Run the way a user would: the notebook toolbar's Run All, else the cell's own shortcut.
		const runAll = notebook.locator('.notebook-toolbar-container').getByText(/Run All/i).first();
		if (await runAll.isVisible().catch(() => false)) {
			await runAll.click();
		} else {
			await notebook.locator('.cell-editor-container .monaco-editor').first().click();
			await page.keyboard.press('Control+Enter');
		}
		const kernel = new RegExp(ui.notebook.kernel ?? 'Python', 'i');
		const deadline = Date.now() + 4 * 60_000;
		let ran = false;
		while (Date.now() < deadline && !ran) {
			const picker = page.locator('.quick-input-widget');
			if (await picker.isVisible().catch(() => false)) {
				const rows = page.locator('.quick-input-list .monaco-list-row');
				const match = rows.filter({ hasText: kernel }).first();
				await ((await match.count()) ? match : rows.first()).click().catch(() => {});
			}
			for (const frame of page.frames()) {
				if (await frame.getByText('PARITY_NOTEBOOK_OK').count().catch(() => 0)) { ran = true; break; }
			}
			if (!ran) { await page.waitForTimeout(3_000); }
		}
		await snap('notebook');
		expect(ran, 'PARITY_NOTEBOOK_OK printed by the notebook cell').toBe(true);
	});
}

test('extensions activate without errors', async () => {
	// Opening a Python file activates the Python stack (onLanguage:python).
	await openFile('parity.py');
	await expect(page.locator('.monaco-editor').first()).toBeVisible({ timeout: 30_000 });
	await page.waitForTimeout(20_000);
	const report = await hostCheck('--activation');
	await snap('activation');
	expect(failures(report, 'activation'), 'extensions that failed to activate').toEqual([]);
});
