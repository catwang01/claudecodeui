import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { normalizeInlineCodeFences, normalizeLatexDelimiters, preserveLiteralBackslashes } from "../chatFormatting";

describe("normalizeInlineCodeFences", () => {
  it("normalizes triple-backtick spans on a single line", () => {
    expect(normalizeInlineCodeFences("Run ```  pwsh -File deploy.ps1  ``` now."))
      .toBe("Run `pwsh -File deploy.ps1` now.");
  });

  it.each(["\n", "\r\n"])("preserves separate fenced blocks with %j line endings", (newline) => {
    const content = [
      "```powershell",
      String.raw`Set-Location C:\.dragon-worktrees\dragon\nest-container-app-role-split`,
      String.raw`pwsh -NoProfile -File .\Azure\nest\scripts\deploy.ps1 -Environment dev`,
      "```",
      "",
      "如果想先做一次 what-if 预览（不改云端资源）：",
      "",
      "```powershell",
      String.raw`Set-Location C:\.dragon-worktrees\dragon\nest-container-app-role-split`,
      String.raw`pwsh -NoProfile -File .\Azure\nest\scripts\deploy.ps1 -Environment dev -DryRun`,
      "```",
    ].join(newline);

    expect(normalizeInlineCodeFences(content)).toBe(content);

    const html = renderToStaticMarkup(createElement(
      ReactMarkdown,
      null,
      normalizeLatexDelimiters(normalizeInlineCodeFences(content)),
    ));
    expect(html.match(/<pre><code class="language-powershell">/g)).toHaveLength(2);
    expect(html).toContain("<p>如果想先做一次 what-if 预览（不改云端资源）：</p>");
  });

  it("preserves a fenced block containing a single line", () => {
    const content = "```\npwsh -File deploy.ps1\n```";

    expect(normalizeInlineCodeFences(content)).toBe(content);
  });
});

describe("normalizeLatexDelimiters", () => {
  it("converts inline and display LaTeX delimiters for remark-math", () => {
    const content = String.raw`Use \(\Delta=2\), then:
\[
n = \frac{2\sigma^2}{\Delta^2}
\]`;

    expect(normalizeLatexDelimiters(content)).toBe(`Use $\\Delta=2$, then:
$$
n = \\frac{2\\sigma^2}{\\Delta^2}
$$`);
  });

  it("does not alter LaTeX-like text inside code spans or fenced code blocks", () => {
    const content = String.raw`Keep \(\alpha\), but preserve \`\(\beta\)\` and:
\`\`\`text
\[\gamma\]
\`\`\``.replace(/\\`/g, "`");

    expect(normalizeLatexDelimiters(content)).toBe(`Keep $\\alpha$, but preserve \`\\(\\beta\\)\` and:
\`\`\`text
\\[\\gamma\\]
\`\`\``);
  });
});

describe("preserveLiteralBackslashes", () => {
  it("preserves Windows paths containing control-sequence prefixes", () => {
    const path = String.raw`workbench\scenarios\ai_browser_competitor\tests\test_config.py`;

    expect(preserveLiteralBackslashes(path)).toBe(path);
  });

  it("does not reinterpret literal escape sequences in assistant text", () => {
    const content = String.raw`Keep \new, \tests, and \release as literal path segments.`;

    expect(preserveLiteralBackslashes(content)).toBe(content);
  });

  it("preserves actual newlines and tabs already decoded by JSON parsing", () => {
    const content = "first line\n\tsecond line";

    expect(preserveLiteralBackslashes(content)).toBe(content);
  });
});
