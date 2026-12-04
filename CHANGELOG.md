# Changelog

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
