import { describe, expect, it, vi } from "vitest";
import { fetchTweetFromFxTwitter, NotLongFormError } from "../fxtwitter";

function mockJsonFetch(payload: unknown) {
  return vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => payload,
  }));
}

describe("FxTwitter X-Article-only eligibility", () => {
  const tweetId = "2126661354790785901";

  it("accepts a real X Article with primary tweet.article content blocks", async () => {
    const fetchImpl = mockJsonFetch({
      tweet: {
        id: tweetId,
        text: "https://t.co/article-link",
        likes: 120,
        bookmarks: 300,
        replies: 15,
        retweets: 20,
        views: 15000,
        author: { name: "Author", screen_name: "author_x", avatar_url: null },
        article: {
          title: "Real X Article Title",
          content: {
            blocks: [{ text: "第一段硬核实测。" }, { text: "第二段详细数据。" }],
          },
        },
      },
    });

    const tweet = await fetchTweetFromFxTwitter(tweetId, {
      fetchImpl: fetchImpl as never,
    });
    expect(tweet.is_article).toBe(true);
    expect(tweet.title).toBe("Real X Article Title");
    expect(tweet.content).toBe("第一段硬核实测。\n第二段详细数据。");
    expect(tweet.url).toBe(`https://x.com/author_x/status/${tweetId}`);
  });

  it("rejects Blue-V long posts (even >2000 chars with note_tweet/raw_text) with 422 NotLongFormError", async () => {
    const fetchImpl = mockJsonFetch({
      tweet: {
        id: tweetId,
        text: "这是一篇超过两千字的蓝V长贴正文内容，包含大量细节但并非 X Article。".repeat(80),
        raw_text: { text: "raw note tweet text".repeat(100) },
        note_tweet: { text: "note tweet text".repeat(100) },
        author: { name: "LongPost", screen_name: "long_post_user" },
      },
    });

    await expect(
      fetchTweetFromFxTwitter(tweetId, { fetchImpl: fetchImpl as never })
    ).rejects.toMatchObject({
      name: "NotLongFormError",
      code: "NOT_LONG_FORM",
      statusCode: 422,
    });
  });

  it("rejects a normal tweet or long post that merely quotes an X Article via tweet.quote", async () => {
    const fetchImpl = mockJsonFetch({
      tweet: {
        id: tweetId,
        text: "这篇长文写得很好，推荐大家看看！".repeat(30),
        author: { name: "Quoter", screen_name: "quoter_user" },
        quote: {
          article: {
            title: "Quoted X Article",
            content: {
              blocks: [{ text: "被引用长文正文".repeat(30) }],
            },
          },
        },
      },
    });

    await expect(
      fetchTweetFromFxTwitter(tweetId, { fetchImpl: fetchImpl as never })
    ).rejects.toBeInstanceOf(NotLongFormError);
  });

  it("rejects empty tweet.article objects without title, blocks, or preview_text", async () => {
    const fetchImpl = mockJsonFetch({
      tweet: {
        id: tweetId,
        text: "普通推文正文".repeat(100),
        author: { name: "Empty", screen_name: "empty_article" },
        article: { title: "   ", content: { blocks: [] } },
      },
    });

    await expect(
      fetchTweetFromFxTwitter(tweetId, { fetchImpl: fetchImpl as never })
    ).rejects.toBeInstanceOf(NotLongFormError);
  });
});
