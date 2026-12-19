# Security policy

## Security posture

This repository publishes a reference implementation of a permissioned DEX on
Canton for local development and testing with synthetic assets. It is not a
production release and does not establish the security of a deployed venue,
a consuming application, or a participant topology.

When a vulnerability is identified, OpenZeppelin will investigate the affected
source and package IDs, correct the reference implementation where technically
possible, document compatibility or migration implications, and communicate
required actions. Applying a remediation remains the responsibility of
application developers, venue operators, participant operators, and
counterparties. Some Daml contract or interface defects require explicit
contract migration and may not be recoverable after exploitation.

## Reporting a vulnerability

Please use [GitHub private vulnerability reporting](https://github.com/OpenZeppelin/canton-dex/security/advisories/new).
Do not disclose a suspected vulnerability through a public issue, discussion,
or pull request before coordinated disclosure.

Include the affected component (contracts, backend, client, or frontend) and
source commit, reproduction steps, expected and observed authorization
behavior, ledger and topology assumptions, and known impact. OpenZeppelin will
acknowledge and triage the report through the private advisory.

## Scope

Security review of a deployment must include the venue's party and delegation
setup, token registry conformance, backend authentication and key management,
disclosure, privacy, package dependencies, participant configuration, and
vetting policy. This reference implementation cannot establish these
deployment-level assumptions by itself.
