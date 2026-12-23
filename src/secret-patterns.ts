/** What known credentials look like. Without imports, so standalone tools can bundle it. */
export const SECRET_PATTERNS: Array<{ id: string; label: string; regex: RegExp }> = [
  { id: "anthropic-api-key", label: "Anthropic API key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { id: "openai-api-key", label: "OpenAI API key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/ },
  { id: "github-pat", label: "GitHub token", regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/ },
  { id: "gitlab-pat", label: "GitLab token", regex: /\bglpat-[A-Za-z0-9_-]{20,}\b/ },
  { id: "aws-access-key", label: "AWS Access Key ID", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: "gcp-api-key", label: "Google/GCP API key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack-token", label: "Slack token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/ },
  { id: "stripe-live-key", label: "Stripe live secret key", regex: /\bsk_live_[0-9a-zA-Z]{24,}\b/ },
  {
    id: "private-key-block",
    label: "Private cryptographic key block",
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  {
    id: "db-url-with-password",
    label: "Database URL with embedded password",
    regex: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^:\s/]+:(?!replace|placeholder|changeme|example|password|\$\{)[^@\s]{6,}@/i,
  },
];
