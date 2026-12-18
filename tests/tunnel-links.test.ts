import { DOMParser } from "@xmldom/xmldom";
import { describe, expect, it, vi } from "vitest";
import { tunnelLinks } from "../src/client/lib/tunnel-links";

describe("the tunnel operator's links", () => {
  const read = (block: string | null) => {
    const { domain, links } = tunnelLinks(block);
    return { domain, links: links.map(link => [link.title, link.url.href]) };
  };

  it("reads the tunnel's domain and its operator's pages from the tunnel page", () => {
    const page = new DOMParser().parseFromString(
      '<html><head><script id="piik-tunnel" type="application/json">{"tunnelDomain":"piik.cc","links":'
        + '[{"title":"服务公告","url":"https://piik.cc/notice"},{"title":"违规举报","url":"https://piik.cc/report"}]}</script></head></html>',
      "text/html",
    );
    vi.stubGlobal("document", page);
    try {
      const { domain, links } = tunnelLinks();
      expect({ domain, links: links.map(link => [link.title, link.url.href]) }).toEqual({
        domain: "piik.cc",
        links: [["服务公告", "https://piik.cc/notice"], ["违规举报", "https://piik.cc/report"]],
      });
    } finally { vi.unstubAllGlobals(); }
  });

  it("names a page without a title by its host, opens HTTPS or HTTP on this device, and ignores fields it does not know", () => {
    expect(read('{"links":[{"url":"https://piik.cc/about?lang=zh","later":1},{"title":"","url":"http://[::1]:8443/"}],"later":1}'))
      .toEqual({ domain: undefined, links: [["piik.cc", "https://piik.cc/about?lang=zh"], ["[::1]:8443", "http://[::1]:8443/"]] });
  });

  it("leaves out any other page, and reads nothing from an unreadable block", () => {
    expect(read('{"tunnelDomain":"piik.cc","links":[1,null,{"url":1},{"url":"javascript:alert(1)"},{"url":"http://piik.cc/"},'
      + '{"url":"https://user:secret@piik.cc/"},{"url":"/about"},{"title":"公告","url":"https://piik.cc/notice"}]}'))
      .toEqual({ domain: "piik.cc", links: [["公告", "https://piik.cc/notice"]] });
    for (const block of [null, "", "{", "null", "[]", '{"links":{}}', '{"tunnelDomain":1}'])
      expect(read(block), block ?? "null").toEqual({ domain: undefined, links: [] });
  });
});
