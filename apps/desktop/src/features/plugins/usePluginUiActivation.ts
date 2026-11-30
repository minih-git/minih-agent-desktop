import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { pluginViewTarget, type PluginUiActivation } from "@minih-agent/shared";
import { api } from "../../lib/api";
import { useAppStore } from "../../stores/app-store";

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

/**
 * Open what a plugin page asked the shell to open (`pi.ui.openSession` /
 * `pi.ui.openView`, spec 07-plugins/03 §ui).
 *
 * Main has already decided the call was allowed and named a real target: a task
 * ledger row for a session, a declared view for a view. What is left is the jump
 * itself, and it is the same store action the notification bell uses — a sidebar
 * page or a work-panel tab opens one way whichever surface asked for it.
 *
 * A jump that cannot happen says so in the user's language. A plugin view's tab
 * needs a local conversation to own it, and a view can be withdrawn between the
 * click and this event, so silence would leave the person's click unanswered.
 */
export function usePluginUiActivation() {
  const { t } = useTranslation();
  useEffect(() => {
    return api.onPluginUiActivate((activation: PluginUiActivation) => {
      const store = useAppStore.getState();
      if (activation.kind === "session") {
        // `selectSession` is the sidebar's own path: it switches project and
        // conversation and leaves the full-page view behind.
        void store.selectSession(activation.sessionId).catch((error) => {
          console.error("Plugin session jump failed", error);
          store.showToast(t("plugins.uiSessionUnavailable"), { variant: "error" });
        });
        return;
      }
      const target = pluginViewTarget(
        activation.pluginId,
        activation.viewId,
        store.pluginViews,
      );
      if (!target) {
        store.showToast(t("plugins.uiViewUnavailable"), { variant: "error" });
        return;
      }
      void store.openPluginTarget(target).catch((error) => {
        const code = errorCode(error);
        const message =
          code === "PLUGIN_NOTIFICATION_VIEW_REQUIRES_SESSION"
            ? "plugins.uiViewNeedsSession"
            : "plugins.uiViewUnavailable";
        console.error("Plugin view jump failed", error);
        store.showToast(t(message), { variant: "error" });
      });
    });
  }, [t]);
}