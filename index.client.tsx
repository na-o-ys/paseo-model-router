import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ComposerRouteControl, RoutedAgentPill } from "./client/composer-route";
import { RoutingSettingsScreen, RoutingStatusScreen } from "./client/settings-screen";

export default function contribute(client: PluginClientContext) {
  const stopRoutingSettings = client.addSettingsScreen({
    id: "routing",
    title: "Routing",
    icon: "Shuffle",
    Component: RoutingSettingsScreen,
  });

  const stopStatusSettings = client.addSettingsScreen({
    id: "status",
    title: "Live Status",
    icon: "Activity",
    Component: RoutingStatusScreen,
  });

  const stopComposerItem = client.addComposerItem({
    id: "model-router-category",
    Component: ComposerRouteControl,
  });

  const stopPill = client.addComposerPillItem({
    id: "model-router-decision",
    title: "Model Router",
    Component: RoutedAgentPill,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "open-model-router-settings",
    title: "Model Router settings",
    icon: "Shuffle",
    context: "global",
    onSelect({ openSettings }) {
      openSettings("routing");
    },
  });

  return () => {
    stopCommand();
    stopPill();
    stopComposerItem();
    stopStatusSettings();
    stopRoutingSettings();
  };
}
