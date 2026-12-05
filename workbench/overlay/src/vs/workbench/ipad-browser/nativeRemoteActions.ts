/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See workbench/notices/VSCODE-LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

import { Schemas } from '../../base/common/network.js';
import Severity from '../../base/common/severity.js';
import { URI } from '../../base/common/uri.js';
import { localize, localize2 } from '../../nls.js';
import { Action2, registerAction2 } from '../../platform/actions/common/actions.js';
import { ContextKeyExpr } from '../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../platform/instantiation/common/instantiation.js';
import { IQuickInputService } from '../../platform/quickinput/common/quickInput.js';
import { IsSessionsWindowContext, RemoteNameContext, VirtualWorkspaceContext } from '../common/contextkeys.js';
import { IHostService } from '../services/host/browser/host.js';
import { parseRemoteServerUrl, saveRemoteServerToken } from './nativeRemoteServer.js';

// The pinned remote indicator skips this desktop action in WebKit's browser runtime.
registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'workbench.action.remote.close',
			category: localize2('remote.category', 'Remote'),
			title: localize2('remote.close', 'Close Remote Connection'),
			f1: true,
			precondition: ContextKeyExpr.and(ContextKeyExpr.or(RemoteNameContext, VirtualWorkspaceContext), IsSessionsWindowContext.negate())
		});
	}

	override run(accessor: ServicesAccessor): Promise<void> {
		return accessor.get(IHostService).openWindow({ forceReuseWindow: true, remoteAuthority: null });
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: 'codipad.remote.connectToServer',
			category: localize2('remote.category', 'Remote'),
			title: localize2('remote.connectToServer', 'Connect to Remote Server...'),
			f1: true,
			precondition: IsSessionsWindowContext.negate()
		});
	}

	override async run(accessor: ServicesAccessor): Promise<void> {
		const quickInput = accessor.get(IQuickInputService);
		const dialogs = accessor.get(IDialogService);
		const host = accessor.get(IHostService);
		const value = await quickInput.input({
			title: localize('remote.connectToServer.title', "Connect to Remote Server"),
			prompt: localize('remote.connectToServer.prompt', "Paste the URL that `ipad-remote url` prints on the server."),
			placeHolder: 'https://desktop.tailnet.ts.net/?tkn=...',
			password: true,
			ignoreFocusLost: true,
			validateInput: async input => {
				try {
					parseRemoteServerUrl(input);
					return undefined;
				} catch (error) {
					return error instanceof Error ? error.message : String(error);
				}
			}
		});
		if (!value) { return; }
		const server = parseRemoteServerUrl(value);
		const { confirmed } = await dialogs.confirm({
			type: Severity.Warning,
			message: localize('remote.connectToServer.confirm', "Connect to the remote server '{0}'?", server.authority),
			detail: localize('remote.connectToServer.confirmDetail', "Extensions, terminals, and tasks will run on that machine with your account's access. CodiPad saves the connection token in the Keychain and reconnects without asking again."),
			primaryButton: localize('remote.connectToServer.connect', "Connect"),
		});
		if (!confirmed) { return; }
		await saveRemoteServerToken(server.authority, server.token);
		if (server.folder) {
			const folderUri = URI.from({ scheme: Schemas.vscodeRemote, authority: server.authority, path: server.folder });
			await host.openWindow([{ folderUri }], { forceReuseWindow: true, remoteAuthority: server.authority });
		} else {
			await host.openWindow({ forceReuseWindow: true, remoteAuthority: server.authority });
		}
	}
});
