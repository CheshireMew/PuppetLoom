import React from "react";
import type { ProjectAcceptance } from "@puppetloom/core";
import { useLocale } from "./i18n/index.js";

const statusMessages = {
  passed: "checkPassed", failed: "checkFailed", unmeasured: "checkUnmeasured", stale: "checkStale",
  invalid: "checkInvalid", accepted: "checkAccepted", rejected: "checkRejected", unreviewed: "checkUnreviewed"
} as const;

export function ProjectAcceptanceSummary({ acceptance }: { acceptance: ProjectAcceptance }): React.JSX.Element {
  const { t } = useLocale();
  const checks = [
    { label: "structureCheck", status: acceptance.structure.status },
    { label: "performanceCheck", status: acceptance.performance.status },
    { label: "visualCheck", status: acceptance.visual.status }
  ] as const;
  return <dl className="project-acceptance" aria-label={t("revisionChecks", { revision: acceptance.revision })}>
    {checks.map(check => <div key={check.label} data-status={check.status}>
      <dt>{t(check.label)}</dt><dd>{t(statusMessages[check.status])}</dd>
    </div>)}
  </dl>;
}
