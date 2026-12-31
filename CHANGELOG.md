# Changelog

## 0.2.0

- Reads the `/v3/` public flag file, which can carry targeting rules, and answers from them in the page: a flag can be
  on for the users whose attribute "is one of" or "contains" certain values, before its percentage rollout applies to
  everyone else. Pass the attributes in the evaluation context, as the README describes. Values are compared as exact
  strings.
- A flag whose rules changed, or that gained or lost rules, is listed in `ConfigurationChanged`.
- Older versions keep reading `/v2/`, which holds no rules. There a targeted flag is off for everyone, or, when it has a
  percentage rollout for everyone else, rolled out to that share, whatever its rules say.
- Plain flags and percentage rollouts are answered as before.
- Passes conformance suite v0.8.0.

## 0.1.1

- The npm page links to the browser guide at https://satee.dev/docs/browser/. No change to the code.

## 0.1.0

- First release: `SateeWebProvider` for the OpenFeature web SDK, reading the public flag file with a public key
  (`satee_client_`). It serves boolean flags and percentage rollouts, bucketed in the page exactly as Satee's server
  providers do, and sends nothing about the visitor.
- A wrong key is never thrown into the page: it is logged and puts the provider in the fatal state.
- Polls every 5 seconds while the page is visible, keeps a copy of the flags in `localStorage` for the next page load
  (opt out with `storage: false`), and reports `Stale` and `Error` as the README describes.
- Warns in development builds about keys the public file lacks.
- Passes conformance suite v0.7.0.
