import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectAcceptance } from "@puppetloom/core";
import { messages } from "../apps/desktop/src/i18n/messages.js";
import type { AppLocale } from "../apps/desktop/src/i18n/locale.js";
import { ProjectAcceptanceSummary } from "../apps/desktop/src/ProjectAcceptanceSummary.js";

let locale: AppLocale = "zh";
vi.mock("../apps/desktop/src/i18n/index.js", () => ({ useLocale: () => ({ t: (key: keyof typeof messages.zh, values?: Record<string, string | number>) => {
  let text: string = messages[locale][key];
  for (const [key, value] of Object.entries(values ?? {})) text = text.replace(`{${key}}`, String(value));
  return text;
} }) }));

describe("project acceptance overview", () => {
  it.each(["zh", "en", "ko", "ja"] satisfies AppLocale[])("shows the three distinct checks for the current revision in %s", language => {
    locale = language;
    const acceptance: ProjectAcceptance = { revision: 7, fingerprint: "a".repeat(64), ready: false,
      structure: { status: "passed" }, performance: { status: "stale", invalidReports: 0 }, visual: { status: "unreviewed" } };
    const html = renderToStaticMarkup(createElement(ProjectAcceptanceSummary, { acceptance }));
    for (const key of ["structureCheck", "performanceCheck", "visualCheck", "checkPassed", "checkStale", "checkUnreviewed"] as const) expect(html).toContain(messages[language][key]);
    expect(html).toContain('data-status="stale"');
    expect(html).toContain("7");
    expect(html).not.toContain(messages[language].checkAccepted);
  });
});
