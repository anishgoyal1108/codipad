/*---------------------------------------------------------------------------------------------
 *  CodiPad iPad workbench — Settings Sync over the native request bridge.
 *
 *  Settings Sync is enabled only when the build supplies `configurationSync.store` in product.json
 *  (`scripts/build.py --with-settings-sync`). Without it, ipadMain keeps the explicitly disabled
 *  account, enablement and auto-sync services from disabledPlatformServices.ts.
 *
 *  The upstream store client talks to the sync service with `IRequestService`. In WKWebView the
 *  workbench's browser request service is subject to CORS, and the sync service only answers the
 *  origins it was built for. The store service here is upstream `UserDataSyncStoreService` with a
 *  request service that goes through the native `sync.request` bridge instead; the native client
 *  only accepts HTTPS URLs on the hosts listed in the bundled product's sync store.
 *
 *  Authentication is unchanged: accounts come from the workbench authentication service, i.e. the
 *  bundled `github-authentication` / `microsoft-authentication` extensions in the Node host.
 *--------------------------------------------------------------------------------------------*/

import { CancellationToken } from '../../base/common/cancellation.js';
import { IRequestContext, IRequestOptions } from '../../base/parts/request/common/request.js';
import { IProductConfiguration } from '../../base/common/product.js';
import { ILogService } from '../../platform/log/common/log.js';
import { IEnvironmentService } from '../../platform/environment/common/environment.js';
import { IFileService } from '../../platform/files/common/files.js';
import { IProductService } from '../../platform/product/common/productService.js';
import { IStorageService } from '../../platform/storage/common/storage.js';
import { IUserDataSyncLogService, IUserDataSyncStoreManagementService } from '../../platform/userDataSync/common/userDataSync.js';
import { UserDataSyncStoreService } from '../../platform/userDataSync/common/userDataSyncStoreService.js';
import { MarketplaceRequestService } from './marketplaceRequestService.js';

/** Build-time product key that overrides the `X-Client-Name` header sent to the sync store. */
const CLIENT_NAME_KEY = 'codipadSettingsSyncClientName';

/** True when the bundled product names a sync store with at least one authentication provider. */
export function isSettingsSyncConfigured(product: Readonly<IProductConfiguration>): boolean {
	const store = product['configurationSync.store'];
	return !!store && typeof store.url === 'string' && store.url.startsWith('https://')
		&& !!store.authenticationProviders && Object.keys(store.authenticationProviders).length > 0;
}

/** `sync.request` channel, optionally pinning the client name the store sees. */
export class NativeSyncRequestService extends MarketplaceRequestService {

	constructor(logService: ILogService, private readonly clientName: string | undefined) {
		super(logService, 'sync');
	}

	override request(options: IRequestOptions, token: CancellationToken): Promise<IRequestContext> {
		if (this.clientName) {
			options = { ...options, headers: { ...options.headers, 'X-Client-Name': this.clientName } };
		}
		return super.request(options, token);
	}
}

/** Upstream store service; only its request path differs. */
export class NativeUserDataSyncStoreService extends UserDataSyncStoreService {

	constructor(
		@IUserDataSyncStoreManagementService userDataSyncStoreManagementService: IUserDataSyncStoreManagementService,
		@IProductService productService: IProductService,
		@IUserDataSyncLogService logService: IUserDataSyncLogService,
		@IEnvironmentService environmentService: IEnvironmentService,
		@IFileService fileService: IFileService,
		@IStorageService storageService: IStorageService,
	) {
		const clientName = (productService as unknown as Record<string, unknown>)[CLIENT_NAME_KEY];
		super(
			userDataSyncStoreManagementService,
			productService,
			new NativeSyncRequestService(logService, typeof clientName === 'string' && clientName ? clientName : undefined),
			logService,
			environmentService,
			fileService,
			storageService,
		);
	}
}
