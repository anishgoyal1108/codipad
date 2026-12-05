/*---------------------------------------------------------------------------------------------
 *  Copyright (c) CodiPad contributors. All rights reserved.
 *  Licensed under GPL-3.0-only. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Connect a CodiPad window to a VS Code Server on another machine (for example the desktop's
 * codipad-remote server published by `tailscale serve`). The UI stays in CodiPad; the server
 * runs the workspace extension host, terminals, tasks, and file system.
 *
 *  - The server's connection token is kept in the native Keychain, per authority.
 *  - iPadOS App Transport Security refuses cleartext connections to other machines, so every
 *    non-loopback server uses wss:// for the remote connection and https:// for remote resources.
 */

import { RunOnceScheduler } from '../../base/common/async.js';
import { Emitter } from '../../base/common/event.js';
import { Disposable } from '../../base/common/lifecycle.js';
import { RemoteAuthorities } from '../../base/common/network.js';
import { IWebSocket, IWebSocketCloseEvent, IWebSocketFactory } from '../../platform/remote/browser/browserSocketFactory.js';
import { RemoteAuthorityResolverError, RemoteAuthorityResolverErrorCode } from '../../platform/remote/common/remoteAuthorityResolver.js';
import { isLoopbackHost, parseAuthorityWithPort } from '../../platform/remote/common/remoteHosts.js';
import { callNative, isNativeAvailable } from './nativeBridge.js';

const TOKEN_KEY_PREFIX = 'codipad.remoteServer.connectionToken/';
const CONNECTION_TOKEN = /^[0-9A-Za-z_-]+$/;
const connectionTokens = new Map<string, string>();

export interface RemoteServerAddress {
	readonly authority: string;
	readonly token: string;
	readonly folder?: string;
}

function bare(host: string): string {
	return host.replace(/^\[(.*)\]$/, '$1');
}

/** Parse the URL that `ipad-remote url` prints: https://<host>[:port]/?tkn=<token>[&folder=<path>]. */
export function parseRemoteServerUrl(input: string): RemoteServerAddress {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error('Enter the full https:// URL that `ipad-remote url` prints.');
	}
	const loopback = isLoopbackHost(bare(url.hostname));
	if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
		throw new Error('Use the https:// address. iPadOS only allows encrypted connections to other machines.');
	}
	if (url.pathname !== '/' && url.pathname !== '') {
		throw new Error('Use the server root URL. Server base paths are not supported.');
	}
	const token = url.searchParams.get('tkn') ?? '';
	if (!CONNECTION_TOKEN.test(token)) {
		throw new Error('The URL has no valid tkn= connection token.');
	}
	const folder = url.searchParams.get('folder') ?? undefined;
	if (folder !== undefined && !folder.startsWith('/')) {
		throw new Error('folder= must be an absolute path on the server.');
	}
	const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
	return { authority: `${url.hostname}:${port}`, token, folder };
}

/** Whether a plain host:port authority needs TLS (every host except this device). */
export function remoteAuthorityUsesTls(authority: string): boolean {
	if (authority.includes('+')) { return false; }
	return !isLoopbackHost(bare(parseAuthorityWithPort(authority).host));
}

export async function saveRemoteServerToken(authority: string, token: string): Promise<void> {
	if (!CONNECTION_TOKEN.test(token)) { throw new Error('Invalid connection token'); }
	await callNative('secrets.set', { key: TOKEN_KEY_PREFIX + authority, value: token });
	connectionTokens.set(authority, token);
}

/** Read the stored token into the synchronous cache used during authority resolution. */
export async function loadRemoteServerToken(authority: string): Promise<string | undefined> {
	if (!isNativeAvailable()) { return undefined; }
	const value = await callNative<string | null>('secrets.get', { key: TOKEN_KEY_PREFIX + authority });
	if (typeof value === 'string' && CONNECTION_TOKEN.test(value)) {
		connectionTokens.set(authority, value);
		return value;
	}
	connectionTokens.delete(authority);
	return undefined;
}

/** A token exists only for servers the user added with Connect to Remote Server. */
export function remoteServerConnectionToken(authority: string): string | undefined {
	return connectionTokens.get(authority);
}

/** Configure resource URLs before the first remote icon or font is requested. */
export function prepareRemoteResources(authority: string): void {
	if (!authority.includes('+') && remoteAuthorityUsesTls(authority)) {
		RemoteAuthorities.setPreferredWebSchema('https');
	}
}

/** The stock factory picks ws:// from the page origin (http://127.0.0.1); use wss:// for other hosts. */
export function secureRemoteWebSocketUrl(url: string): string {
	const parsed = new URL(url);
	if (parsed.protocol === 'ws:' && !isLoopbackHost(bare(parsed.hostname))) {
		parsed.protocol = 'wss:';
	}
	return parsed.toString();
}

class NativeRemoteWebSocket extends Disposable implements IWebSocket {

	private readonly _onData = this._register(new Emitter<ArrayBuffer>());
	readonly onData = this._onData.event;
	private readonly _onOpen = this._register(new Emitter<void>());
	readonly onOpen = this._onOpen.event;
	private readonly _onClose = this._register(new Emitter<IWebSocketCloseEvent>());
	readonly onClose = this._onClose.event;
	private readonly _onError = this._register(new Emitter<unknown>());
	readonly onError = this._onError.event;

	private readonly socket: WebSocket;
	private closed = false;

	constructor(url: string) {
		super();
		this.socket = new WebSocket(url);
		this.socket.binaryType = 'arraybuffer';

		// Error events carry no detail. Hold one briefly so the close event can explain it.
		let pendingError: unknown;
		let hasPendingError = false;
		const flushError = () => {
			hasPendingError = false;
			this._onError.fire(pendingError);
		};
		const errorRunner = this._register(new RunOnceScheduler(flushError, 0));

		this.socket.onmessage = event => {
			if (event.data instanceof ArrayBuffer) { this._onData.fire(event.data); }
		};
		this.socket.onopen = () => this._onOpen.fire();
		this.socket.onerror = event => {
			pendingError = event;
			hasPendingError = true;
			errorRunner.schedule();
		};
		this.socket.onclose = event => {
			this.closed = true;
			if (hasPendingError) {
				errorRunner.cancel();
				if (!navigator.onLine) {
					pendingError = new RemoteAuthorityResolverError('Browser is offline', RemoteAuthorityResolverErrorCode.TemporarilyNotAvailable, event);
				} else if (!event.wasClean) {
					pendingError = new RemoteAuthorityResolverError(event.reason || `WebSocket close with status code ${event.code}`, RemoteAuthorityResolverErrorCode.TemporarilyNotAvailable, event);
				}
				flushError();
			}
			this._onClose.fire({ code: event.code, reason: event.reason, wasClean: event.wasClean, event });
		};
	}

	send(data: ArrayBuffer | ArrayBufferView<ArrayBuffer>): void {
		if (!this.closed) { this.socket.send(data); }
	}

	close(): void {
		this.closed = true;
		this.socket.onmessage = null;
		this.socket.close();
		this.dispose();
	}
}

export class NativeRemoteWebSocketFactory implements IWebSocketFactory {
	create(url: string, _debugLabel: string): IWebSocket {
		return new NativeRemoteWebSocket(secureRemoteWebSocketUrl(url));
	}
}
