# Atrium provisioning workflows

Public, repository-owned reusable workflows used by Atrium. Callers must pin a reviewed full commit SHA.

The caller accepts one versioned JSON payload. `atrium-provision-s3.yml` reads it from the inherited dispatch event, validates it before remote writes, and opens or reuses the target repository pull request.
