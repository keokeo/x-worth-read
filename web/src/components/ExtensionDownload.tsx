import {
  EXTENSION_DOWNLOAD_URL,
  EXTENSION_RELEASES_URL,
  EXTENSION_VERSION,
  GITHUB_REPO_URL,
} from "@/lib/extension-release";

const STEPS: { title: string; body: React.ReactNode }[] = [
  { title: "解压 ZIP", body: "把下载的压缩包解压到一个固定文件夹（之后别删）。" },
  {
    title: "开启开发者模式",
    body: (
      <>
        地址栏打开{" "}
        <code className="rounded bg-white px-1 py-0.5 font-mono text-[11px] text-[#0F172A]">
          chrome://extensions
        </code>
        ，打开右上角「开发者模式」。
      </>
    ),
  },
  {
    title: "加载扩展",
    body: "点「加载已解压的扩展程序」，选中刚解压出来的文件夹。",
  },
  {
    title: "打开 x.com 即用",
    body: "无需任何配置；想不限额可在插件设置里填自己的 Gemini Key（可选）。",
  },
];

export function ExtensionDownload() {
  return (
    <section
      id="install-guide"
      aria-labelledby="install-guide-title"
      className="mb-7 scroll-mt-4 rounded-2xl border-[1.5px] border-[#DDE5EE] bg-white p-5 shadow-[0_6px_18px_rgba(15,23,42,0.04)]"
    >
      <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <h2
            id="install-guide-title"
            className="text-base font-extrabold text-[#0F172A]"
          >
            装上 Chrome 插件，刷 X 时自动出评分
          </h2>
          <p className="mt-1 text-xs leading-relaxed text-[#526071]">
            不爬 X、不碰 X Cookie。信息流里的长文直接显示 S/A/B/C 等级，一键展开避雷卡、复制 PNG 图卡。
          </p>
          <p className="mt-1.5 text-[11.5px] leading-relaxed text-[#64748B]">
            支持 Chrome / Edge 等 Chromium 内核的电脑浏览器，手机暂不支持。暂未上架应用商店，新版本需手动下载替换：更新时请直接覆盖原文件夹并在{" "}
            <code className="rounded bg-[#F1F5F9] px-1 py-0.5 font-mono text-[11px] text-[#0F172A]">
              chrome://extensions
            </code>{" "}
            点击刷新，不要先点「移除」（否则会清空浏览器本地历史记录）。
          </p>
        </div>

        <div className="flex shrink-0 flex-col gap-2 sm:items-end">
          <a
            href={EXTENSION_DOWNLOAD_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="extension-download"
            className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#059669] px-5 py-2.5 text-sm font-bold text-white shadow-sm transition hover:bg-[#047857]"
          >
            <span aria-hidden="true">↓</span>
            下载 Chrome 插件 v{EXTENSION_VERSION}
          </a>
          <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs font-semibold text-[#475569] sm:justify-end">
            <a
              href={EXTENSION_RELEASES_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline-offset-2 hover:text-[#0F172A] hover:underline"
            >
              全部版本 / 更新说明 ↗
            </a>
            <a
              href={GITHUB_REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="underline-offset-2 hover:text-[#0F172A] hover:underline"
            >
              GitHub 源码 ↗
            </a>
          </div>
        </div>
      </div>

      <ol className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {STEPS.map((step, i) => (
          <li
            key={step.title}
            className="flex gap-2.5 rounded-xl bg-[#F1F5F9] px-3 py-2.5"
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#0F172A] text-[11px] font-black text-white">
              {i + 1}
            </span>
            <div className="min-w-0">
              <div className="text-xs font-bold text-[#0F172A]">{step.title}</div>
              <div className="mt-0.5 text-[11.5px] leading-relaxed text-[#475569]">
                {step.body}
              </div>
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
