# Atrium provisioning workflows

Public, repository-owned reusable workflows used by Atrium. Callers must pin a reviewed full commit SHA.

`atrium-provision-s3.yml` accepts one versioned JSON payload, validates it before remote writes, and opens or reuses the target repository pull request.
