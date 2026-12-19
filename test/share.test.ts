import { describe, expect, it } from "vitest";
import { parseBotUsername, parseChannelUrl, SHARE_TEXT, shareKeyboard, shareTarget } from "../src/share";
import { channelLine } from "../src/webhook";

describe("share button", () => {
  it("shares the channel when there is one, else the bot, else nothing", () => {
    expect(shareTarget({ channelUrl: "https://t.me/chan_name", botUsername: "MyBot" })).toBe(
      "https://t.me/chan_name",
    );
    expect(shareTarget({ channelUrl: "", botUsername: "MyBot" })).toBe("https://t.me/MyBot");
    expect(shareKeyboard({ channelUrl: "", botUsername: "" })).toBeUndefined();
  });

  it("opens Telegram's share sheet with the link and the pitch", () => {
    const kb = shareKeyboard({ channelUrl: "", botUsername: "MyBot" });
    const button = kb?.inline_keyboard[0]?.[0];
    expect(button?.text).toBe("📤 שיתוף הבוט");
    const url = new URL(button?.url ?? "");
    expect(url.origin + url.pathname).toBe("https://t.me/share/url");
    expect(url.searchParams.get("url")).toBe("https://t.me/MyBot");
    expect(url.searchParams.get("text")).toBe(SHARE_TEXT);
    expect(
      shareKeyboard({ channelUrl: "https://t.me/chan_name", botUsername: "" })?.inline_keyboard[0]?.[0]?.text,
    ).toBe("📤 שיתוף הערוץ");
  });

  it("accepts the usual ways to write a channel or bot, and nothing else", () => {
    for (const raw of [
      "https://t.me/chan_name",
      "t.me/chan_name/",
      "@chan_name",
      "http://telegram.me/chan_name",
    ])
      expect(parseChannelUrl(raw)).toBe("https://t.me/chan_name");
    for (const raw of [
      "",
      "https://evil.example/chan_name",
      "https://t.me/+invite",
      "https://t.me/ab",
      "javascript:x",
    ])
      expect(parseChannelUrl(raw)).toBe("");
    expect(parseBotUsername("@TrumpHebrewBot")).toBe("TrumpHebrewBot");
    expect(parseBotUsername("bad name")).toBe("");
  });

  it("points the welcome to the channel only when it is set", () => {
    expect(channelLine("")).toBe("");
    expect(channelLine("https://t.me/chan_name")).toContain("https://t.me/chan_name");
  });
});
