import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "X WorthRead · X 长文避雷评分 & 公开好文榜",
  description:
    "3 秒定去留：100% 按正文含金量评分（不看点赞与评论），筛选真正值得精读的 X 长文，避开标题党与 AI 注水；提供免费 Chrome 插件，刷 X 时自动显示评分。",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">{children}</body>
    </html>
  );
}
