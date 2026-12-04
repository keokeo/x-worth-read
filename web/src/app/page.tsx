import { ExtensionDownload } from "@/components/ExtensionDownload";
import { LeaderboardApp } from "@/components/LeaderboardApp";
import { getStorage } from "@/lib/db";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const storage = getStorage();
  const initialData = await storage.listLeaderboard({
    view: "all",
    sort: "score",
    limit: 30,
  });

  return (
    <LeaderboardApp
      initialData={initialData}
      installGuide={<ExtensionDownload />}
    />
  );
}
