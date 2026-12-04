import pkg from "../../package.json";

/**
 * 插件发布信息的唯一来源。发版时只需同步 web/package.json 的 version
 * （与 extension/manifest.json 保持一致，单测会校验），下载直链自动跟随。
 */
export const EXTENSION_VERSION: string = pkg.version;

export const GITHUB_REPO_URL = "https://github.com/keokeo/x-worth-read";

export const EXTENSION_ZIP_NAME = `x-worth-read-extension-v${EXTENSION_VERSION}.zip`;

export const EXTENSION_DOWNLOAD_URL = `${GITHUB_REPO_URL}/releases/download/v${EXTENSION_VERSION}/${EXTENSION_ZIP_NAME}`;

export const EXTENSION_RELEASES_URL = `${GITHUB_REPO_URL}/releases/latest`;
