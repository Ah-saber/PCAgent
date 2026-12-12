import { Suspense } from "react";
import { AppShell } from "@/components/AppShell";
import { PcagentApprovalBanner } from "@/components/PcagentWorkbench";
import { I18nProvider } from "@/hooks/useI18n";

export default function Home() {
  return (
    <Suspense>
      <I18nProvider>
        <AppShell />
        <PcagentApprovalBanner />
      </I18nProvider>
    </Suspense>
  );
}
