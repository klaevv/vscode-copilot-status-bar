# Security policy

## Supported versions

Only the latest release on the VS Code Marketplace is supported. Fixes ship in
a new release; older versions are not patched.

## Verifying a release

Each release on GitHub carries the `.vsix` and its SHA-256 checksum, and the
package has a build provenance attestation from this repository's release
workflow. [RELEASING.md](RELEASING.md#checking-a-release) shows how to check
both.

## Reporting a vulnerability

Report privately through GitHub:
[**Report a vulnerability**](https://github.com/klaevv/vscode-copilot-status-bar/security/advisories/new).
Do not open a public issue, pull request, or discussion for a security problem.
Private reporting is the only channel.

Include the extension version, VS Code version, operating system, the steps or
file contents that trigger the problem, and what an attacker gains. Use
synthetic data: never send a real token, cookie, or session log, because
session logs contain conversations.

## What to expect

- An acknowledgement within 7 days.
- An assessment of whether the report is accepted, with a severity rated in the
  GitHub advisory.
- For a high or critical vulnerability, a fixed release within 30 days of the
  report. Lower severities are fixed in a regular release.
- Disclosure through a GitHub security advisory when the fix is released, with
  credit if you want it. A CVE is requested through GitHub for confirmed
  vulnerabilities.

## Scope

[ARCHITECTURE.md](ARCHITECTURE.md#invariants) lists the invariants this
extension keeps. In scope:

- the GitHub token reaching anything other than the quota endpoint, or being
  logged or written to disk
- conversation text from session logs leaving the extension, or a file outside
  the session roots being read
- a crafted GitHub response or session log that hangs the extension, exhausts
  memory or CPU, changes object prototypes, or renders as a link or image
- a workspace being able to change what the extension reads or sends
- the build and release: a workflow, dependency, or published package that does
  not match this repository's source

Out of scope:

- GitHub changing or withdrawing the undocumented quota endpoint
- the cases listed under "What is not a security bug" in
  [ARCHITECTURE.md](ARCHITECTURE.md#what-is-not-a-security-bug), such as a context figure
  from the wrong session; report those as bugs
- vulnerabilities in VS Code, GitHub, Copilot, Claude, or Codex themselves;
  report those to their vendors
