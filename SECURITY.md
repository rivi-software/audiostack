# Security policy

## Reporting a vulnerability

Please do not report security problems in a public issue.

Use GitHub's private reporting instead: on the repository page, open **Security**, then **Report a vulnerability**. Include what an attacker can do, the steps to reproduce it, and the version or commit you tested.

You will get an answer within a week. Once a fix is released, the advisory is published with credit to you, unless you prefer otherwise.

## Supported versions

Fixes go into the latest release only. Update to it before you report.

## Scope

In scope: the dashboard and API, the engine, the generated Icecast and Liquidsoap configuration, the Docker setup and installer in this repository, and AudioStack Link.

Out of scope: problems in Icecast-KH, Liquidsoap, Caddy or FFmpeg themselves (report those to their projects), and denial of service by opening many listener connections, which the README lists as a known limit.
