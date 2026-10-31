---
name: security-review
description: Review a code change for security weaknesses with a concrete checklist. Used by the security reviewer in Build, and in discussions when the owner asks for a security review of a design or a change.
metadata:
  author: assembly-line
  version: "1.0"
---
# Security review checklist

Go through every item that the change touches. A finding needs the file (and line when known), the category, a severity, how it could be exploited, and the fix. Do not report style or general code quality.

## 1. Secrets (category: secrets)
- Credentials, tokens, API keys, private keys or passwords in code, tests, fixtures, config, docs or commit content.
- Secrets written to logs, error messages, analytics, URLs or query strings.
- Secrets read from the environment and then echoed, returned in responses or stored unencrypted.

## 2. Injection (category: injection)
- SQL built by string concatenation or interpolation instead of parameters.
- Shell commands built from input (`exec`, `spawn` with `shell: true`, backticks); arguments not passed as an array.
- Path traversal: file paths from input without normalising and checking they stay inside an allowed directory (`..`, absolute paths, symlinks).
- Template, HTML or Markdown output of untrusted text without escaping (XSS); `dangerouslySetInnerHTML`, `innerHTML`.
- Regular expressions built from input; regexes that can backtrack catastrophically on untrusted text.

## 3. Authentication and authorisation (category: auth)
- New endpoints, routes, tools or jobs without an authentication check.
- Authorisation missing or checked on the wrong object (one user reaching another's data by changing an id).
- Session, token or cookie handling: expiry, rotation, `HttpOnly`/`Secure`/`SameSite`, comparison in constant time.
- Privilege changes (roles, admin flags) reachable by the user they apply to.

## 4. Input validation (category: validation)
- Untrusted input used without type, range, length and format checks (request bodies, query strings, headers, files, model output).
- Unsafe deserialisation: `eval`, `new Function`, `vm` on input, YAML/pickle-style loaders, prototype pollution via object merges of input.
- Missing size limits on uploads, bodies, lists or recursion depth.

## 5. Dependencies (category: dependency)
- Every added or upgraded package: name (typosquats), exact version pinned, licence compatible, maintainer reputation, whether it runs install scripts.
- Lock file changes that do not match the manifest change.
- Packages pulled from URLs, git or unpinned ranges.

## 6. Network (category: network)
- Server-side requests to URLs that come from input (SSRF): internal addresses, redirects, DNS rebinding.
- New outbound calls: where they go, what data leaves, TLS verification left on.
- New listening ports or interfaces (binding to 0.0.0.0 instead of localhost), CORS or CSRF protections weakened.

## 7. Data exposure (category: data_exposure)
- Personal or sensitive data returned, logged or cached that the caller does not need.
- Error messages or stack traces exposed to users.
- Files written with permissions wider than needed (world-readable data, keys, tokens).

## 8. Configuration and infrastructure (category: config)
- CI workflows: new secrets usage, `pull_request_target`, untrusted input in scripts, third-party actions not pinned by commit.
- Dockerfiles: running as root, `latest` tags, secrets in build args or layers.
- Migrations: destructive changes without a backup path, permissions or defaults weakened.
- Security headers, CSP or sandbox settings relaxed.

## Severity
- **critical**: exploitable now with no special access (remote code execution, auth bypass, secret leak to the public).
- **high**: exploitable with limited access or in a common configuration (data of other users, stored XSS, SSRF to internal services).
- **medium**: needs unusual conditions, or weakens a defence without being directly exploitable.
- **low**: hardening and hygiene.

A high or critical finding always sends the change to the owner.
