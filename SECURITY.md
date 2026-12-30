# Security Policy

Report vulnerabilities privately through the repository's security advisory
form. Include the application version, platform and a minimal reproduction.
Remove credentials and personal data from logs, screenshots and sample files.

CacheG stores profile passwords in an encrypted vault backed by the system
credential store. The desktop backend exposes validated requests to the
bundled app window. See [the security model](docs/security-model.md).
