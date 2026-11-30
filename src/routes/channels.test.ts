import { describe, expect, it } from "vitest";
import { channelPage, channelShareUrl } from "./channels.js";

describe("channel links", () => {
  it("builds a /c/ link under the public base URL", () => {
    expect(channelShareUrl("aivora-news")).toMatch(/^https?:\/\/[^/]+\/c\/aivora-news$/);
  });

  it("escapes the channel name and description in the landing page", () => {
    const html = channelPage({
      name: `<script>alert("x")</script>`,
      slug: "news",
      description: `Tom & "Jerry"`,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&#60;script&#62;");
    expect(html).toContain("Tom &#38; &#34;Jerry&#34;");
    expect(html).toContain(`href="aivora://channel/news"`);
  });
});
