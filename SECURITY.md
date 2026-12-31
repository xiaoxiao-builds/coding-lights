# Security policy

## Scope

Coding Lights is distributed as open-source code and official ad-hoc signed Apple Silicon macOS DMG builds on GitHub Releases. Security fixes are applied to the current default branch on a best-effort basis. Old releases, forks, private builds, and unofficial binaries are not supported.

## Report a vulnerability privately

Use the repository's **Security** tab and GitHub Private Vulnerability Reporting to submit a private report. Do not disclose a suspected vulnerability in a public issue, discussion, pull request, screenshot, or diagnostic archive.

If private reporting is not enabled, open a minimal public issue asking the maintainer to enable a private reporting channel. Include no vulnerability details, credentials, private paths, logs, databases, or reproduction secrets in that issue.

A useful private report contains:

- affected commit;
- operating system and integration involved;
- impact and realistic attack prerequisites;
- minimal reproduction using synthetic data;
- whether a token, hook, database, local file, or external connection is involved;
- a suggested mitigation, if known.

Never include real access tokens, raw AI-tool databases, transcripts, prompts, source code, private keys, cookies, account data, or unredacted user paths. Revoke any credential that was accidentally exposed; deleting a GitHub comment or commit is not sufficient revocation.

## Response expectations

One person maintains Coding Lights. Response times vary. The maintainer will try to acknowledge a complete private report, assess severity, coordinate a fix, and publish an advisory when appropriate. Please allow a reasonable remediation window before public disclosure.

## Security boundary

Reports are especially useful when they concern:

- loopback authentication, Host/Origin validation, redirects, proxies, or token leakage;
- unsafe Claude/Grok Build hook ownership or modification;
- Login Item (`SMAppService`), runtime, candidate, signing, update, or rollback integrity;
- path traversal, symlink/hardlink, permissions, or unsafe local-file access;
- persistence of prompt/reply/transcript/source contents or credentials;
- a public export containing private material or build artifacts.

The project does not claim to defend against a malicious program that already runs with the same operating-system user permissions. Product bugs within that residual-risk boundary may still be reported, but the threat model should be stated clearly.
