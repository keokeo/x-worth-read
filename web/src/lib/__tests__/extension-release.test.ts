import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ExtensionDownload } from "@/components/ExtensionDownload";
import {
  EXTENSION_DOWNLOAD_URL,
  EXTENSION_RELEASES_URL,
  EXTENSION_VERSION,
} from "@/lib/extension-release";

const readJson = (rel: string) =>
  JSON.parse(readFileSync(path.resolve(__dirname, rel), "utf8")) as {
    version: string;
  };

describe("extension release constants", () => {
  it("web/package.json 与 extension/manifest.json 版本一致", () => {
    expect(EXTENSION_VERSION).toBe(readJson("../../../package.json").version);
    expect(EXTENSION_VERSION).toBe(
      readJson("../../../../extension/manifest.json").version
    );
  });

  it("下载直链由版本号生成", () => {
    expect(EXTENSION_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(EXTENSION_DOWNLOAD_URL).toBe(
      `https://github.com/keokeo/x-worth-read/releases/download/v${EXTENSION_VERSION}/x-worth-read-extension-v${EXTENSION_VERSION}.zip`
    );
    expect(EXTENSION_RELEASES_URL).toBe(
      "https://github.com/keokeo/x-worth-read/releases/latest"
    );
  });
});

describe("<ExtensionDownload />", () => {
  const html = renderToStaticMarkup(createElement(ExtensionDownload));

  it("渲染锚点、主按钮文案、直链与更新防丢提示", () => {
    expect(html).toContain('id="install-guide"');
    expect(html).toContain(`下载 Chrome 插件 v${EXTENSION_VERSION}`);
    expect(html).toContain(`href="${EXTENSION_DOWNLOAD_URL}"`);
    expect(html).toContain(`href="${EXTENSION_RELEASES_URL}"`);
    expect(html).toContain("chrome://extensions");
    expect(html).toContain("覆盖原文件夹");
    expect(html).toContain("移除");
  });

  it("所有外链都带 target=_blank 与 noopener noreferrer", () => {
    const anchors = html.match(/<a [^>]*>/g) ?? [];
    expect(anchors.length).toBeGreaterThanOrEqual(3);
    for (const a of anchors) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noopener noreferrer"');
    }
  });
});
