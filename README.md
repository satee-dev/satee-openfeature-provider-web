# @satee/openfeature-web-provider

An [OpenFeature](https://openfeature.dev) provider for reading [Satee](https://satee.dev) feature flags in the browser.

It is not released yet.

## Development

CI runs these commands in this order. Run them the same way before opening a pull request:

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run size
npm pack --dry-run
npm run check:types
```

`npm test` reads data from the shared
[provider conformance suite](https://github.com/satee-dev/satee-openfeature-provider-conformance), pinned as a git
submodule in `test/conformance-suite`. Run `git submodule update --init` once after cloning.

A separate CI job loads a test page in Chromium, Firefox and WebKit, with the flag host blocked, hanging or refusing,
and with storage working, blocked, missing or full. Run it after `npm run build`:

```sh
npx playwright install chromium firefox webkit
npm run test:browser
```

`npm run format` fixes formatting and safe lint findings in place. The tests run on Node 22.18 or later, which runs
TypeScript directly.

## License

[MIT](LICENSE)
