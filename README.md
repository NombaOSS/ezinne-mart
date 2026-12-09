# Ezinne Mart

Ezinne Mart is a fictional online store used as the running example in Nomba's blog articles. The articles show how to integrate with [Nomba](https://nomba.com) using the official [Nomba Node.js SDK](https://github.com/NombaOSS/nomba-node-sdk) (`@nomba/node-sdk`), with Ezinne Mart's TypeScript code as the worked example.

This repository is the home for that code. Each article links here so readers can see the code it walks through and follow along step by step.

This repository holds **example code only**. The SDK itself lives at [NombaOSS/nomba-node-sdk](https://github.com/NombaOSS/nomba-node-sdk); report SDK bugs there.

## Status

The repository is being set up. Code will be added as the articles are written.

## Layout

The app lives at the repository root or in top-level folders, and each folder with a `package.json` also has:

- a committed `package-lock.json`;
- a `README.md` explaining what it demonstrates, which article it goes with, and how to run it;
- a `.env.example` listing the variables it needs, with no real values.

CI installs each app with `npm ci --ignore-scripts` on Node 22 and 24, then runs its `lint`, `test` and `build` scripts if it defines them.

## Credentials

The code reads Nomba credentials from environment variables. Use **sandbox** credentials from the Nomba dashboard, and never commit a `.env` file, real keys or account IDs. CI never has access to Nomba credentials.

## Contributing

See the [NombaOSS contributing guide](https://github.com/NombaOSS/.github/blob/main/CONTRIBUTING.md) and [security policy](https://github.com/NombaOSS/.github/blob/main/SECURITY.md). Pull requests need a passing CI run and a review from [@NombaOSS/maintainers](CODEOWNERS).

## License

[MIT](LICENSE)
