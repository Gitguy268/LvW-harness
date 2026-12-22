import { expect, test } from "bun:test";
import { htmlToMarkdown } from "../src/tools/html.ts";

test("links that run code or carry data lose their address", () => {
  const md = (href: string) => htmlToMarkdown(`<body><a href="${href}">text</a></body>`).markdown;
  for (const href of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,x", "vbscript:x"]) expect(md(href)).toBe("text");
  expect(md("https://example.org/a")).toBe("[text](https://example.org/a)");
});
