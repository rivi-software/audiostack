# Contributing to AudioStack

Thanks for helping. Bug reports, fixes and new features are all welcome.

## Reporting a bug

Open an issue with:

- what you did, what you expected, and what happened instead,
- the AudioStack version or commit, and the operating system of the server,
- the relevant log lines (`sudo docker compose logs engine server`), with passwords, tokens and listener addresses removed.

Security problems go through [SECURITY.md](SECURITY.md), not a public issue.

## Setting up

You need [Bun](https://bun.sh). For AudioStack Link you also need Go (see `client/go.mod` for the version), and for the whole stack Docker on Linux.

```bash
bun install
bun run typecheck
bun test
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
3. Run `bun run typecheck` and `bun test`. For a change to the client, also run `gofmt -l .`, `go vet ./...` and `go test ./...` in `client/`.
4. Open the pull request against `main` and describe what it changes and why. CI runs every check: the server and the whole stack in Docker on Depot CI, AudioStack Link and its Windows installer on GitHub Actions. To run the Depot CI part before you push, see "CI and releases" in the README.

A change that touches the audio path (the engine, `lib.liq`, the Liquidsoap or Icecast config generators) should say how it was tested with real audio.

## Contributor License Agreement

Before we can merge your first pull request, you sign the [Contributor License Agreement](CLA.md) once. You keep the copyright in your work; the agreement gives RIVI Software the right to distribute it, also under a licence other than the current one.

The CLA check on your pull request tells you how: post this comment on the pull request.

```
I have read the CLA Document and I hereby sign the CLA
```

The check then passes, for this and all your later pull requests. If it does not update, comment `recheck`.

## License

AudioStack is released under the [MIT License](LICENSE).
