# @satee/openfeature-web-provider

An [OpenFeature](https://openfeature.dev) provider for reading [Satee](https://satee.dev) feature flags in the browser.
Setting it up in an app is covered in the [browser guide](https://satee.dev/docs/browser/) on satee.dev.

It adds about 6.5 kB minified and gzipped to your bundle, and CI fails any change that takes its ES module build above
6.5 kB. On top of that comes `@openfeature/web-sdk`, about 7 kB. It has no other dependencies.

## Install

```sh
npm install @openfeature/web-sdk @satee/openfeature-web-provider
```

`@openfeature/web-sdk` is a peer dependency, so install it alongside the provider. With a package manager that does not
install peer dependencies itself, also install `@openfeature/core`, which the SDK needs.

## Use

Pass the public key from the Setup page in Satee, the one that starts with `satee_client_`. It reads only the flags you
mark Public in Satee, so it is safe to ship in your bundle.

```js
import { OpenFeature } from "@openfeature/web-sdk";
import { SateeWebProvider } from "@satee/openfeature-web-provider";

await OpenFeature.setProviderAndWait(new SateeWebProvider({ publicKey: "satee_client_..." }));

const flags = OpenFeature.getClient();
if (flags.getBooleanValue("new-checkout", false)) {
  // show the new checkout
}
```

Every Satee flag is boolean, and the string, number and object getters return your default with `TYPE_MISMATCH`.
Reading a flag is a lookup in memory: it returns at once and never waits on the network.
`setProviderAndWait` never rejects and waits at most 5 seconds, and you can skip the `await` to render at once with
your defaults; the page then updates on the `Ready` and `ConfigurationChanged` events.

The provider never throws into your page. A missing key, a key that is not `satee_client_` followed by 24 characters,
or a server key (`satee_server_`) logs one error to the console that says which it is, sends no request, and puts the
provider in the fatal state: every flag returns the default you passed with the error code `PROVIDER_FATAL`. A server
key reads every flag, so never put one in browser code.

### Only public flags

The public file holds only the flags marked Public on their edit page in Satee. Any other flag is not in it, and
reading it returns the default you passed with `FLAG_NOT_FOUND`. In development builds the provider also logs a warning
the first time each such key is read, since a flag that was never made public is the usual cause.

### Percentage rollouts

A flag can be rolled out to a share of your users, such as 10%. The provider picks those users by the targeting key of
the evaluation context, so set one, such as the user's ID as a string, when you know who the user is:

```js
await OpenFeature.setContext({ targetingKey: String(user.id) });
```

- **Sticky.** A targeting key gets the same answer on every page load, in every browser, and in Satee's server
  providers, so the server and the page agree.
- **Independent per flag.** Two flags rolled out to 10% are on for different users, not for the same 10%.
- **Raising the share keeps users.** Everyone who was on stays on and more users join.
- **Close to N%, not exactly N%.** Each targeting key lands in one of 100 buckets by a hash of the flag key and the
  targeting key.

The bucketing runs in the page: the targeting key and the rest of the context never leave it. An evaluation with a
targeting key returns the reason `TARGETING_MATCH`. Without one, or with an empty one or one that is not a string, a
rolled-out flag returns `false`, the variant `off` and the reason `DEFAULT`, with no error code. A flag that is neither
rolled out nor targeted returns the reason `STATIC`. Changing the context reloads nothing.

### Targeting rules

A flag in the public file can carry rules that turn it on for some users before the percentage rollout applies to
everyone else. A rule names one attribute of the evaluation context and the values it looks for, so pass the attributes
your rules use, such as the user's groups, plan or tags, next to the targeting key:

```js
await OpenFeature.setContext({
  targetingKey: String(user.id),
  plan: "pro",
  groups: ["beta", "staff"],
});
```

- **"is one of"** matches when the attribute is a string equal to one of the rule's values.
- **"contains"** matches when the attribute is a list with an entry equal to one of the rule's values. A single string
  counts as a list of one entry; it is never searched for a value inside it.
- **Values are compared as exact strings.** `pro` does not match `Pro`, and a number never matches, so pass a numeric ID
  or attribute as a string, as `String(user.id)` does above.
- **Attribute names are exact too**, and are read at the top level of the context only. `targetingKey` can be used in a
  rule like any other attribute.

A flag is on when any of its rules matches, with the reason `TARGETING_MATCH`, whether or not there is a targeting key.
When none does, the flag's rollout decides as described above, and a flag without one returns `false`, the variant
`off` and the reason `DEFAULT`. An attribute that is missing or of another type matches nothing and is never an error.

The rules are matched in the page, and the attributes never leave it. The rules themselves are public: anyone with the
public key, which is anyone who can open your page, can read a public flag's rules and all their values. Don't put
emails, names or anything else that identifies a person in them; use groups, plans or tags instead.

## Options

| Option           | Default                             | Meaning                                                                                   |
| ---------------- | ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `publicKey`      | none                                | the public key from the Setup page, with its `satee_client_` prefix                       |
| `pollIntervalMs` | `5000`                              | time between polls; values below `1000` are raised to `1000`                              |
| `storage`        | `true`                              | keep a copy of the flags in `localStorage` for the next page load; `false` stores nothing |
| `development`    | the build's mode                    | log a warning for keys that are not in the public file                                    |
| `baseUrl`        | `https://flags.satee.dev`           | another host, such as a local server in tests                                             |
| `logger`         | `console`, warnings and errors only | an object with `debug`, `info`, `warn` and `error`                                        |

Without `development`, the provider follows `process.env.NODE_ENV` as your bundler sets it: on unless it is
`production`, and off where nothing sets it.

If your site sets a Content Security Policy, allow the flag host: `connect-src https://flags.satee.dev`.

## Privacy

The provider sends nothing about the visitor. Each request is a plain `GET` of a public file, with no headers, no
cookies and no referrer, and the browser sends no preflight. The evaluation context, targeting key and attributes
included, stays in the page. The stored copy holds only the public file. The provider sets no cookies.

## How it behaves

- **At start**, `setProviderAndWait` resolves as soon as the public file loads, or after 5 seconds, trying again a
  second after each failed attempt. A `404` or `403` ends the wait at once. With a stored copy younger than 7 days,
  startup ends at once with the copy's flags, and the file is fetched straight after.
- **While the page is visible**, the provider checks the file every `pollIntervalMs`. The browser's HTTP cache
  revalidates it, so a check that finds no change is a small `304`. A change made in Satee reaches the file about a
  second later.
- **While the page is hidden**, it does not poll. When the page is shown again, a check that fell due while it was
  hidden goes out at once.
- **When flags change**, the provider swaps in the new set and emits `ConfigurationChanged` with the keys of the flags
  that changed. An evaluation sees the old set or the new one, never a mix.
- **A file that fails its checks**, such as broken JSON or a revision older than the one held (after the first file
  from the network), is ignored and logged once as a warning. The flags already loaded stay in place.
- **A disabled flag** returns the default you passed, with the reason `DISABLED`.

### When Satee cannot be reached

The provider keeps serving the last good flags, from memory or from the stored copy, keeps trying, and tells you
through events. Each problem is reported once, when it starts.

- **Nothing loaded within 5 seconds of start**: `setProviderAndWait` resolves anyway, and the provider emits `Error`
  with "Could not load flags yet". Every flag returns your default with `PROVIDER_NOT_READY` until a file loads.
- **Polls fail** after flags were loaded: one failed poll reports nothing. Once the flags are older than
  `pollIntervalMs` plus a minute (or `pollIntervalMs` if longer) plus 15 seconds, 80 seconds at the default interval,
  the provider emits `Stale`. It never does while the page is hidden, nor in the first 5 seconds after it is shown.
- **The key is not found (`404`)**: `Error` with "Public key not found. Check the key.", or "Public key no longer
  valid" if flags were loaded, and the stored copy is removed. The next poll waits a minute, or `pollIntervalMs` if
  that is longer.
- **The request is refused (`403`)**: `Error` with "Request refused (403). Check the public key and the base URL.",
  and the same wait. A browser extension that blocks the host looks like a network failure instead.
- **Any successful poll** afterwards emits `Ready`.

The SDK sets the status back to `READY` whenever the context changes. The provider then reports a problem that is still
going on again, so the status stays true. Inside the SDK's `MultiProvider`, which waits on its providers' context
handlers, that report can come too early and be lost.

Log lines name a key by its last four characters and never include the key or the file URL. The provider logs each
`Error` at `error`, each `Stale` and each ignored file at `warn`, a recovery at `info`, and every other failed poll and
every storage problem at `debug`.

## Browser support

The package is built for ES2022 and runs in current Chromium, Firefox and Safari, which CI tests on every change. It
needs `fetch` and `AbortController`, and uses `localStorage` when it can. On a server the web SDK accepts the provider,
which would then poll from the server process, so in a framework that renders on the server, create and set it in
browser code only.

The package ships ESM and CommonJS builds, and types for TypeScript 5.8 or later that pass with `"strict": true` and
`"skipLibCheck": false` with the DOM library, as `@openfeature/web-sdk` needs.

## Reading the file directly

This version reads only the `/v3/` file, which carries targeting rules. Versions before 0.2.0 read `/v2/`, which has
none.

The URL holds a hash of the key, never the key itself: the first 32 hex characters of the SHA-256 of
`satee-public-flags-v1:` followed by the key without its `satee_client_` prefix.

```sh
KEY="satee_client_..."
curl "https://flags.satee.dev/v3/$(printf 'satee-public-flags-v1:%s' "${KEY#satee_client_}" | shasum -a 256 | cut -c1-32)/flags.json"
```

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
[provider conformance suite](https://github.com/satee-dev/satee-openfeature-provider-conformance), pinned at v0.8.0 as a
git submodule in `test/conformance-suite`. Run `git submodule update --init` once after cloning.

A separate CI job loads a test page in Chromium, Firefox and WebKit, with the flag host blocked, hanging or refusing,
and with storage working, blocked, missing or full. Run it after `npm run build`:

```sh
npx playwright install chromium firefox webkit
npm run test:browser
```

`npm run format` fixes formatting and safe lint findings in place. The tests run on Node 22.18 or later, which runs
TypeScript directly.

## Releasing

Pushing a tag `v<version>` on main, matching `package.json`, runs `.github/workflows/publish.yml`. One job reruns the
checks and packs the package without any npm credentials. A second job, in the `npm` environment, stages that exact
tarball through npm trusted publishing, so no npm token is stored anywhere. The staged version is not installable until
a maintainer approves it with 2FA under Staged packages on npmjs.com. The `npm` environment accepts only `v*` tags. The
npm trusted publisher entry allows only staged publishing and names this repository, `publish.yml` and the `npm`
environment, so renaming any of them breaks publishing until the entry is updated.

To release, bump `version` in `package.json` and `package-lock.json` and add the release to `CHANGELOG.md` in a pull
request. Once it is merged, tag the merged commit:

```sh
git tag v<version> <merged commit>
git push origin v<version>
```

## Versioning

The package follows [semver](https://semver.org). While it is at 0.x, the minor number is the breaking one: a minor
release (`0.x.0`) may break the API, and a patch release (`0.x.y`) never does. The caret range `npm install` writes,
such as `^0.1.0`, stops before the next minor, so the default is safe. Read the
[changelog](CHANGELOG.md) before a minor upgrade.

## License

[MIT](LICENSE)
