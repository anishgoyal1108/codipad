/*---------------------------------------------------------------------------------------------
 *  CodiPad iPad workbench — extension resource loader (themes, icon themes, grammars, snippets).
 *
 *  Upstream's browser loader (`platform/extensionResourceLoader/browser`) turns every resource into
 *  a browser URL and calls `fetch()`. For an extension on a remote server that URL is
 *  `https://<server>/…/vscode-remote-resource?path=…&tkn=…`, a cross-origin request from this
 *  page's loopback origin. The server sends `Access-Control-Allow-Origin` only for its own web
 *  endpoint, so WebKit blocks the response and a remote color theme can never be applied.
 *
 *  Remote resources are read through the file service instead: the remote file system provider is
 *  registered over the server connection (`RemoteFileSystemProviderClient.register` in ipadMain)
 *  and needs no CORS. Everything else is read as the browser loader does; its class is not
 *  exported, so its `readExtensionResource` is repeated below.
 *--------------------------------------------------------------------------------------------*/

import { URI } from '../../base/common/uri.js';
import { FileAccess, Schemas } from '../../base/common/network.js';
import { InstantiationType, registerSingleton } from '../../platform/instantiation/common/extensions.js';
import { IFileService } from '../../platform/files/common/files.js';
import { IProductService } from '../../platform/product/common/productService.js';
import { IStorageService } from '../../platform/storage/common/storage.js';
import { IEnvironmentService } from '../../platform/environment/common/environment.js';
import { ILogService } from '../../platform/log/common/log.js';
import { IConfigurationService } from '../../platform/configuration/common/configuration.js';
import { AbstractExtensionResourceLoaderService, IExtensionResourceLoaderService } from '../../platform/extensionResourceLoader/common/extensionResourceLoader.js';
import { IExtensionGalleryManifestService } from '../../platform/extensionManagement/common/extensionGalleryManifest.js';

class RemoteExtensionResourceLoaderService extends AbstractExtensionResourceLoaderService {

	declare readonly _serviceBrand: undefined;

	constructor(
		@IFileService fileService: IFileService,
		@IStorageService storageService: IStorageService,
		@IProductService productService: IProductService,
		@IEnvironmentService environmentService: IEnvironmentService,
		@IConfigurationService configurationService: IConfigurationService,
		@IExtensionGalleryManifestService extensionGalleryManifestService: IExtensionGalleryManifestService,
		@ILogService logService: ILogService,
	) {
		super(fileService, storageService, productService, environmentService, configurationService, extensionGalleryManifestService, logService);
	}

	async readExtensionResource(uri: URI): Promise<string> {
		if (uri.scheme === Schemas.vscodeRemote) {
			const result = await this._fileService.readFile(uri);
			return result.value.toString();
		}

		uri = FileAccess.uriToBrowserUri(uri);

		if (uri.scheme !== Schemas.http && uri.scheme !== Schemas.https && uri.scheme !== Schemas.data) {
			const result = await this._fileService.readFile(uri);
			return result.value.toString();
		}

		const requestInit: RequestInit = {};
		if (await this.isExtensionGalleryResource(uri)) {
			requestInit.headers = await this.getExtensionGalleryRequestHeaders();
			requestInit.mode = 'cors'; /* set mode to cors so that above headers are always passed */
		}

		const response = await fetch(uri.toString(true), requestInit);
		if (response.status !== 200) {
			this._logService.info(`Request to '${uri.toString(true)}' failed with status code ${response.status}`);
			throw new Error(response.statusText);
		}
		return response.text();
	}
}

registerSingleton(IExtensionResourceLoaderService, RemoteExtensionResourceLoaderService, InstantiationType.Delayed);
