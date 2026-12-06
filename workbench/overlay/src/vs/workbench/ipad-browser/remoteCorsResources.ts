/*---------------------------------------------------------------------------------------------
 *  CodiPad iPad workbench — remote extension resources that the browser loads in CORS mode.
 *
 *  The workbench draws a remote extension's icon in the activity bar or a pane header as a CSS
 *  mask and loads its icon fonts with `@font-face`. WebKit fetches both in CORS mode. Their
 *  browser URL is `https://<server>/…/vscode-remote-resource?path=…&tkn=…`, cross-origin for this
 *  page's loopback origin, and the server sends `Access-Control-Allow-Origin` only for its own web
 *  endpoint, so the response is blocked and the icon stays empty.
 *
 *  These resources are read through the file service, over the server connection, and given to
 *  CSS as `blob:` URLs of this page. Images that are not masks keep the server URL: they need no
 *  CORS.
 *--------------------------------------------------------------------------------------------*/

import { setCorsUrlResolver } from '../../base/browser/cssValue.js';
import { IDisposable, toDisposable } from '../../base/common/lifecycle.js';
import { getMediaMime } from '../../base/common/mime.js';
import { Schemas } from '../../base/common/network.js';
import { IFileService } from '../../platform/files/common/files.js';
import { ILogService } from '../../platform/log/common/log.js';

export function installRemoteCorsResources(fileService: IFileService, logService: ILogService): IDisposable {
	// Per resource: its URL once read, a promise while it is read, undefined when it cannot be read.
	const urls = new Map<string, string | Promise<string | undefined> | undefined>();
	setCorsUrlResolver(uri => {
		if (uri.scheme !== Schemas.vscodeRemote) { return undefined; }
		const key = uri.toString();
		if (!urls.has(key)) {
			urls.set(key, fileService.readFile(uri).then(content => {
				return URL.createObjectURL(new Blob([content.value.buffer as Uint8Array<ArrayBuffer>], { type: getMediaMime(uri.path) }));
			}, error => {
				logService.warn(`[codipad-remote] Cannot read ${key}`, error);
				return undefined;
			}).then(url => {
				urls.set(key, url);
				return url;
			}));
		}
		return urls.get(key);
	});
	return toDisposable(() => setCorsUrlResolver(undefined));
}
