# Contributing to AudioStack

Thanks for helping. Bug reports, fixes and new features are all welcome.

Everyone who takes part, in issues, pull requests or anywhere else in the project, follows the [code of conduct](#code-of-conduct) below.

## Reporting a bug

Open an issue with:

- what you did, what you expected, and what happened instead,
- the AudioStack version or commit, and the operating system of the server,
- the relevant log lines (`sudo docker compose logs engine server`), with passwords, tokens and listener addresses removed.

Security problems go through [SECURITY.md](SECURITY.md), not a public issue.

## Suggesting a feature

Open an issue first and describe the problem it solves for a station or its listeners. For anything larger than a small fix, such as a new setting, a change to the API or to the configuration schema, or a change to the audio path, wait for a maintainer to agree on the approach before you write the code. That saves you work on a pull request we cannot merge.

## Setting up

You need [Bun](https://bun.sh). For AudioStack Link you also need Go (see `client/go.mod` for the version), and for the whole stack Docker on Linux.

```bash
bun install
bun run typecheck
bun run test
```

To work on the dashboard without the rest of the stack:

```bash
cd packages/web
bun run mock     # a mock API
bun run dev      # the dashboard, in another terminal
```

The [README](README.md#developing) describes the layout of the repository and the end-to-end test.

## Making a change

1. Fork the repository and create a branch from `main`.
2. Keep a pull request to one subject. Add or update tests for what you change.
3. Run `bun run typecheck` and `bun run test`. For a change to the client, also run `gofmt -l .`, `go vet ./...` and `go test ./...` in `client/`.
4. Open the pull request against `main` and describe what it changes and why. CI runs every check: the server and the whole stack in Docker on Depot CI, AudioStack Link and its Windows installer on GitHub Actions. To run the Depot CI part before you push, see "CI and releases" in the README.

A change that touches the audio path (the engine, `lib.liq`, the Liquidsoap or Icecast config generators) should say how it was tested with real audio.

A change that adds or changes a setting, a command or how the stack is installed also updates the README.

## Code style

- TypeScript is checked with the strict settings in `tsconfig.base.json`. Do not silence an error with `any`, `@ts-ignore` or a non-null assertion when the type can be fixed instead.
- Go code is formatted with `gofmt` and passes `go vet` on Windows, Linux and macOS.
- There is no formatter for the TypeScript; follow the style of the file you are changing.
- TypeScript tests go in the `test/` folder of their package, as `*.test.ts`, and run with `bun run test` (each file in isolation). Go tests sit next to the code, as `*_test.go`.
- Do not add a dependency for something a few lines of code can do. If you do add one, say why in the pull request.

## Commit messages

Write the subject line as a short instruction in plain English, such as "Add a listener limit per station". Explain in the body what changed and why, when the subject alone does not. Pull requests are squash-merged, so the title of the pull request becomes the commit on `main`: write it the same way.

## Contributor License Agreement

Before we can merge your first pull request, you sign the [Contributor License Agreement](CLA.md) once. You keep the copyright in your work; the agreement gives RIVI Software the right to distribute it, also under a licence other than the current one.

The CLA check on your pull request tells you how: post this comment on the pull request.

```
I have read the CLA Document and I hereby sign the CLA
```

The check then passes, for this and all your later pull requests. If it does not update, comment `recheck`.

## License

AudioStack is released under the [MIT License](LICENSE).

## Code of conduct

We want AudioStack to be a friendly project to work on, for people of every background and level of experience.

Do:

- be kind and patient, and assume good intent,
- give criticism about code and ideas, never about the person,
- accept that a maintainer may decline a change, and ask why if it is not clear.

Do not:

- harass, insult or demean anyone, in public or in private,
- make sexual, discriminatory or personal remarks,
- publish someone's private information without their permission,
- keep contacting someone who has asked you to stop.

If someone breaks these rules, or you are not sure whether they did, email support@rivi.software. We keep the name of the person who reports private. We may remove comments, close issues or pull requests, and block someone from the project, temporarily or for good, depending on what happened.

This code applies in the repository and in every place where someone represents the project.
