import { OpenFeature, ProviderEvents } from "@openfeature/web-sdk";
import { SateeWebProvider } from "@satee/openfeature-web-provider";

// A page that shows one flag as an app would, and exposes what the tests check. The flag reads "loading" until the
// provider's first event, so what it shows afterwards was set by that event.
const params = new URLSearchParams(location.search);
const provider = new SateeWebProvider({
  publicKey: "satee_client_7Rq2mXv9KpL4nTz8WbY3cHd6",
  baseUrl: params.get("base") ?? undefined,
  storage: params.get("storage") !== "off",
  development: false,
});
const client = OpenFeature.getClient();
const flag = document.querySelector("#flag") as HTMLElement;
const events: { type: string; errorCode?: string }[] = [];
for (const type of [ProviderEvents.Ready, ProviderEvents.Error, ProviderEvents.ConfigurationChanged]) {
  client.addHandler(type, (details) => {
    events.push({ type, ...(details?.errorCode ? { errorCode: String(details.errorCode) } : {}) });
    const shown = client.getBooleanDetails("new-checkout", false);
    flag.textContent = shown.errorCode ? "default" : shown.value ? "on" : "off";
  });
}

const startedAt = performance.now();
Object.assign(window, {
  satee: {
    events,
    ready: OpenFeature.setProviderAndWait(provider).then(() => performance.now() - startedAt),
    variants: (flagKey: string, targetingKeys: string[]) =>
      targetingKeys.map((targetingKey) => provider.resolveBooleanEvaluation(flagKey, false, { targetingKey }).variant),
  },
});
