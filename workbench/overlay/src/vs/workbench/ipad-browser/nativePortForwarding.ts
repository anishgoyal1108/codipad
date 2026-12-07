// Forwards ports of a remote server: a loopback listener in the app, piped to the server's tunnel.

import { VSBuffer, decodeBase64, encodeBase64 } from '../../base/common/buffer.js';
import { Emitter } from '../../base/common/event.js';
import { Disposable, IDisposable } from '../../base/common/lifecycle.js';
import { URI } from '../../base/common/uri.js';
import { ISocket, SocketCloseEvent, SocketCloseEventType, SocketDiagnosticsEventType } from '../../base/parts/ipc/common/ipc.net.js';
import { IExternalUriResolver } from '../../platform/opener/common/opener.js';
import { IConnectionOptions, connectRemoteAgentTunnel } from '../../platform/remote/common/remoteAgentConnection.js';
import { RemoteConnectionType, WebSocketRemoteConnection } from '../../platform/remote/common/remoteAuthorityResolver.js';
import { ISocketFactory, RemoteSocketFactoryService } from '../../platform/remote/common/remoteSocketFactoryService.js';
import { ITunnelService, extractLocalHostUriMetaDataForPortMapping, isAllInterfaces, isLocalhost } from '../../platform/tunnel/common/tunnel.js';
import type { ITunnel, ITunnelOptions, ITunnelProvider } from '../browser/web.api.js';
import { callNative } from './nativeBridge.js';

const HEADER_END = VSBuffer.fromString('\r\n\r\n');
const MAX_HEADER_BYTES = 16 * 1024;

// A chunk of a native stream as base64; the empty string is the end of the stream.
function receive(connection: string): Promise<string> {
	return callNative<string>('tunnel.receive', { connection });
}

function send(connection: string, data: string): Promise<void> {
	return callNative<void>('tunnel.send', { connection, data });
}

function close(id: string): Promise<void> {
	return callNative<void>('tunnel.close', { id }).catch(() => { });
}

async function pipe(from: string, to: string, first?: Promise<string>): Promise<void> {
	for (let data = await (first ?? receive(from)); data; data = await receive(from)) {
		await send(to, data);
	}
}

// Carries the tunnel handshake; `detach` then hands the native stream over for piping.
class NativeTunnelSocket extends Disposable implements ISocket {

	private readonly _onData = this._register(new Emitter<VSBuffer>());
	private readonly _onClose = this._register(new Emitter<SocketCloseEvent>());
	private readonly _onEnd = this._register(new Emitter<void>());
	private writes: Promise<void> = Promise.resolve();
	private failure: Error | undefined;
	private pending: Promise<string> | undefined;
	private started = false;
	private attached = true;
	private closed = false;

	constructor(private readonly connection: string, private readonly initial: VSBuffer) {
		super();
	}

	onData(listener: (e: VSBuffer) => void): IDisposable {
		const subscription = this._onData.event(listener);
		if (!this.started) {
			this.started = true;
			void this.pump();
		}
		return subscription;
	}

	onClose(listener: (e: SocketCloseEvent) => void): IDisposable {
		return this._onClose.event(listener);
	}

	onEnd(listener: () => void): IDisposable {
		return this._onEnd.event(listener);
	}

	private async pump(): Promise<void> {
		await Promise.resolve();
		if (this.attached && this.initial.byteLength) {
			this._onData.fire(this.initial);
		}
		try {
			while (this.attached) {
				this.pending = receive(this.connection);
				const data = await this.pending;
				// A chunk that arrives after the handshake stays in `pending` for the pipe.
				if (!this.attached) { return; }
				this.pending = undefined;
				if (!data) { break; }
				this._onData.fire(decodeBase64(data));
			}
			this.acceptClose(undefined);
		} catch (error) {
			this.acceptClose(error instanceof Error ? error : new Error(String(error)));
		}
	}

	private acceptClose(error: Error | undefined): void {
		if (this.closed || !this.attached) { return; }
		this.closed = true;
		this._onClose.fire({ type: SocketCloseEventType.NodeSocketCloseEvent, hadError: !!error, error });
		this._onEnd.fire();
	}

	write(buffer: VSBuffer): void {
		if (this.closed || !this.attached || !buffer.byteLength) { return; }
		this.writes = this.writes.then(() => this.failure ? undefined : send(this.connection, encodeBase64(buffer))).catch(error => {
			this.failure ??= error instanceof Error ? error : new Error(String(error));
			this.acceptClose(this.failure);
		});
	}

	async drain(): Promise<void> {
		await this.writes;
		if (this.failure) { throw this.failure; }
	}

	end(): void {
		if (!this.attached) { return; }
		this.attached = false;
		this.closed = true;
		void this.writes.then(() => close(this.connection));
	}

	detach(): { readonly connection: string; readonly first: Promise<string> | undefined } {
		this.attached = false;
		return { connection: this.connection, first: this.pending };
	}

	override dispose(): void {
		this.end();
		super.dispose();
	}

	traceSocketEvent(_type: SocketDiagnosticsEventType, _data?: VSBuffer | Uint8Array | ArrayBuffer | ArrayBufferView): void { }
}

// The server pipes a tunnel only over a raw upgraded stream, which a browser WebSocket cannot be.
class NativeTunnelSocketFactory implements ISocketFactory<RemoteConnectionType.WebSocket> {

	constructor(private readonly tls: boolean) { }

	supports(): boolean {
		return true;
	}

	async connect({ host, port }: WebSocketRemoteConnection, path: string, query: string): Promise<ISocket> {
		const { connection } = await callNative<{ connection: string }>('tunnel.connect', { host, port, tls: this.tls });
		try {
			const key = encodeBase64(VSBuffer.wrap(crypto.getRandomValues(new Uint8Array(16))));
			const request = [
				`GET ${path}?${query}&skipWebSocketFrames=true HTTP/1.1`,
				`Host: ${host}:${port}`,
				'Connection: Upgrade',
				'Upgrade: websocket',
				'Sec-WebSocket-Version: 13',
				`Sec-WebSocket-Key: ${key}`
			].join('\r\n') + '\r\n\r\n';
			await send(connection, encodeBase64(VSBuffer.fromString(request)));
			let response = VSBuffer.alloc(0);
			let end = -1;
			while ((end = response.indexOf(HEADER_END)) < 0) {
				if (response.byteLength > MAX_HEADER_BYTES) { throw new Error('The server sent too many response headers'); }
				const data = await receive(connection);
				if (!data) { throw new Error('The server closed the tunnel connection'); }
				response = VSBuffer.concat([response, decodeBase64(data)]);
			}
			const status = response.slice(0, end).toString().split('\r\n', 1)[0];
			if (!/^HTTP\/1\.1 101 /.test(status)) { throw new Error(`The server refused the tunnel connection: ${status}`); }
			return new NativeTunnelSocket(connection, response.slice(end + HEADER_END.byteLength));
		} catch (error) {
			await close(connection);
			throw error;
		}
	}
}

export class NativePortForwarding {

	private connection: IConnectionOptions | undefined;

	readonly tunnelProvider: ITunnelProvider = {
		tunnelFactory: options => this.forward(options),
		features: { elevation: false, privacyOptions: [], protocol: true }
	};

	connect(options: Omit<IConnectionOptions, 'remoteSocketFactoryService'>, tls: boolean): void {
		const remoteSocketFactoryService = new RemoteSocketFactoryService();
		remoteSocketFactoryService.register(RemoteConnectionType.WebSocket, new NativeTunnelSocketFactory(tls));
		this.connection = { ...options, remoteSocketFactoryService };
	}

	private async forward(options: ITunnelOptions): Promise<ITunnel> {
		const connection = this.connection;
		if (!connection) { throw new Error('Port forwarding needs a connection to a remote server'); }
		const remoteAddress = options.remoteAddress;
		const remoteHost = isLocalhost(remoteAddress.host) || isAllInterfaces(remoteAddress.host) ? 'localhost' : remoteAddress.host;
		const { id, port } = await callNative<{ id: string; port: number }>('tunnel.listen', { port: options.localAddressPort ?? remoteAddress.port });
		const onDidDispose = new Emitter<void>();
		const streams = new Set<string>();
		let disposed = false;

		const relay = async (local: string): Promise<void> => {
			streams.add(local);
			let remote: string | undefined;
			try {
				const protocol = await connectRemoteAgentTunnel(connection, remoteHost, remoteAddress.port);
				const socket = protocol.getSocket() as NativeTunnelSocket;
				const buffered = protocol.readEntireBuffer();
				protocol.dispose();
				const stream = socket.detach();
				remote = stream.connection;
				streams.add(remote);
				await socket.drain();
				if (buffered.byteLength) { await send(local, encodeBase64(buffered)); }
				await Promise.race([pipe(local, remote), pipe(remote, local, stream.first)].map(done => done.catch(() => { })));
			} catch (error) {
				if (!disposed) { connection.logService.warn(`[codipad-remote] Cannot forward a connection to port ${remoteAddress.port}`, error); }
			} finally {
				streams.delete(local);
				await close(local);
				if (remote) {
					streams.delete(remote);
					await close(remote);
				}
			}
		};

		const accept = async (): Promise<void> => {
			while (!disposed) {
				let local: string;
				try {
					local = (await callNative<{ connection: string }>('tunnel.accept', { id })).connection;
				} catch (error) {
					if (!disposed) { connection.logService.warn(`[codipad-remote] The listener for port ${remoteAddress.port} stopped`, error); }
					return;
				}
				void relay(local);
			}
		};
		void accept();

		return {
			remoteAddress,
			localAddress: `127.0.0.1:${port}`,
			onDidDispose: onDidDispose.event,
			dispose: async () => {
				if (disposed) { return; }
				disposed = true;
				onDidDispose.fire();
				onDidDispose.dispose();
				await close(id);
				await Promise.all(Array.from(streams, close));
			}
		};
	}
}

// As on the desktop, `asExternalUri` resolves a localhost URI of the remote to its forwarded port.
export function nativePortForwardingResolver(tunnelService: ITunnelService): IExternalUriResolver {
	return {
		resolveExternalUri: async (uri, options) => {
			const target = options?.allowTunneling ? extractLocalHostUriMetaDataForPortMapping(uri) : undefined;
			if (!target) { return undefined; }
			let tunnel = await tunnelService.getExistingTunnel(target.address, target.port);
			if (!tunnel || typeof tunnel === 'string') {
				tunnel = await tunnelService.openTunnel(undefined, target.address, target.port);
			}
			if (!tunnel || typeof tunnel === 'string') { return undefined; }
			const opened = tunnel;
			const authority = /^https?:/.test(opened.localAddress) ? URI.parse(opened.localAddress).authority : opened.localAddress;
			return { resolved: uri.with({ authority }), dispose: () => { void opened.dispose(); } };
		}
	};
}
